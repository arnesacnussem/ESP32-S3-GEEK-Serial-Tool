#!/usr/bin/env python3
"""Bounded USB-UART ↔ GEEK UART diagnostic runner (diagnostic firmware only)."""

import argparse
import json
import os
import sys
import threading
import time

from uart_diag_protocol import (
    GEEK_TO_HOST,
    HOST_TO_GEEK,
    make_stream,
    minimum_uart_serialization_ms,
    parse_frames,
    parse_key_value_line,
)


SUPPORTED_BAUDS = (9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600)
DEFAULT_RATES = (115200, 921600)
MAX_PAYLOAD_BYTES = 65536
MAX_TIMEOUT_MS = 60000
SERIAL_TIMEOUT_S = 0.05


class ControlPort:
    def __init__(self, port, baud, serial_module):
        self.serial = open_safe_serial(port, baud, serial_module)
        self.owns_run = False

    def close(self):
        self.serial.close()

    def _read_diag_line(self, timeout_s):
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            raw = self.serial.readline()
            if not raw:
                continue
            line = raw.decode("ascii", errors="replace").strip()
            if line.startswith("[UART-DIAG]"):
                return line
        raise TimeoutError("USB console did not return a [UART-DIAG] response")

    def command(self, command, expected_prefix, timeout_s=3.0):
        data = (command + "\n").encode("ascii")
        self.serial.write(data)
        self.serial.flush()
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            line = self._read_diag_line(max(0.01, deadline - time.monotonic()))
            if line.startswith(expected_prefix):
                return line
            if " ERR " in line:
                raise RuntimeError(line)
        raise TimeoutError(f"USB console command timed out: {command}")

    def status(self):
        line = self.command("STATUS", "[UART-DIAG] STATUS", timeout_s=2.0)
        values = parse_key_value_line(line, "[UART-DIAG] STATUS")
        if not values or values.get("profile") != "uart_diag":
            raise RuntimeError("USB console is not running the isolated UART diagnostic firmware")
        return values

    def set_baud(self, baud, data_port):
        status = self.status()
        if status["baud"] == baud:
            data_port.baudrate = baud
            return
        self.command(f"SET_BAUD {baud}", "[UART-DIAG] BAUD_PENDING", timeout_s=2.0)
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            status = self.status()
            if status["baud"] == baud and status["baud_status"] == 2:
                data_port.baudrate = baud
                return
            if status["baud_status"] in (3, 4):
                raise RuntimeError(f"GEEK UART baud change failed: {status}")
            time.sleep(0.05)
        raise TimeoutError(f"GEEK did not apply runtime baud {baud}")

    def arm(self, mode, run_id, payload_bytes, timeout_ms):
        line = self.command(
            f"ARM {mode.upper()} {run_id} {payload_bytes} {timeout_ms}",
            "[UART-DIAG] ARMED",
            timeout_s=2.0,
        )
        self.owns_run = True
        return line

    def wait_terminal(self, timeout_ms):
        deadline = time.monotonic() + timeout_ms / 1000.0 + 2.0
        while time.monotonic() < deadline:
            status = self.status()
            if status["state"] in ("done", "timeout", "stopped"):
                self.owns_run = False
                return status
            time.sleep(0.05)
        raise TimeoutError("GEEK diagnostic run did not reach a terminal state")

    def stop(self):
        if not self.owns_run:
            return
        try:
            line = self.command("STOP", "[UART-DIAG] STOP_REQUESTED", timeout_s=1.0)
            if "active=0" in line:
                self.owns_run = False
                return
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                if self.status()["state"] in ("idle", "done", "timeout", "stopped"):
                    self.owns_run = False
                    return
                time.sleep(0.05)
        except (RuntimeError, TimeoutError, OSError):
            pass


class BoundedSerialReader(threading.Thread):
    def __init__(self, port, expected_bytes, timeout_s, extra_limit=4096):
        super().__init__(daemon=True)
        self.port = port
        self.expected_bytes = expected_bytes
        self.timeout_s = timeout_s
        self.capture_limit = expected_bytes + extra_limit
        self.data = bytearray()
        self.error = None
        self.stop_requested = threading.Event()

    def run(self):
        deadline = time.monotonic() + self.timeout_s
        quiet_since = None
        while not self.stop_requested.is_set() and time.monotonic() < deadline:
            remaining = self.capture_limit - len(self.data)
            if remaining <= 0:
                self.error = "Data port receive capture reached its fixed safety limit"
                return
            chunk = self.port.read(min(512, remaining))
            if chunk:
                self.data.extend(chunk)
                quiet_since = None
                if len(self.data) >= self.expected_bytes:
                    quiet_since = time.monotonic()
            elif quiet_since is not None and time.monotonic() - quiet_since >= 0.1:
                return

    def stop(self):
        self.stop_requested.set()


def open_safe_serial(port, baud, serial_module):
    serial_port = serial_module.Serial(
        port=None,
        baudrate=baud,
        timeout=SERIAL_TIMEOUT_S,
        write_timeout=5.0,
        rtscts=False,
        dsrdtr=False,
    )
    serial_port.port = port
    # Set before open so pyserial never asserts either modem-control line.
    serial_port.dtr = False
    serial_port.rts = False
    serial_port.open()
    return serial_port


def parse_rates(text):
    rates = tuple(int(item.strip()) for item in text.split(",") if item.strip())
    if not rates or any(rate not in SUPPORTED_BAUDS for rate in rates):
        raise argparse.ArgumentTypeError(f"rates must be selected from {SUPPORTED_BAUDS}")
    if len(set(rates)) != len(rates):
        raise argparse.ArgumentTypeError("rate list contains duplicates")
    return rates


def parse_modes(text):
    modes = tuple(item.strip().lower() for item in text.split(",") if item.strip())
    if not modes or any(mode not in ("rx", "tx", "duplex") for mode in modes):
        raise argparse.ArgumentTypeError("modes must be rx,tx,duplex")
    if len(set(modes)) != len(modes):
        raise argparse.ArgumentTypeError("mode list contains duplicates")
    return modes


def frame_count(payload_bytes):
    return (payload_bytes + 255) // 256


def wire_bytes(payload_bytes):
    frames = frame_count(payload_bytes)
    return payload_bytes + frames * 17


def check_data_port_quiet(port):
    waiting = port.in_waiting
    if waiting:
        raise RuntimeError(
            f"Data port already has {waiting} unread byte(s); refusing to discard or mix them"
        )


def run_mode(control, data_port, rate, mode, payload_bytes, timeout_ms):
    run_id = int.from_bytes(os.urandom(4), "little")
    expected_frames = frame_count(payload_bytes)
    expected_wire = wire_bytes(payload_bytes)
    rx_stream = make_stream(run_id, HOST_TO_GEEK, payload_bytes)
    tx_stream = make_stream(run_id, GEEK_TO_HOST, payload_bytes)

    check_data_port_quiet(data_port)
    reader = None
    if mode in ("tx", "duplex"):
        reader = BoundedSerialReader(data_port, len(tx_stream), timeout_ms / 1000.0 + 2.0)
        reader.start()

    overall_start = time.perf_counter()
    host_flush_seconds = None
    try:
        armed = control.arm(mode, run_id, payload_bytes, timeout_ms)
        if f"run={run_id}" not in armed or f"mode={mode.upper()}" not in armed:
            raise RuntimeError(f"USB console armed a different test: {armed}")
        if mode in ("rx", "duplex"):
            tx_start = time.perf_counter()
            written = data_port.write(rx_stream)
            data_port.flush()
            host_flush_seconds = time.perf_counter() - tx_start
            if written != len(rx_stream):
                raise IOError(f"Data port accepted {written}/{len(rx_stream)} bytes")

        if reader:
            reader.join(timeout_ms / 1000.0 + 2.0)
            if reader.is_alive():
                raise TimeoutError("Data port reader did not exit within the bounded test timeout")

        status = control.wait_terminal(timeout_ms)
    finally:
        if reader and reader.is_alive():
            reader.stop()
            reader.join(0.2)
    overall_seconds = time.perf_counter() - overall_start
    host_data = bytes(reader.data) if reader else b""
    if reader and reader.error:
        raise RuntimeError(reader.error)
    host_report = None
    if reader:
        host_report = parse_frames(host_data, run_id, GEEK_TO_HOST, expected_frames)

    result = {
        "mode": mode,
        "baud": rate,
        "run_id": f"{run_id:08x}",
        "payload_bytes_per_direction": payload_bytes,
        "wire_bytes_per_direction": expected_wire,
        "frames_per_direction": expected_frames,
        "overall_seconds": round(overall_seconds, 4),
        "host_data_port_write_flush_seconds": round(host_flush_seconds, 4) if host_flush_seconds is not None else None,
        "geek_rx_wire_bytes": status["rx_wire_bytes"],
        "geek_rx_payload_bytes": status["rx_payload_bytes"],
        "geek_rx_valid_frames": status["rx_frames"],
        "geek_rx_missing_frames": status["rx_missing"],
        "geek_rx_duplicates": status["rx_duplicates"],
        "geek_rx_out_of_order": status["rx_out_of_order"],
        "geek_rx_bad_crc": status["rx_bad_crc"],
        "geek_rx_foreign_frames": status["rx_foreign"],
        "geek_rx_partial_frames": status["rx_partial"],
        "geek_rx_fifo_overflow_events": status["fifo_overflow"],
        "geek_rx_driver_full_events": status["driver_full"],
        "geek_rx_framing_errors": status["framing_errors"],
        "geek_tx_wire_queued": status["tx_wire_queued"],
        "geek_tx_payload_bytes": status["tx_payload_bytes"],
        "geek_tx_drain_done": bool(status["tx_drain_done"]),
        "geek_state": status["state"],
        "psram_overwrite": "not_instrumented_in_uart_diag_firmware",
        "preview_drop": "not_instrumented_in_uart_diag_firmware",
    }
    if host_report is not None:
        result["host_data_port_rx_wire_bytes"] = len(host_data)
        result["host_data_port_rx_valid_frames"] = len(host_report.valid_sequences)
        result["host_data_port_rx_payload_bytes"] = host_report.valid_payload_bytes
        result["host_data_port_rx_missing_frames"] = list(host_report.missing_sequences)
        result["host_data_port_rx_duplicates"] = host_report.duplicates
        result["host_data_port_rx_out_of_order"] = host_report.out_of_order
        result["host_data_port_rx_bad_crc"] = host_report.bad_crc
        result["host_data_port_rx_foreign_frames"] = host_report.foreign_frames
        result["host_data_port_rx_unexpected_sequences"] = list(host_report.unexpected_sequences)
        result["host_data_port_rx_partial_frames"] = host_report.partial_frames
        result["host_data_port_rx_exact"] = host_report.exact
    if host_flush_seconds:
        result["host_data_port_flush_wire_bytes_per_second"] = round(expected_wire / host_flush_seconds, 1)
    if mode in ("rx", "duplex") and overall_seconds:
        result["host_to_geek_end_to_end_wire_bytes_per_second"] = round(status["rx_wire_bytes"] / overall_seconds, 1)
    if mode in ("tx", "duplex") and overall_seconds:
        result["geek_to_host_end_to_end_wire_bytes_per_second"] = round(len(host_data) / overall_seconds, 1)
    rx_ok = mode not in ("rx", "duplex") or (
        status["rx_wire_bytes"] == expected_wire and
        status["rx_frames"] == expected_frames and
        status["rx_payload_bytes"] == payload_bytes and
        status["rx_missing"] == 0 and status["rx_duplicates"] == 0 and
        status["rx_out_of_order"] == 0 and status["rx_bad_crc"] == 0 and
        status["rx_foreign"] == 0 and status["rx_partial"] == 0 and
        status["fifo_overflow"] == 0 and status["driver_full"] == 0 and
        status["framing_errors"] == 0
    )
    tx_ok = mode not in ("tx", "duplex") or (
        host_report is not None and host_report.exact and len(host_data) == expected_wire and
        status["tx_wire_queued"] == expected_wire and
        status["tx_frames_queued"] == expected_frames and
        status["tx_payload_bytes"] == payload_bytes and status["tx_drain_done"] == 1
    )
    result["passed"] = status["state"] == "done" and rx_ok and tx_ok
    return result


def create_parser():
    parser = argparse.ArgumentParser(
        description="Direct USB-UART adapter ↔ GEEK GPIO44/43 UART test using an isolated UART diagnostic firmware."
    )
    parser.add_argument("--run", action="store_true", help="actually open serial ports and transmit test frames")
    parser.add_argument("--control-port", help="GEEK USB diagnostic console")
    parser.add_argument("--data-port", help="USB-UART adapter")
    parser.add_argument("--rates", type=parse_rates, default=DEFAULT_RATES,
                        help="explicit comma-separated UART baud list (default 115200,921600)")
    parser.add_argument("--modes", type=parse_modes, default=("rx", "tx", "duplex"),
                        help="comma-separated rx,tx,duplex modes")
    parser.add_argument("--payload-bytes", type=int, default=256,
                        help="payload bytes per direction/run; default is conservative 256")
    parser.add_argument("--timeout-ms", type=int, default=5000,
                        help="bounded timeout per run, 100..60000 ms")
    return parser


def main(argv=None):
    parser = create_parser()
    args = parser.parse_args(argv)
    if args.run and not (args.control_port and args.data_port):
        parser.error("--run requires --control-port and --data-port")
    if args.control_port and args.data_port and args.control_port.casefold() == args.data_port.casefold():
        parser.error("Control and data must be different ports")
    if not 1 <= args.payload_bytes <= 65536:
        parser.error("--payload-bytes must be in 1..65536")
    if not 100 <= args.timeout_ms <= 60000:
        parser.error("--timeout-ms must be in 100..60000")
    for rate in args.rates:
        minimum_ms = minimum_uart_serialization_ms(args.payload_bytes, rate) + 1000
        if args.timeout_ms < minimum_ms:
            parser.error(f"timeout is below 8N1 wire-time plus 1 s margin at {rate} baud ({minimum_ms} ms)")
    expected_rx_runs = sum(mode in ("rx", "duplex") for mode in args.modes) * len(args.rates)
    required_rx_bytes = expected_rx_runs * wire_bytes(args.payload_bytes)
    print(f"plan: rates={args.rates} modes={args.modes} payload={args.payload_bytes}B "
          f"wire/rx-run={wire_bytes(args.payload_bytes)}B total_rx_wire={required_rx_bytes}B")
    print("data path: USB-UART adapter↔GEEK GPIO44/43; USB console carries commands/status only")
    print("diagnostic profile: no BLE, LittleFS, Preferences writes, PSRAM ring or preview metrics")
    if not args.run:
        print("dry run only; pass --run to open ports and transmit bounded test frames")
        return 0

    try:
        import serial
    except ImportError as exc:
        raise SystemExit("pyserial missing; install with: python -m pip install pyserial") from exc

    control_serial = data_serial = None
    control = None
    diagnostic_confirmed = False
    initial_baud = None
    results = []
    exit_code = 2
    try:
        control = ControlPort(args.control_port, 115200, serial)
        status = control.status()
        initial_baud = status["baud"]
        if initial_baud != 115200:
            raise RuntimeError(f"diagnostic console must start at 115200, got {initial_baud}")
        if status.get("storage") != "none" or status.get("profile") != "uart_diag":
            raise RuntimeError("refusing to run: USB console is not the isolated diagnostic firmware")
        if status.get("nvs_write") != "none":
            raise RuntimeError("refusing to run: diagnostic firmware does not confirm NVS writes are disabled")
        if status["state"] not in ("idle", "done", "timeout", "stopped"):
            raise RuntimeError(f"diagnostic firmware is already active: {status}")
        diagnostic_confirmed = True

        data_serial = open_safe_serial(args.data_port, initial_baud, serial)
        data_serial.write_timeout = args.timeout_ms / 1000.0 + 2.0
        check_data_port_quiet(data_serial)
        rates_change_baud = any(rate != initial_baud for rate in args.rates)
        if rates_change_baud:
            print("baud changes are runtime-only in the diagnostic image; NVS is not written")

        for rate in args.rates:
            control.set_baud(rate, data_serial)
            for mode in args.modes:
                check_data_port_quiet(data_serial)
                result = run_mode(control, data_serial, rate, mode,
                                 args.payload_bytes, args.timeout_ms)
                results.append(result)
                print(json.dumps(result, sort_keys=True))
            control.set_baud(initial_baud, data_serial)

        exit_code = 0 if all(result["passed"] for result in results) else 2
    except KeyboardInterrupt:
        print("interrupted; attempting bounded stop and runtime baud restore", file=sys.stderr)
        exit_code = 130
    except Exception as exc:
        print(f"UART diagnostic stopped: {exc}", file=sys.stderr)
    finally:
        if control and diagnostic_confirmed:
            control.stop()
            if initial_baud is not None and data_serial and data_serial.is_open:
                try:
                    control.set_baud(initial_baud, data_serial)
                except Exception as exc:
                    print(f"WARNING: runtime UART baud restore failed: {exc}", file=sys.stderr)
                    exit_code = 2
        if data_serial and data_serial.is_open:
            data_serial.close()
        if control:
            control.close()
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
