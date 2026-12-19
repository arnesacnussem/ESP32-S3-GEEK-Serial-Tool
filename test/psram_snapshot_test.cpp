#include "../src/psram_snapshot.h"
#include <assert.h>
#include <string.h>
#include <mutex>
#include <thread>
#include <vector>

static std::vector<uint8_t> decodeRawSnapshot(PsramSnapshot& sync, const PsramSnapshot::Snapshot& snapshot) {
  std::vector<uint8_t> encoded(snapshot.length), decoded;
  for (size_t offset = 0; offset < encoded.size();) {
    size_t copied = 0;
    assert(sync.read(snapshot, offset, encoded.data() + offset, encoded.size() - offset, copied) == PsramSnapshot::Result::Ok);
    assert(copied); offset += copied;
  }
  CaptureBlocks::ArchiveHeader archive{};
  assert(CaptureBlocks::decodeArchiveHeader(encoded.data(), encoded.size(), archive));
  size_t offset = CaptureBlocks::kArchiveHeaderSize;
  for (uint32_t i = 0; i < archive.blockCount; ++i) {
    CaptureBlocks::BlockHeader block{};
    assert(CaptureBlocks::decodeBlockHeader(encoded.data() + offset, encoded.size() - offset, block));
    assert(block.codec == CaptureBlocks::kCodecRaw && block.storedSize == block.rawSize);
    offset += CaptureBlocks::kBlockHeaderSize;
    assert(CaptureBlocks::crc32(encoded.data() + offset, block.storedSize) == block.rawCrc32);
    decoded.insert(decoded.end(), encoded.begin() + offset, encoded.begin() + offset + block.storedSize);
    offset += block.storedSize;
  }
  assert(offset == encoded.size() && decoded.size() == archive.rawDataBytes);
  return decoded;
}

static void manualSnapshotTests() {
  using R = PsramSnapshot::Result;
  std::vector<uint8_t> memory(4 * (CaptureBlocks::kRawBlockSize + CaptureBlocks::kBlockHeaderSize));
  CaptureBlocks::BlockRing ring(memory.data(), memory.size()); PsramSnapshot sync(ring);
  PsramSnapshot::Snapshot snapshot{}; std::vector<uint8_t> stage = {1, 2, 3};
  uint64_t stageOffset = 0; unsigned seals = 0;
  auto flush = [&]() {
    ++seals;
    if (stage.empty()) return true;
    const auto result = sync.appendBlock(stageOffset, stage.size(), CaptureBlocks::kCodecRaw,
        CaptureBlocks::crc32(stage.data(), stage.size()), stage.data(), stage.size());
    if (result != R::Ok) return false;
    stage.clear(); return true;
  };
  // Only stage, including a cursor equal to the pre-flush ring end.
  assert(sync.beginManual(snapshot, 0, flush) == R::Ok);
  assert(snapshot.startOffset == 0 && snapshot.endOffset == 3 && seals == 1);
  assert(decodeRawSnapshot(sync, snapshot) == std::vector<uint8_t>({1, 2, 3}));
  assert(sync.beginManual(snapshot, 3, flush) == R::Ok && snapshot.blockCount == 0 && snapshot.endOffset == 3);
  assert(decodeRawSnapshot(sync, snapshot).empty() && seals == 2);

  assert(sync.clear() == R::Ok);
  std::vector<uint8_t> full(CaptureBlocks::kRawBlockSize, 0x41);
  assert(sync.appendBlock(0, full.size(), CaptureBlocks::kCodecRaw,
      CaptureBlocks::crc32(full.data(), full.size()), full.data(), full.size()) == R::Ok);
  stage = {0xe4, 0xb8, 0xad}; stageOffset = full.size();
  // While scanning, a worker cannot replace the sealed block and new input is
  // accepted after the fixed snapshot end, not included in this request.
  struct DuringScan { CaptureBlocks::BlockRing* ring; PsramSnapshot* sync; uint64_t offset; bool ran; };
  DuringScan concurrent{&ring, &sync, full.size() + stage.size(), false};
  auto yield = [](void* opaque) {
    auto* state = static_cast<DuringScan*>(opaque);
    if (state->ran) return;
    state->ran = true; const uint8_t encoded[] = {7};
    assert(!state->ring->compressLatest(state->offset - 3, encoded, 1, true, state->ring->generation(), UINT64_MAX));
    const uint8_t next[] = {9, 8};
    assert(state->sync->appendBlock(state->offset, 2, CaptureBlocks::kCodecRaw,
        CaptureBlocks::crc32(next, 2), next, 2) == R::Ok);
  };
  assert(sync.beginManual(snapshot, 0, flush, yield, &concurrent) == R::Ok && concurrent.ran);
  assert(snapshot.endOffset == full.size() + 3 && snapshot.blockCount == 2);
  full.insert(full.end(), {0xe4, 0xb8, 0xad}); assert(decodeRawSnapshot(sync, snapshot) == full);
  assert(sync.beginFrom(snapshot, full.size()) == R::Ok);
  assert(decodeRawSnapshot(sync, snapshot) == std::vector<uint8_t>({9, 8}));
  assert(sync.beginFrom(snapshot, full.size() - 1) == R::Gap);

  assert(sync.beginManual(snapshot, 0, [] { return false; }) == R::StoreError);
  assert(sync.beginFrom(snapshot, 0) == R::Ok);
  assert(sync.clear() == R::Ok);
  uint8_t out[64]; size_t copied = 0;
  assert(sync.read(snapshot, 0, out, sizeof(out), copied) == R::Invalidated);

  uint8_t smallMemory[128] = {}; CaptureBlocks::BlockRing smallRing(smallMemory, sizeof(smallMemory));
  PsramSnapshot small(smallRing); const uint8_t old[32] = {};
  const uint8_t oversized[129] = {};
  auto failStore = [&]() { return small.appendBlock(0, sizeof(oversized), CaptureBlocks::kCodecRaw,
      CaptureBlocks::crc32(oversized, sizeof(oversized)), oversized, sizeof(oversized)) == R::Ok; };
  assert(small.beginManual(snapshot, 0, failStore) == R::StoreError && smallRing.size() == 0);
  unsigned calls = 0;
  auto flushSmall = [&]() { ++calls; return small.appendBlock(0, sizeof(old), CaptureBlocks::kCodecRaw,
      CaptureBlocks::crc32(old, sizeof(old)), old, sizeof(old)) == R::Ok; };
  auto evict = [](void* ctx) {
    auto* target = static_cast<PsramSnapshot*>(ctx); const uint8_t bytes[80] = {};
    assert(target->appendBlock(32, sizeof(bytes), CaptureBlocks::kCodecRaw,
      CaptureBlocks::crc32(bytes, sizeof(bytes)), bytes, sizeof(bytes)) == R::Ok);
  };
  assert(small.beginManual(snapshot, 0, flushSmall, evict, &small) == R::Invalidated && calls == 1);
  assert(small.clear() == R::Ok); calls = 0;
  auto clear = [](void* ctx) { assert(static_cast<PsramSnapshot*>(ctx)->clear() == R::Ok); };
  assert(small.beginManual(snapshot, 0, flushSmall, clear, &small) == R::Invalidated && calls == 1);
}

int main() {
  using R = PsramSnapshot::Result;
  manualSnapshotTests();
  // A partial UART stage is separate from the ring and is untouched by a snapshot.
  std::vector<uint8_t> ringMemory(2 * (CaptureBlocks::kRawBlockSize + CaptureBlocks::kBlockHeaderSize));
  std::vector<uint8_t> stage(CaptureBlocks::kRawBlockSize, 0x5a);
  CaptureBlocks::BlockRing stageRing(ringMemory.data(), ringMemory.size());
  PsramSnapshot stageSync(stageRing);
  PsramSnapshot::Snapshot stageSnapshot{};
  assert(stageSync.begin(stageSnapshot) == R::Ok && stageSnapshot.blockCount == 0);
  assert(stageRing.size() == 0 && stage[0] == 0x5a && stage[36] == 0x5a);
  assert(stageSync.appendBlock(0, stage.size(), CaptureBlocks::kCodecRaw,
      CaptureBlocks::crc32(stage.data(), stage.size()), stage.data(), stage.size()) == R::Ok);
  assert(stageSync.begin(stageSnapshot) == R::Ok && stageSnapshot.endOffset == stage.size());
  assert(stageSnapshot.blockCount == 1 && stageSnapshot.rawDataBytes == stage.size());
  uint8_t payload[128] = {};
  CaptureBlocks::BlockRing ring(payload, sizeof(payload));
  PsramSnapshot sync(ring);
  PsramSnapshot::Snapshot snapshot{};
  PsramSnapshot::Info info{};
  uint8_t encoded[128] = {};
  size_t copied = 0;

  assert(sync.info(info) == R::Ok && info.writeOffset == 0 && info.oldestOffset == 0);
  assert(sync.begin(snapshot) == R::Ok && snapshot.length == CaptureBlocks::kArchiveHeaderSize);
  assert(sync.read(snapshot, 0, encoded, sizeof(encoded), copied) == R::Ok);
  CaptureBlocks::ArchiveHeader archive{};
  assert(CaptureBlocks::decodeArchiveHeader(encoded, copied, archive));
  assert(archive.rawStart == 0 && archive.rawEnd == 0 && archive.blockCount == 0);

  const uint8_t first[] = "abcdef";
  assert(sync.appendBlock(0, 6, CaptureBlocks::kCodecRaw, CaptureBlocks::crc32(first, 6), first, 6) == R::Ok);
  assert(sync.begin(snapshot) == R::Ok && snapshot.startOffset == 0 && snapshot.endOffset == 6);
  const uint8_t second[] = "ghij";
  assert(sync.appendBlock(6, 4, CaptureBlocks::kCodecRaw, CaptureBlocks::crc32(second, 4), second, 4) == R::Ok);
  assert(sync.read(snapshot, 0, encoded, sizeof(encoded), copied) == R::Ok);
  assert(CaptureBlocks::decodeArchiveHeader(encoded, copied, archive));
  assert(archive.rawStart == 0 && archive.rawEnd == 6 && archive.rawDataBytes == 6);
  assert(sync.read(snapshot, snapshot.length, encoded, sizeof(encoded), copied) == R::End);

  assert(sync.beginFrom(snapshot, 6) == R::Ok && snapshot.startOffset == 6 && snapshot.endOffset == 10);
  assert(sync.read(snapshot, 0, encoded, sizeof(encoded), copied) == R::Ok);
  assert(CaptureBlocks::decodeArchiveHeader(encoded, copied, archive));
  assert(archive.rawStart == 6 && archive.rawEnd == 10 && archive.blockCount == 1);
  assert(sync.beginFrom(snapshot, 7) == R::Gap); // Resuming inside a block is rejected.

  assert(sync.appendGap(10, 3) == R::Ok);
  assert(sync.info(info) == R::Ok && info.gapCount == 1 && info.writeOffset == 13);
  assert(sync.beginFrom(snapshot, 10) == R::Ok && snapshot.flags == CaptureBlocks::kArchiveHasGaps);

  // Any record eviction invalidates a previously opened snapshot.
  assert(sync.clear() == R::Ok);
  uint8_t a[16]; memset(a, 'a', sizeof(a));
  uint8_t b[80]; memset(b, 'b', sizeof(b));
  assert(sync.appendBlock(0, sizeof(a), CaptureBlocks::kCodecRaw, CaptureBlocks::crc32(a, sizeof(a)), a, sizeof(a)) == R::Ok);
  assert(sync.begin(snapshot) == R::Ok);
  assert(sync.appendBlock(sizeof(a), sizeof(b), CaptureBlocks::kCodecRaw, CaptureBlocks::crc32(b, sizeof(b)), b, sizeof(b)) == R::Ok);
  assert(sync.read(snapshot, 0, encoded, sizeof(encoded), copied) == R::Invalidated);

  // Clear invalidates an active download even when new bytes reuse offset zero.
  assert(sync.begin(snapshot) == R::Ok);
  const uint64_t oldGeneration = snapshot.generation;
  assert(sync.clear() == R::Ok);
  const uint8_t fresh[] = "new";
  assert(sync.appendBlock(0, 3, CaptureBlocks::kCodecRaw, CaptureBlocks::crc32(fresh, 3), fresh, 3) == R::Ok);
  assert(sync.read(snapshot, 0, encoded, sizeof(encoded), copied) == R::Invalidated);
  assert(sync.begin(snapshot) == R::Ok && snapshot.generation != oldGeneration && snapshot.endOffset == 3);

  // External lock contract: concurrent append/read never returns torn archives.
  uint8_t concurrentPayload[128] = {};
  CaptureBlocks::BlockRing concurrentRing(concurrentPayload, sizeof(concurrentPayload));
  PsramSnapshot concurrent(concurrentRing);
  std::mutex lock;
  std::thread writer([&] {
    for (unsigned i = 0; i < 2000; ++i) {
      const uint8_t value = static_cast<uint8_t>(i);
      std::lock_guard<std::mutex> guard(lock);
      assert(concurrent.appendBlock(i, 1, CaptureBlocks::kCodecRaw,
        CaptureBlocks::crc32(&value, 1), &value, 1) == R::Ok);
    }
  });
  for (unsigned i = 0; i < 2000; ++i) {
    PsramSnapshot::Snapshot current{};
    { std::lock_guard<std::mutex> guard(lock); assert(concurrent.begin(current) == R::Ok); }
    { std::lock_guard<std::mutex> guard(lock);
      R result = concurrent.read(current, 0, encoded, sizeof(encoded), copied);
      assert(result == R::Ok || result == R::End || result == R::Invalidated);
      if (result == R::Ok && copied >= CaptureBlocks::kArchiveHeaderSize) {
        assert(CaptureBlocks::decodeArchiveHeader(encoded, copied, archive));
      }
    }
  }
  writer.join();
}
