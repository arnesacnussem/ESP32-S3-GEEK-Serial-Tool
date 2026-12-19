#include "../src/capture_core.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <vector>

using namespace CaptureBlocks;

static std::vector<uint8_t> readArchive(BlockRing& ring, const BlockRing::Snapshot& snapshot) {
  std::vector<uint8_t> result(snapshot.encodedSize);
  size_t position = 0;
  while (position < result.size()) {
    size_t copied = 0;
    assert(ring.read(snapshot, position, result.data() + position, 127, copied) == BlockRing::Result::Ok);
    assert(copied);
    position += copied;
  }
  return result;
}

static void testManyBlocks() {
  constexpr unsigned count = 1100;
  std::vector<uint8_t> memory(count * (kBlockHeaderSize + 3) + 100);
  BlockRing ring(memory.data(), memory.size());
  const uint8_t raw[] = {1, 2, 3, 4};
  const uint32_t checksum = crc32(raw, sizeof(raw));
  for (unsigned i = 0; i < count; ++i) {
    const uint8_t compressed[] = {static_cast<uint8_t>(i), static_cast<uint8_t>(i >> 8), 0xa5};
    assert(ring.append(uint64_t(i) * sizeof(raw), sizeof(raw), kCodecZstd,
                       checksum, compressed, sizeof(compressed)) == BlockRing::Result::Ok);
  }
  BlockRing::Info info{};
  assert(ring.info(info) == BlockRing::Result::Ok);
  assert(info.blockCount == count && info.oldestOffset == 0 && info.droppedRawBytes == 0);
  assert(info.rawDataBytes == count * sizeof(raw) && info.storedPayloadBytes == count * 3);
  assert(ring.size() == count * (kBlockHeaderSize + 3));
  BlockRing::Snapshot snapshot{};
  assert(ring.begin(snapshot, 0) == BlockRing::Result::Ok);
  uint32_t expectedCrc = checksum;
  for (unsigned i = 1; i < count; ++i) expectedCrc = crc32Combine(expectedCrc, checksum, sizeof(raw));
  assert(snapshot.rawCrc32 == expectedCrc);
  const auto archive = readArchive(ring, snapshot);
  size_t position = kArchiveHeaderSize;
  for (unsigned i = 0; i < count; ++i) {
    BlockHeader block{};
    assert(decodeBlockHeader(archive.data() + position, archive.size() - position, block));
    assert(block.codec == kCodecZstd && block.rawOffset == uint64_t(i) * sizeof(raw));
    assert(block.rawSize == sizeof(raw) && block.storedSize == 3 && block.rawCrc32 == checksum);
    position += kBlockHeaderSize;
    assert(archive[position] == uint8_t(i) && archive[position + 1] == uint8_t(i >> 8));
    assert(archive[position + 2] == 0xa5);
    position += 3;
  }
  assert(position == archive.size());
  assert(ring.begin(snapshot, count * sizeof(raw)) == BlockRing::Result::Ok);
  assert(snapshot.blockCount == 0 && snapshot.encodedSize == kArchiveHeaderSize);
}

static void testWrapAndGaps() {
  uint8_t memory[72] = {};
  BlockRing ring(memory, sizeof(memory));
  const uint8_t a[] = {1, 2, 3}, b[] = {4, 5, 6, 7, 8}, c[] = {9};
  assert(ring.append(0, 3, kCodecRaw, crc32(a, 3), a, 3) == BlockRing::Result::Ok);
  assert(ring.append(3, 5, kCodecRaw, crc32(b, 5), b, 5) == BlockRing::Result::Ok);
  BlockRing::Snapshot old{};
  assert(ring.begin(old, 0) == BlockRing::Result::Ok);
  // The ring is exactly full; the next record wraps to offset zero.
  assert(ring.append(8, 1, kCodecRaw, crc32(c, 1), c, 1) == BlockRing::Result::Ok);
  uint8_t scratch[8]; size_t copied = 0;
  assert(ring.read(old, 0, scratch, sizeof(scratch), copied) == BlockRing::Result::Invalidated);
  BlockRing::Info info{};
  assert(ring.info(info) == BlockRing::Result::Ok);
  assert(info.oldestOffset == 3 && info.writeOffset == 9 && info.rawDataBytes == 6);
  assert(info.storedPayloadBytes == 6 && info.blockCount == 2 && info.droppedRawBytes == 3);
  BlockRing::Snapshot snapshot{};
  assert(ring.begin(snapshot, 3) == BlockRing::Result::Ok);
  auto archive = readArchive(ring, snapshot);
  BlockHeader first{}, second{};
  size_t position = kArchiveHeaderSize;
  assert(decodeBlockHeader(archive.data() + position, archive.size() - position, first));
  position += kBlockHeaderSize;
  assert(first.rawOffset == 3 && first.rawSize == 5 && !memcmp(archive.data() + position, b, 5));
  position += 5;
  assert(decodeBlockHeader(archive.data() + position, archive.size() - position, second));
  position += kBlockHeaderSize;
  assert(second.rawOffset == 8 && second.rawSize == 1 && archive[position] == c[0]);
  assert(ring.appendGap(9, 7) == BlockRing::Result::Ok);
  assert(ring.info(info) == BlockRing::Result::Ok);
  assert(info.oldestOffset == 8 && info.writeOffset == 16 && info.droppedRawBytes == 8);
  assert(info.rawDataBytes == 1 && info.storedPayloadBytes == 1 && info.gapCount == 1);
  assert(ring.begin(snapshot, 8) == BlockRing::Result::Ok);
  assert(snapshot.rawDataBytes == 1 && snapshot.rawEnd == 16 && snapshot.flags == kArchiveHasGaps);
  archive = readArchive(ring, snapshot);
  position = kArchiveHeaderSize + kBlockHeaderSize + 1;
  assert(decodeBlockHeader(archive.data() + position, archive.size() - position, second));
  assert(second.codec == kCodecGap && second.rawOffset == 9 && second.rawSize == 7);
  assert(ring.append(16, 3, kCodecRaw, crc32(a, 3), a, 3) == BlockRing::Result::Ok);
  assert(ring.append(19, 5, kCodecRaw, crc32(b, 5), b, 5) == BlockRing::Result::Ok);
  assert(ring.info(info) == BlockRing::Result::Ok);
  assert(info.gapCount == 0 && info.rawDataBytes == 8 && info.storedPayloadBytes == 8);
  assert(info.oldestOffset == 16 && info.droppedRawBytes == 16);
  // The oldest header starts seven bytes before the physical end and wraps.
  assert(ring.begin(snapshot, 16) == BlockRing::Result::Ok);
  archive = readArchive(ring, snapshot);
  position = kArchiveHeaderSize;
  assert(decodeBlockHeader(archive.data() + position, archive.size() - position, first));
  position += kBlockHeaderSize;
  assert(first.rawOffset == 16 && first.rawSize == 3 && !memcmp(archive.data() + position, a, 3));
  position += 3;
  assert(decodeBlockHeader(archive.data() + position, archive.size() - position, second));
  position += kBlockHeaderSize;
  assert(second.rawOffset == 19 && second.rawSize == 5 && !memcmp(archive.data() + position, b, 5));

  // A different layout wraps the payload itself, rather than the header.
  uint8_t payloadWrap[80] = {}, prefix[13] = {};
  BlockRing payloadRing(payloadWrap, sizeof(payloadWrap));
  assert(payloadRing.append(0, sizeof(prefix), kCodecRaw, crc32(prefix, sizeof(prefix)),
                            prefix, sizeof(prefix)) == BlockRing::Result::Ok);
  assert(payloadRing.append(sizeof(prefix), sizeof(b), kCodecRaw, crc32(b, sizeof(b)),
                            b, sizeof(b)) == BlockRing::Result::Ok);
  assert(payloadRing.begin(snapshot, sizeof(prefix)) == BlockRing::Result::Ok);
  archive = readArchive(payloadRing, snapshot);
  assert(decodeBlockHeader(archive.data() + kArchiveHeaderSize,
                           archive.size() - kArchiveHeaderSize, first));
  assert(first.rawOffset == sizeof(prefix) && first.storedSize == sizeof(b));
  assert(!memcmp(archive.data() + kArchiveHeaderSize + kBlockHeaderSize, b, sizeof(b)));

  uint8_t compressedMemory[70] = {};
  BlockRing compressedRing(compressedMemory, sizeof(compressedMemory));
  const uint8_t compressed[] = {1, 2, 3};
  for (unsigned i = 0; i < 3; ++i)
    assert(compressedRing.append(i * 4, 4, kCodecZstd, 123, compressed, sizeof(compressed)) == BlockRing::Result::Ok);
  assert(compressedRing.info(info) == BlockRing::Result::Ok);
  assert(info.oldestOffset == 4 && info.droppedRawBytes == 4 && info.rawDataBytes == 8);
  assert(info.storedPayloadBytes == 6 && info.blockCount == 2 && compressedRing.size() == 70);
}

static void testBackgroundReplacement() {
  uint8_t memory[512] = {};
  BlockRing ring(memory, sizeof(memory));
  const uint8_t first[] = {1, 2, 3, 4, 5, 6};
  const uint8_t tail[] = {7, 8, 9};
  const uint8_t compressed[] = {0xaa, 0xbb};
  assert(ring.append(0, sizeof(first), kCodecRaw, crc32(first, sizeof(first)), first, sizeof(first)) == BlockRing::Result::Ok);
  BlockRing::Snapshot before{};
  assert(ring.begin(before, 0) == BlockRing::Result::Ok);
  // Simulate a slow compressor: the tail is committed raw before it finishes.
  assert(ring.append(sizeof(first), sizeof(tail), kCodecRaw, crc32(tail, sizeof(tail)), tail, sizeof(tail)) == BlockRing::Result::Ok);
  assert(!ring.compressLatest(0, compressed, sizeof(compressed), false, 0));
  auto archive = readArchive(ring, before);
  BlockHeader header{};
  assert(decodeBlockHeader(archive.data() + kArchiveHeaderSize, kBlockHeaderSize, header));
  assert(header.codec == kCodecRaw && header.rawOffset == 0);
  BlockRing::Snapshot snapshot{};
  assert(ring.begin(snapshot, 0) == BlockRing::Result::Ok);
  archive = readArchive(ring, snapshot);
  const size_t tailPos = kArchiveHeaderSize + kBlockHeaderSize + sizeof(first);
  assert(decodeBlockHeader(archive.data() + tailPos, kBlockHeaderSize, header));
  assert(header.rawOffset == sizeof(first) && header.codec == kCodecRaw);
  assert(!memcmp(archive.data() + tailPos + kBlockHeaderSize, tail, sizeof(tail)));
  size_t copied = 0; uint8_t scratch[8];
  assert(!ring.compressLatest(sizeof(first), tail, sizeof(tail), false, 0)); // No size benefit.
  assert(!ring.compressLatest(sizeof(first), compressed, sizeof(compressed), true, 0));
  assert(ring.read(snapshot, 0, scratch, 0, copied) == BlockRing::Result::Ok);
  assert(ring.compressLatest(sizeof(first), compressed, sizeof(compressed), false, 0));
  assert(ring.read(snapshot, 0, scratch, sizeof(scratch), copied) == BlockRing::Result::Invalidated);
  assert(ring.begin(snapshot, sizeof(first)) == BlockRing::Result::Ok);
  archive = readArchive(ring, snapshot);
  assert(decodeBlockHeader(archive.data() + kArchiveHeaderSize, kBlockHeaderSize, header));
  assert(header.codec == kCodecZstd && header.rawSize == sizeof(tail) && header.storedSize == sizeof(compressed));
  assert(!memcmp(archive.data() + kArchiveHeaderSize + kBlockHeaderSize, compressed, sizeof(compressed)));
  BlockRing::Info info{}; assert(ring.info(info) == BlockRing::Result::Ok);
  assert(info.rawDataBytes == sizeof(first) + sizeof(tail) && info.storedPayloadBytes == sizeof(first) + sizeof(compressed));
  assert(info.rawStoredBytes == kBlockHeaderSize + sizeof(first));
  assert(info.compressedStoredBytes == kBlockHeaderSize + sizeof(compressed));
  assert(info.rawStoredBytes + info.compressedStoredBytes == ring.size());
  // A compressor from before clear must not replace a new block at the same offset.
  assert(ring.clear() == BlockRing::Result::Ok && ring.generation() == 1);
  assert(ring.append(0, sizeof(first), kCodecRaw, crc32(first, sizeof(first)), first, sizeof(first)) == BlockRing::Result::Ok);
  assert(!ring.compressLatest(0, compressed, sizeof(compressed), false, 0));
  assert(ring.begin(snapshot, 0) == BlockRing::Result::Ok);
  archive = readArchive(ring, snapshot);
  assert(decodeBlockHeader(archive.data() + kArchiveHeaderSize, kBlockHeaderSize, header));
  assert(header.codec == kCodecRaw && !memcmp(archive.data() + kArchiveHeaderSize + kBlockHeaderSize, first, sizeof(first)));
  // A download snapshot must not block compression of a later, disjoint block.
  uint8_t otherMemory[128] = {};
  BlockRing other(otherMemory, sizeof(otherMemory));
  assert(other.append(0, sizeof(first), kCodecRaw, crc32(first, sizeof(first)), first, sizeof(first)) == BlockRing::Result::Ok);
  BlockRing::Snapshot active{};
  assert(other.begin(active, 0) == BlockRing::Result::Ok);
  assert(other.append(sizeof(first), sizeof(tail), kCodecRaw, crc32(tail, sizeof(tail)), tail, sizeof(tail)) == BlockRing::Result::Ok);
  assert(other.compressLatest(sizeof(first), compressed, sizeof(compressed), true, 0, active.rawEnd));
  archive = readArchive(other, active);
  assert(decodeBlockHeader(archive.data() + kArchiveHeaderSize, kBlockHeaderSize, header));
  assert(header.codec == kCodecRaw && !memcmp(archive.data() + kArchiveHeaderSize + kBlockHeaderSize, first, sizeof(first)));
}

struct ScanAppend {
  BlockRing* ring;
  uint64_t offset;
  bool done;
  ScanAppend(BlockRing* store, uint64_t cursor) : ring(store), offset(cursor), done(false) {}
};

static void appendDuringScan(void* context) {
  auto& state = *static_cast<ScanAppend*>(context);
  if (state.done) return;
  state.done = true;
  const uint8_t value = 42;
  assert(state.ring->append(state.offset, 1, kCodecRaw, crc32(&value, 1), &value, 1) == BlockRing::Result::Ok);
}

static void testCooperativeSnapshot() {
  uint8_t memory[128] = {};
  BlockRing ring(memory, sizeof(memory));
  const uint8_t value = 11;
  assert(ring.append(0, 1, kCodecRaw, crc32(&value, 1), &value, 1) == BlockRing::Result::Ok);
  ScanAppend state{&ring, 1};
  BlockRing::Snapshot snapshot{};
  assert(ring.begin(snapshot, 0, appendDuringScan, &state) == BlockRing::Result::Ok);
  assert(snapshot.blockCount == 1 && snapshot.rawEnd == 1);
  assert(readArchive(ring, snapshot).size() == kArchiveHeaderSize + kBlockHeaderSize + 1);
  uint8_t tight[33] = {};
  BlockRing small(tight, sizeof(tight));
  assert(small.append(0, 1, kCodecRaw, crc32(&value, 1), &value, 1) == BlockRing::Result::Ok);
  ScanAppend overwrites{&small, 1};
  assert(small.begin(snapshot, 0, appendDuringScan, &overwrites) == BlockRing::Result::Invalidated);
}

int main() {
  testManyBlocks();
  testWrapAndGaps();
  testBackgroundReplacement();
  testCooperativeSnapshot();
  const uint8_t a[] = "abc", b[] = "defgh", joined[] = "abcdefgh";
  assert(crc32Combine(crc32(a, 3), crc32(b, 5), 5) == crc32(joined, 8));

  uint8_t payload[80] = {};
  BlockRing store(payload, sizeof(payload));
  assert(store.append(0, 3, kCodecRaw, crc32(a, 3), a, 3) == BlockRing::Result::Ok);
  BlockRing::Snapshot activeSnapshot{};
  assert(store.begin(activeSnapshot, 0) == BlockRing::Result::Ok);
  assert(store.append(3, 5, kCodecRaw, crc32(b, 5), b, 5) == BlockRing::Result::Ok);
  std::vector<uint8_t> activeArchive(activeSnapshot.encodedSize);
  size_t activeCopied = 0;
  assert(store.read(activeSnapshot, 0, activeArchive.data(), activeArchive.size(), activeCopied) == BlockRing::Result::Ok);
  assert(activeCopied == activeArchive.size());
  ArchiveHeader activeHeader{};
  assert(decodeArchiveHeader(activeArchive.data(), activeArchive.size(), activeHeader));
  assert(activeHeader.rawEnd == 3 && activeHeader.blockCount == 1);
  BlockRing::Snapshot snapshot{};
  assert(store.begin(snapshot, 0) == BlockRing::Result::Ok);
  assert(snapshot.rawStart == 0 && snapshot.rawEnd == 8 && snapshot.rawDataBytes == 8);
  assert(snapshot.blockCount == 2 && snapshot.encodedSize == kArchiveHeaderSize + 2 * (kBlockHeaderSize + 4));

  std::vector<uint8_t> archive(snapshot.encodedSize);
  size_t offset = 0;
  while (offset < archive.size()) {
    size_t copied = 0;
    assert(store.read(snapshot, offset, archive.data() + offset, 17, copied) == BlockRing::Result::Ok);
    assert(copied > 0); offset += copied;
  }
  ArchiveHeader archiveHeader{};
  assert(decodeArchiveHeader(archive.data(), archive.size(), archiveHeader));
  assert(archiveHeader.rawStart == 0 && archiveHeader.rawEnd == 8 && archiveHeader.rawCrc32 == crc32(joined, 8));
  size_t pos = kArchiveHeaderSize;
  BlockHeader block{};
  assert(decodeBlockHeader(archive.data() + pos, archive.size() - pos, block));
  assert(block.codec == kCodecRaw && block.rawSize == 3 && block.rawCrc32 == crc32(a, 3));
  pos += kBlockHeaderSize; assert(!memcmp(archive.data() + pos, a, 3)); pos += 3;
  assert(decodeBlockHeader(archive.data() + pos, archive.size() - pos, block));
  assert(block.codec == kCodecRaw && block.rawSize == 5 && block.rawCrc32 == crc32(b, 5));
  pos += kBlockHeaderSize; assert(!memcmp(archive.data() + pos, b, 5)); pos += 5;
  assert(pos == archive.size());
  size_t copied = 99;
  assert(store.read(snapshot, archive.size(), archive.data(), 1, copied) == BlockRing::Result::End && copied == 0);

  // A snapshot is invalidated if any new record evicts its first record.
  uint8_t smallPayload[72] = {};
  BlockRing small(smallPayload, sizeof(smallPayload));
  assert(small.append(0, 3, kCodecRaw, crc32(a, 3), a, 3) == BlockRing::Result::Ok);
  BlockRing::Snapshot old{};
  assert(small.begin(old, 0) == BlockRing::Result::Ok);
  assert(small.append(3, 5, kCodecRaw, crc32(b, 5), b, 5) == BlockRing::Result::Ok);
  BlockRing::Snapshot retained{};
  assert(small.begin(retained, 3) == BlockRing::Result::Ok);
  const uint8_t last = 'x';
  assert(small.append(8, 1, kCodecRaw, crc32(&last, 1), &last, 1) == BlockRing::Result::Ok);
  uint8_t readBuf[16] = {};
  assert(small.read(old, 0, readBuf, sizeof(readBuf), copied) == BlockRing::Result::Invalidated);
  assert(small.read(retained, 0, readBuf, sizeof(readBuf), copied) == BlockRing::Result::Ok);
  BlockRing::Info info{};
  assert(small.info(info) == BlockRing::Result::Ok);
  assert(info.oldestOffset == 3 && info.writeOffset == 9 && info.droppedRawBytes == 3);
  assert(info.rawDataBytes == 6);
  assert(small.begin(old, 4) == BlockRing::Result::Gap); // Can't resume inside a block.

  // Queue overflow is represented explicitly between retained raw ranges.
  uint8_t gapPayload[80] = {};
  BlockRing withGap(gapPayload, sizeof(gapPayload));
  assert(withGap.appendGap(0, 4) == BlockRing::Result::Ok);
  assert(withGap.append(4, 3, kCodecRaw, crc32(a, 3), a, 3) == BlockRing::Result::Ok);
  BlockRing::Snapshot gapSnapshot{};
  assert(withGap.begin(gapSnapshot, 0) == BlockRing::Result::Ok);
  std::vector<uint8_t> gapArchive(gapSnapshot.encodedSize);
  offset = 0;
  while (offset < gapArchive.size()) {
    size_t n = 0;
    assert(withGap.read(gapSnapshot, offset, gapArchive.data() + offset, 32, n) == BlockRing::Result::Ok);
    assert(n); offset += n;
  }
  ArchiveHeader gapInfo{};
  assert(decodeArchiveHeader(gapArchive.data(), gapArchive.size(), gapInfo));
  assert((gapInfo.flags & kArchiveHasGaps) && gapInfo.rawStart == 0 && gapInfo.rawEnd == 7);
  BlockHeader gapBlock{};
  assert(decodeBlockHeader(gapArchive.data() + kArchiveHeaderSize, kBlockHeaderSize, gapBlock));
  assert(gapBlock.codec == kCodecGap && gapBlock.rawSize == 4 && gapBlock.storedSize == 0);

  puts("capture block tests passed");
}
