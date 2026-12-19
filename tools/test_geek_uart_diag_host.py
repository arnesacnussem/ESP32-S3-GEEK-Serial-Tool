import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
from geek_uart_diag import ControlPort, open_safe_serial, run_mode
from uart_diag_protocol import GEEK_TO_HOST, HOST_TO_GEEK, make_stream, parse_frames


class FakeSerial:
    def __init__(self, **kwargs):
        self.port = kwargs.get("port")
        self.timeout = kwargs.get("timeout")
        self.write_timeout = kwargs.get("write_timeout")
        self.rtscts = kwargs.get("rtscts")
        self.dsrdtr = kwargs.get("dsrdtr")
        self._dtr = True
        self._rts = True
        self.events = []
        self.commands = []
        self.lines = []
        self.is_open = False
        self.baud = 115200
        self.baud_status = 2
        self.state = "idle"

    @property
    def dtr(self):
        return self._dtr

    @dtr.setter
    def dtr(self, value):
        self._dtr = value
        self.events.append(("dtr", value))

    @property
    def rts(self):
        return self._rts

    @rts.setter
    def rts(self, value):
        self._rts = value
        self.events.append(("rts", value))

    def open(self):
        self.events.append(("open", self._dtr, self._rts))
        self.is_open = True

    def close(self):
        self.is_open = False

    def flush(self):
        pass

    def write(self, value):
        command = value.decode("ascii").strip()
        self.commands.append(command)
        if command == "STATUS":
            self.lines.append(
                f"[UART-DIAG] STATUS profile=uart_diag storage=none nvs_write=none "
                f"state={self.state} baud={self.baud} baud_status={self.baud_status}\n".encode()
            )
        elif command.startswith("SET_BAUD "):
            self.lines.append(b"[UART-DIAG] BAUD_PENDING baud=\n")
            self.baud = int(command.split()[1])
            self.baud_status = 2
        elif command.startswith("ARM "):
            fields = command.split()
            self.state = "running"
            self.lines.append(
                f"[UART-DIAG] ARMED run={fields[2]} mode={fields[1]}\n".encode()
            )
        elif command == "STOP":
            self.state = "stopped"
            self.lines.append(b"[UART-DIAG] STOP_REQUESTED active=1\n")
        return len(value)

    def readline(self):
        return self.lines.pop(0) if self.lines else b""


class FakeSerialModule:
    last = None

    @classmethod
    def Serial(cls, **kwargs):
        cls.last = FakeSerial(**kwargs)
        return cls.last


class FakeDataPort:
    def __init__(self):
        self.baudrate = 115200
        self.written = bytearray()
        self.incoming = bytearray()
        self.lock = threading.Lock()

    @property
    def in_waiting(self):
        with self.lock:
            return len(self.incoming)

    def write(self, data):
        self.written.extend(data)
        return len(data)

    def flush(self):
        pass

    def read(self, count):
        deadline = time.monotonic() + 0.01
        while time.monotonic() < deadline:
            with self.lock:
                if self.incoming:
                    n = min(count, len(self.incoming))
                    data = bytes(self.incoming[:n])
                    del self.incoming[:n]
                    return data
            time.sleep(0.001)
        return b""

    def inject(self, data):
        with self.lock:
            self.incoming.extend(data)


class FakeControl:
    def __init__(self, data_port):
        self.data_port = data_port

    def arm(self, mode, run_id, payload_bytes, timeout_ms):
        if mode in ("tx", "duplex"):
            self.data_port.inject(make_stream(run_id, GEEK_TO_HOST, payload_bytes))
        return f"[UART-DIAG] ARMED run={run_id} mode={mode.upper()}"

    def wait_terminal(self, timeout_ms):
        payload_bytes = 256
        # The test cases use 256 bytes; their frame stream is recorded by write().
        run_id = None
        for i in range(len(self.data_port.written) - 13):
            if self.data_port.written[i:i + 4] == b"NDAP":
                run_id = int.from_bytes(self.data_port.written[i + 4:i + 8], "little")
                break
        if run_id is None:
            run_id = 1
        report = parse_frames(bytes(self.data_port.written), run_id, HOST_TO_GEEK,
                              (payload_bytes + 255) // 256)
        return {
            "state": "done", "rx_wire_bytes": len(self.data_port.written),
            "rx_frames": len(set(report.valid_sequences)), "rx_payload_bytes": report.valid_payload_bytes,
            "rx_missing": len(report.missing_sequences), "rx_duplicates": report.duplicates,
            "rx_out_of_order": report.out_of_order, "rx_bad_crc": report.bad_crc,
            "rx_foreign": report.foreign_frames, "rx_partial": report.partial_frames,
            "fifo_overflow": 0, "driver_full": 0, "framing_errors": 0,
            "tx_wire_queued": len(make_stream(run_id, GEEK_TO_HOST, payload_bytes)),
            "tx_frames_queued": 1, "tx_payload_bytes": payload_bytes, "tx_drain_done": 1,
        }


class UartDiagHostTests(unittest.TestCase):
    def test_serial_lines_are_deasserted_before_open(self):
        port = open_safe_serial("mock-data", 115200, FakeSerialModule)
        self.assertEqual(FakeSerialModule.last.events,
                         [("dtr", False), ("rts", False), ("open", False, False)])
        self.assertFalse(port.rtscts)
        self.assertFalse(port.dsrdtr)

    def test_runtime_baud_is_restored_without_persistent_commands(self):
        control = ControlPort("mock-control", 115200, FakeSerialModule)
        data = SimpleNamespace(baudrate=115200)
        control.set_baud(921600, data)
        self.assertEqual(data.baudrate, 921600)
        control.set_baud(115200, data)
        self.assertEqual(data.baudrate, 115200)
        self.assertEqual(FakeSerialModule.last.baud, 115200)
        self.assertNotIn("SAVE", FakeSerialModule.last.commands)
        self.assertNotIn("ERASE", FakeSerialModule.last.commands)
        control.close()

    def test_stop_is_sent_only_for_a_run_started_by_this_client(self):
        control = ControlPort("mock-control", 115200, FakeSerialModule)
        fake = FakeSerialModule.last
        control.stop()
        self.assertEqual(fake.commands, [])
        control.arm("rx", 7, 256, 5000)
        self.assertTrue(control.owns_run)
        control.stop()
        self.assertIn("STOP", fake.commands)
        self.assertFalse(control.owns_run)
        control.close()

    def test_tx_mode_uses_host_frame_parser(self):
        port = FakeDataPort()
        result = run_mode(FakeControl(port), port, 115200, "tx", 256, 1000)
        self.assertTrue(result["passed"])
        self.assertEqual(result["host_data_port_rx_valid_frames"], 1)
        self.assertEqual(result["host_data_port_rx_payload_bytes"], 256)

    def test_duplex_mode_checks_both_directions(self):
        port = FakeDataPort()
        result = run_mode(FakeControl(port), port, 921600, "duplex", 256, 1000)
        self.assertTrue(result["passed"])
        self.assertEqual(result["geek_rx_payload_bytes"], 256)
        self.assertEqual(result["host_data_port_rx_payload_bytes"], 256)


if __name__ == "__main__":
    unittest.main()
