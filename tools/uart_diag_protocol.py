"""Wire protocol shared by the UART diagnostic firmware and host script."""

from dataclasses import dataclass
import struct
import zlib


MAGIC = b"NDAP"
HEADER = struct.Struct("<4sIBHH")
CRC = struct.Struct("<I")
MAX_FRAME_PAYLOAD = 256
MAX_FRAMES = 256
HOST_TO_GEEK = 1
GEEK_TO_HOST = 2


@dataclass(frozen=True)
class FrameReport:
    valid_sequences: tuple
    missing_sequences: tuple
    unexpected_sequences: tuple
    valid_payload_bytes: int
    bad_crc: int
    duplicates: int
    out_of_order: int
    foreign_frames: int
    partial_frames: int
    exact: bool


def payload_byte(run_id, direction, sequence, index):
    value = (run_id ^ (direction << 24) ^ (sequence * 0x9E3779B9) ^
             (index * 0x85EBCA6B) ^ 0xA5B3571D) & 0xFFFFFFFF
    value ^= value >> 16
    value = (value * 0x7FEB352D) & 0xFFFFFFFF
    value ^= value >> 15
    value = (value * 0x846CA68B) & 0xFFFFFFFF
    value ^= value >> 16
    return value & 0xFF


def make_frame(run_id, direction, sequence, payload_length):
    if not 0 <= run_id <= 0xFFFFFFFF:
        raise ValueError("run_id must fit u32")
    if direction not in (HOST_TO_GEEK, GEEK_TO_HOST):
        raise ValueError("invalid UART diagnostic direction")
    if not 0 <= sequence < MAX_FRAMES:
        raise ValueError("sequence exceeds bounded frame count")
    if not 0 <= payload_length <= MAX_FRAME_PAYLOAD:
        raise ValueError("payload length exceeds frame bound")
    header = HEADER.pack(MAGIC, run_id, direction, sequence, payload_length)
    payload = bytes(payload_byte(run_id, direction, sequence, i) for i in range(payload_length))
    body = header + payload
    return body + CRC.pack(zlib.crc32(body) & 0xFFFFFFFF)


def make_stream(run_id, direction, payload_bytes, frame_payload=MAX_FRAME_PAYLOAD):
    if not 0 <= payload_bytes <= MAX_FRAMES * MAX_FRAME_PAYLOAD:
        raise ValueError("payload size exceeds 64 KiB diagnostic bound")
    if not 1 <= frame_payload <= MAX_FRAME_PAYLOAD:
        raise ValueError("invalid frame payload size")
    chunks = []
    remaining = payload_bytes
    sequence = 0
    while remaining:
        count = min(remaining, frame_payload)
        chunks.append(make_frame(run_id, direction, sequence, count))
        remaining -= count
        sequence += 1
    return b"".join(chunks)


def minimum_uart_serialization_ms(payload_bytes, baud):
    """8N1 wire-time lower bound; scheduling/USB latency is additional."""
    if not 0 <= payload_bytes <= MAX_FRAMES * MAX_FRAME_PAYLOAD:
        raise ValueError("payload size exceeds 64 KiB diagnostic bound")
    if baud <= 0:
        raise ValueError("baud must be positive")
    wire = len(make_stream(0, HOST_TO_GEEK, payload_bytes))
    return (wire * 10 * 1000 + baud - 1) // baud


def parse_frames(data, run_id, direction, expected_frames):
    if not 0 <= expected_frames <= MAX_FRAMES:
        raise ValueError("expected frame count exceeds diagnostic bound")
    sequences = []
    payload_bytes = bad_crc = foreign = partial = 0
    cursor = 0
    while True:
        marker = data.find(MAGIC, cursor)
        if marker < 0:
            break
        if len(data) - marker < HEADER.size:
            partial += 1
            break
        magic, found_run, found_direction, sequence, length = HEADER.unpack_from(data, marker)
        if (magic != MAGIC or found_run != run_id or found_direction != direction or
                length > MAX_FRAME_PAYLOAD):
            cursor = marker + 1
            continue
        end = marker + HEADER.size + length + CRC.size
        if end > len(data):
            partial += 1
            break
        body_end = end - CRC.size
        expected_crc = CRC.unpack_from(data, body_end)[0]
        if (zlib.crc32(data[marker:body_end]) & 0xFFFFFFFF) != expected_crc:
            bad_crc += 1
        else:
            if sequence >= expected_frames:
                foreign += 1
            else:
                sequences.append(sequence)
                payload_bytes += length
        cursor = end

    counts = {}
    out_of_order = 0
    previous = None
    for sequence in sequences:
        counts[sequence] = counts.get(sequence, 0) + 1
        if previous is not None and sequence < previous:
            out_of_order += 1
        previous = sequence
    duplicates = sum(count - 1 for count in counts.values())
    expected = set(range(expected_frames))
    present = set(counts)
    missing = tuple(sorted(expected - present))
    unexpected = tuple(sorted(present - expected))
    exact = not (missing or unexpected or duplicates or out_of_order or bad_crc or foreign or partial)
    return FrameReport(tuple(sequences), missing, unexpected, payload_bytes,
                       bad_crc, duplicates, out_of_order, foreign, partial, exact)


def parse_key_value_line(line, prefix):
    line = line.strip()
    if not line.startswith(prefix + " "):
        return None
    result = {}
    for item in line[len(prefix) + 1:].split():
        if "=" not in item:
            continue
        key, value = item.split("=", 1)
        try:
            result[key] = int(value, 0)
        except ValueError:
            result[key] = value
    return result
