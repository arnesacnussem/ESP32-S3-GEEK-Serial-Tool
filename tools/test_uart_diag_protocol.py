import unittest
import zlib

from tools.uart_diag_protocol import (
    GEEK_TO_HOST,
    HOST_TO_GEEK,
    make_frame,
    make_stream,
    minimum_uart_serialization_ms,
    parse_frames,
    parse_key_value_line,
)


class UartDiagProtocolTests(unittest.TestCase):
    def setUp(self):
        self.run_id = 0x12345678
        self.frames = [make_frame(self.run_id, HOST_TO_GEEK, sequence, length)
                       for sequence, length in enumerate((256, 256, 88))]

    def test_frame_round_trip_crc_and_direction(self):
        frame = make_frame(self.run_id, GEEK_TO_HOST, 0, 4)
        host_to_geek = make_frame(self.run_id, HOST_TO_GEEK, 0, 4)
        self.assertEqual(host_to_geek.hex(),
                         "4e4441507856341201000004001a4ca66d641700f2")
        self.assertEqual(frame[:4], b"NDAP")
        self.assertEqual(frame[8], GEEK_TO_HOST)
        self.assertEqual(int.from_bytes(frame[11:13], "little"), 4)
        self.assertEqual(zlib.crc32(frame[:-4]) & 0xFFFFFFFF,
                         int.from_bytes(frame[-4:], "little"))
        report = parse_frames(frame, self.run_id, GEEK_TO_HOST, 1)
        self.assertTrue(report.exact)
        self.assertEqual(report.valid_payload_bytes, 4)

    def test_missing_duplicate_reordered_and_crc_errors(self):
        missing = parse_frames(self.frames[0] + self.frames[2], self.run_id,
                               HOST_TO_GEEK, 3)
        self.assertEqual(missing.missing_sequences, (1,))

        duplicate = parse_frames(self.frames[0] + self.frames[1] + self.frames[1] + self.frames[2],
                                 self.run_id, HOST_TO_GEEK, 3)
        self.assertEqual(duplicate.duplicates, 1)

        reordered = parse_frames(self.frames[1] + self.frames[0] + self.frames[2],
                                 self.run_id, HOST_TO_GEEK, 3)
        self.assertGreater(reordered.out_of_order, 0)

        corrupt = bytearray(self.frames[1])
        corrupt[-5] ^= 1
        report = parse_frames(self.frames[0] + bytes(corrupt) + self.frames[2],
                              self.run_id, HOST_TO_GEEK, 3)
        self.assertEqual(report.bad_crc, 1)
        self.assertEqual(report.missing_sequences, (1,))

    def test_bounded_stream_size_and_control_status_line(self):
        stream = make_stream(self.run_id, HOST_TO_GEEK, 600)
        self.assertEqual(stream, b"".join(self.frames))
        status = parse_key_value_line(
            "STATUS state=done baud=921600 rx_bytes=600 fifo_overflow=0",
            "STATUS",
        )
        self.assertEqual(status["baud"], 921600)
        self.assertEqual(status["rx_bytes"], 600)
        self.assertEqual(status["state"], "done")
        self.assertIsNone(parse_key_value_line("noise", "STATUS"))

    def test_rejects_out_of_range_stream_and_frames(self):
        with self.assertRaises(ValueError):
            make_stream(self.run_id, HOST_TO_GEEK, 65537)
        with self.assertRaises(ValueError):
            make_frame(self.run_id, HOST_TO_GEEK, 0, 257)

    def test_timeout_lower_bound_uses_framed_8n1_wire_bytes(self):
        self.assertEqual(minimum_uart_serialization_ms(256, 115200), 24)


if __name__ == "__main__":
    unittest.main()
