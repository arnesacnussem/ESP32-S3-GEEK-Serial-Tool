#include "../src/uart_diag_protocol.h"
#include <assert.h>
#include <stdio.h>

using namespace UartDiagProtocol;

static size_t make(uint32_t runId, uint16_t sequence, uint8_t* out) {
  const uint16_t payloadLength = sequence == 2 ? 88 : 256;
  return makeFrame(runId, kHostToGeek, sequence, payloadLength, out, kMaxFrameBytes);
}

static void testCrcAndFrameStream() {
  const uint8_t vector[] = "123456789";
  assert(crc32(vector, sizeof(vector) - 1) == 0xcbf43926u);

  const uint8_t golden[] = {
      0x4e, 0x44, 0x41, 0x50, 0x78, 0x56, 0x34, 0x12, 0x01, 0x00, 0x00,
      0x04, 0x00, 0x1a, 0x4c, 0xa6, 0x6d, 0x64, 0x17, 0x00, 0xf2};
  uint8_t encoded[UartDiagProtocol::kMaxFrameBytes] = {};
  const size_t encodedLength = makeFrame(0x12345678, kHostToGeek, 0, 4,
                                         encoded, sizeof(encoded));
  assert(encodedLength == sizeof(golden));
  assert(memcmp(encoded, golden, sizeof(golden)) == 0);

  constexpr uint32_t runId = 0x12345678;
  uint8_t frames[3][kMaxFrameBytes] = {};
  size_t lengths[3] = {};
  for (uint16_t sequence = 0; sequence < 3; ++sequence)
    lengths[sequence] = make(runId, sequence, frames[sequence]);

  FrameDecoder decoder;
  decoder.begin(runId, kHostToGeek, 3);
  for (uint16_t frame = 0; frame < 3; ++frame) {
    for (size_t offset = 0; offset < lengths[frame];) {
      size_t count = lengths[frame] - offset;
      if (count > 7) count = 7;
      decoder.feed(frames[frame] + offset, count);
      offset += count;
    }
  }
  decoder.finish();
  FrameStats result = decoder.stats();
  assert(result.validFrames == 3);
  assert(result.payloadBytes == 600);
  assert(result.missingFrames == 0);
  assert(result.badCrc == 0);
  assert(result.partialFrames == 0);
}

static FrameStats analyzeFrames(const uint8_t* const* frames, const size_t* lengths,
                                const uint8_t* order, size_t count) {
  FrameDecoder decoder;
  decoder.begin(0x12345678, kHostToGeek, 3);
  for (size_t i = 0; i < count; ++i) decoder.feed(frames[order[i]], lengths[order[i]]);
  decoder.finish();
  return decoder.stats();
}

static void testLossDuplicateReorderAndCorruption() {
  constexpr uint32_t runId = 0x12345678;
  uint8_t storage[3][kMaxFrameBytes] = {};
  size_t lengths[3] = {};
  const uint8_t* frames[3] = {storage[0], storage[1], storage[2]};
  for (uint16_t sequence = 0; sequence < 3; ++sequence)
    lengths[sequence] = make(runId, sequence, storage[sequence]);

  const uint8_t missingOrder[] = {0, 2};
  FrameStats missing = analyzeFrames(frames, lengths, missingOrder, 2);
  assert(missing.validFrames == 2 && missing.missingFrames == 1);

  const uint8_t duplicateOrder[] = {0, 1, 1, 2};
  FrameDecoder duplicate;
  duplicate.begin(runId, kHostToGeek, 3);
  duplicate.feed(frames[0], lengths[0]);
  duplicate.feed(frames[1], lengths[1]);
  duplicate.feed(frames[1], lengths[1]);
  duplicate.feed(frames[2], lengths[2]);
  duplicate.finish();
  assert(duplicate.stats().duplicates == 1);
  (void)duplicateOrder;

  const uint8_t reorderedOrder[] = {1, 0, 2};
  FrameStats reordered = analyzeFrames(frames, lengths, reorderedOrder, 3);
  assert(reordered.outOfOrder == 1);
  assert(reordered.missingFrames == 0);

  uint8_t corrupted[kMaxFrameBytes];
  memcpy(corrupted, frames[1], lengths[1]);
  corrupted[lengths[1] - 5] ^= 0x40;
  FrameDecoder badCrc;
  badCrc.begin(runId, kHostToGeek, 3);
  badCrc.feed(frames[0], lengths[0]);
  badCrc.feed(corrupted, lengths[1]);
  badCrc.feed(frames[2], lengths[2]);
  badCrc.finish();
  assert(badCrc.stats().badCrc == 1);
  assert(badCrc.stats().missingFrames == 1);
}

int main() {
  testCrcAndFrameStream();
  testLossDuplicateReorderAndCorruption();
  puts("UART diagnostic protocol tests passed");
}
