#define ZSTD_STATIC_LINKING_ONLY
#include "../src/capture_core.h"
#include "../src/compression_dispatch.h"
#include "../src/psram_snapshot.h"
#include <zstd.h>

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

namespace {
size_t currentBytes = 0, peakBytes = 0;

void* allocate(void*, size_t size) {
  void* result = malloc(size);
  if (result) {
    currentBytes += size;
    if (currentBytes > peakBytes) peakBytes = currentBytes;
  }
  return result;
}

void release(void*, void* address) {
  free(address);
}
}  // namespace

int main(int argc, char** argv) {
  assert(argc == 2);
  static_assert(CaptureBlocks::kRawBlockSize == 8192, "full capture block must be 8 KiB");
  assert(ZSTD_versionNumber() == 10505);  // PlatformIO skhaz/ZSTD 1.0.4 ships upstream 1.5.5.

  uint8_t raw[CaptureBlocks::kRawBlockSize];
  static const uint8_t pattern[] = "GEEK UART block fixture.\r\n<img src=x onerror=window.__cacheXss=1>\r\n";
  for (size_t i = 0; i < sizeof(raw); ++i) raw[i] = pattern[i % (sizeof(pattern) - 1)];
  uint8_t tail[137];
  uint32_t random = 0x71d49a33;
  for (uint8_t& byte : tail) {
    random ^= random << 13; random ^= random >> 17; random ^= random << 5;
    byte = static_cast<uint8_t>(random >> 24);
  }

  ZSTD_customMem memory{allocate, release, nullptr};
  ZSTD_CCtx* context = ZSTD_createCCtx_advanced(memory);
  assert(context);
  assert(!ZSTD_isError(ZSTD_CCtx_setParameter(context, ZSTD_c_compressionLevel, 1)));
  assert(!ZSTD_isError(ZSTD_CCtx_setParameter(context, ZSTD_c_windowLog, 13)));
  assert(!ZSTD_isError(ZSTD_CCtx_setParameter(context, ZSTD_c_checksumFlag, 1)));
  assert(!ZSTD_isError(ZSTD_CCtx_setPledgedSrcSize(context, sizeof(raw))));
  const size_t bound = ZSTD_compressBound(sizeof(raw));
  uint8_t* compressed = static_cast<uint8_t*>(malloc(bound));
  uint8_t* firstCompressed = static_cast<uint8_t*>(malloc(bound));
  assert(compressed && firstCompressed);
  const size_t compressedSize = ZSTD_compress2(context, compressed, bound, raw, sizeof(raw));
  assert(!ZSTD_isError(compressedSize) && compressedSize < sizeof(raw));
  memcpy(firstCompressed, compressed, compressedSize);

  // Model 26 identical full blocks with more UART bytes pending at every
  // dispatch. Each idle-worker decision uses the same helper as firmware.
  {
    uint8_t ringMemory[4 * CaptureBlocks::kRawBlockSize] = {};
    CaptureBlocks::BlockRing capture(ringMemory, sizeof(ringMemory));
    const uint32_t checksum = CaptureBlocks::crc32(raw, sizeof(raw));
    uint32_t compressedCount = 0, backlog = 0, sizeFallback = 0, error = 0;
    size_t uartPending = 27 * sizeof(raw);
    for (unsigned i = 0; i < 26; ++i) {
      uartPending -= sizeof(raw);
      assert(uartPending > 0);
      const uint64_t offset = uint64_t(i) * sizeof(raw);
      assert(capture.append(offset, sizeof(raw), CaptureBlocks::kCodecRaw, checksum, raw, sizeof(raw)) == CaptureBlocks::BlockRing::Result::Ok);
      assert(compressionDispatch(true, true, false, false) == CompressionDecision::Attempt);
      const bool committed = capture.compressLatest(offset, firstCompressed, compressedSize, false, 0);
      recordCompressionDecision(compressionResult(false, compressedSize < sizeof(raw), committed),
                                compressedCount, backlog, sizeFallback, error);
    }
    assert(compressedCount == 26 && backlog == 0 && sizeFallback == 0 && error == 0);
    CaptureBlocks::BlockRing::Snapshot snapshot{};
    assert(capture.begin(snapshot, 0) == CaptureBlocks::BlockRing::Result::Ok);
    uint8_t archive[4 * CaptureBlocks::kRawBlockSize + CaptureBlocks::kArchiveHeaderSize] = {};
    size_t pos = 0;
    while (pos < snapshot.encodedSize) {
      size_t n = 0;
      assert(capture.read(snapshot, pos, archive + pos, snapshot.encodedSize - pos, n) == CaptureBlocks::BlockRing::Result::Ok && n);
      pos += n;
    }
    CaptureBlocks::ArchiveHeader header{};
    assert(CaptureBlocks::decodeArchiveHeader(archive, pos, header));
    assert(header.blockCount == 26 && header.rawDataBytes == 26 * sizeof(raw));
    size_t at = CaptureBlocks::kArchiveHeaderSize;
    for (unsigned i = 0; i < 26; ++i) {
      CaptureBlocks::BlockHeader block{};
      assert(CaptureBlocks::decodeBlockHeader(archive + at, pos - at, block));
      at += CaptureBlocks::kBlockHeaderSize;
      uint8_t decoded[CaptureBlocks::kRawBlockSize];
      assert(block.codec == CaptureBlocks::kCodecZstd && block.rawOffset == uint64_t(i) * sizeof(raw));
      assert(ZSTD_decompress(decoded, sizeof(decoded), archive + at, block.storedSize) == sizeof(decoded));
      assert(!memcmp(decoded, raw, sizeof(raw)) && CaptureBlocks::crc32(decoded, sizeof(decoded)) == block.rawCrc32);
      at += block.storedSize;
    }
    assert(at == pos);
  }

  // RX remains continuously nonempty in this simulation. The production
  // dispatch decision has no driver-availability gate; only the worker and
  // actual snapshot state decide whether it can take the block.
  {
    uint8_t ringMemory[3 * (CaptureBlocks::kRawBlockSize + CaptureBlocks::kBlockHeaderSize)] = {};
    CaptureBlocks::BlockRing capture(ringMemory, sizeof(ringMemory));
    const uint32_t checksum = CaptureBlocks::crc32(raw, sizeof(raw));
    assert(capture.append(0, sizeof(raw), CaptureBlocks::kCodecRaw, checksum, raw, sizeof(raw)) == CaptureBlocks::BlockRing::Result::Ok);
    assert(compressionDispatch(true, true, false, false) == CompressionDecision::Attempt);
    assert(compressionDispatch(true, true, true, false) == CompressionDecision::Backlog);
    assert(capture.append(sizeof(raw), sizeof(raw), CaptureBlocks::kCodecRaw, checksum, raw, sizeof(raw)) == CaptureBlocks::BlockRing::Result::Ok);
    assert(!capture.compressLatest(0, firstCompressed, compressedSize, false, 0));
    assert(!capture.compressLatest(sizeof(raw), firstCompressed, compressedSize, true, 0));
    assert(capture.compressLatest(sizeof(raw), firstCompressed, compressedSize, false, 0));
    CaptureBlocks::BlockRing::Snapshot snap{};
    assert(capture.begin(snap, 0) == CaptureBlocks::BlockRing::Result::Ok);
    uint8_t encoded[2 * CaptureBlocks::kRawBlockSize + 256] = {};
    size_t pos = 0;
    while (pos < snap.encodedSize) {
      size_t n = 0;
      assert(capture.read(snap, pos, encoded + pos, snap.encodedSize - pos, n) == CaptureBlocks::BlockRing::Result::Ok && n);
      pos += n;
    }
    CaptureBlocks::ArchiveHeader archive{};
    assert(CaptureBlocks::decodeArchiveHeader(encoded, pos, archive));
    assert(archive.blockCount == 2 && archive.rawDataBytes == 2 * sizeof(raw));
    size_t at = CaptureBlocks::kArchiveHeaderSize;
    CaptureBlocks::BlockHeader first{}, second{};
    assert(CaptureBlocks::decodeBlockHeader(encoded + at, pos - at, first));
    at += CaptureBlocks::kBlockHeaderSize;
    assert(first.codec == CaptureBlocks::kCodecRaw && first.rawOffset == 0 && !memcmp(encoded + at, raw, sizeof(raw)));
    at += first.storedSize;
    assert(CaptureBlocks::decodeBlockHeader(encoded + at, pos - at, second));
    at += CaptureBlocks::kBlockHeaderSize;
    uint8_t decoded[CaptureBlocks::kRawBlockSize];
    assert(second.codec == CaptureBlocks::kCodecZstd && second.rawOffset == sizeof(raw));
    assert(ZSTD_decompress(decoded, sizeof(decoded), encoded + at, second.storedSize) == sizeof(decoded));
    assert(!memcmp(decoded, raw, sizeof(raw)) && at + second.storedSize == pos);
  }
  assert(!ZSTD_isError(ZSTD_CCtx_reset(context, ZSTD_reset_session_only)));
  assert(!ZSTD_isError(ZSTD_CCtx_setPledgedSrcSize(context, sizeof(tail))));
  const size_t compressedTail = ZSTD_compress2(context, compressed, bound, tail, sizeof(tail));
  assert(!ZSTD_isError(compressedTail));
  const bool compressTail = compressedTail < sizeof(tail);

  // The actual manual-snapshot entry point preserves an existing Zstd block
  // and seals the pending RAW stage before freezing the stream.
  {
    uint8_t storage[2 * CaptureBlocks::kRawBlockSize] = {};
    CaptureBlocks::BlockRing manualRing(storage, sizeof(storage)); PsramSnapshot manual(manualRing);
    assert(manual.appendBlock(0, sizeof(raw), CaptureBlocks::kCodecZstd,
        CaptureBlocks::crc32(raw, sizeof(raw)), firstCompressed, compressedSize) == PsramSnapshot::Result::Ok);
    unsigned seals = 0;
    PsramSnapshot::Snapshot snap{};
    auto seal = [&]() { ++seals; return manual.appendBlock(sizeof(raw), sizeof(tail), CaptureBlocks::kCodecRaw,
        CaptureBlocks::crc32(tail, sizeof(tail)), tail, sizeof(tail)) == PsramSnapshot::Result::Ok; };
    assert(manual.beginManual(snap, 0, seal) == PsramSnapshot::Result::Ok && seals == 1);
    uint8_t encoded[2 * CaptureBlocks::kRawBlockSize] = {}; size_t pos = 0;
    while (pos < snap.length) {
      size_t copied = 0;
      assert(manual.read(snap, pos, encoded + pos, snap.length - pos, copied) == PsramSnapshot::Result::Ok && copied);
      pos += copied;
    }
    CaptureBlocks::BlockHeader block{}; size_t at = CaptureBlocks::kArchiveHeaderSize;
    assert(CaptureBlocks::decodeBlockHeader(encoded + at, pos - at, block)); at += CaptureBlocks::kBlockHeaderSize;
    uint8_t decoded[CaptureBlocks::kRawBlockSize];
    assert(block.codec == CaptureBlocks::kCodecZstd && ZSTD_decompress(decoded, sizeof(decoded), encoded + at, block.storedSize) == sizeof(raw));
    assert(!memcmp(decoded, raw, sizeof(raw))); at += block.storedSize;
    assert(CaptureBlocks::decodeBlockHeader(encoded + at, pos - at, block)); at += CaptureBlocks::kBlockHeaderSize;
    assert(block.codec == CaptureBlocks::kCodecRaw && block.rawOffset == sizeof(raw));
    assert(block.rawSize == sizeof(tail) && !memcmp(encoded + at, tail, sizeof(tail)));
    assert(at + block.storedSize == pos);
  }

  // A manual snapshot seals its tail with inline compression when the shared
  // worker context is idle, so the frozen stream already carries the Zstd
  // block instead of a RAW one. With the worker busy the tail stays RAW.
  {
    uint8_t textTail[137];
    static const uint8_t tailText[] = "GEEK UART tail \r\n";
    for (size_t i = 0; i < sizeof(textTail); ++i) textTail[i] = tailText[i % (sizeof(tailText) - 1)];
    assert(!ZSTD_isError(ZSTD_CCtx_reset(context, ZSTD_reset_session_only)));
    assert(!ZSTD_isError(ZSTD_CCtx_setPledgedSrcSize(context, sizeof(textTail))));
    const size_t textCompressed = ZSTD_compress2(context, compressed, bound, textTail, sizeof(textTail));
    assert(!ZSTD_isError(textCompressed) && textCompressed < sizeof(textTail));

    uint8_t storage[3 * CaptureBlocks::kRawBlockSize] = {};
    CaptureBlocks::BlockRing sealRing(storage, sizeof(storage)); PsramSnapshot sealSync(sealRing);
    PsramSnapshot::Snapshot sealed{};
    const uint32_t textCrc = CaptureBlocks::crc32(textTail, sizeof(textTail));
    auto sealCompressed = [&]() {
      assert(compressionDispatch(true, true, false, false) == CompressionDecision::Attempt);
      return sealSync.appendBlock(sizeof(raw), sizeof(textTail), CaptureBlocks::kCodecZstd,
          textCrc, compressed, textCompressed) == PsramSnapshot::Result::Ok;
    };
    assert(sealSync.appendBlock(0, sizeof(raw), CaptureBlocks::kCodecZstd,
        CaptureBlocks::crc32(raw, sizeof(raw)), firstCompressed, compressedSize) == PsramSnapshot::Result::Ok);
    assert(sealSync.beginManual(sealed, 0, sealCompressed) == PsramSnapshot::Result::Ok);
    uint8_t encodedSeal[2 * CaptureBlocks::kRawBlockSize] = {}; size_t sealPos = 0;
    while (sealPos < sealed.length) {
      size_t copied = 0;
      assert(sealSync.read(sealed, sealPos, encodedSeal + sealPos, sealed.length - sealPos, copied) == PsramSnapshot::Result::Ok && copied);
      sealPos += copied;
    }
    CaptureBlocks::BlockHeader firstSeal{}; size_t sealAt = CaptureBlocks::kArchiveHeaderSize;
    assert(CaptureBlocks::decodeBlockHeader(encodedSeal + sealAt, sealPos - sealAt, firstSeal));
    assert(firstSeal.codec == CaptureBlocks::kCodecZstd && firstSeal.rawOffset == 0);
    sealAt += CaptureBlocks::kBlockHeaderSize + firstSeal.storedSize;
    CaptureBlocks::BlockHeader tailBlock{};
    assert(CaptureBlocks::decodeBlockHeader(encodedSeal + sealAt, sealPos - sealAt, tailBlock));
    sealAt += CaptureBlocks::kBlockHeaderSize;
    assert(tailBlock.codec == CaptureBlocks::kCodecZstd && tailBlock.rawOffset == sizeof(raw) &&
           tailBlock.rawSize == sizeof(textTail) && tailBlock.storedSize == textCompressed);
    uint8_t tailDecoded[sizeof(textTail)];
    assert(ZSTD_decompress(tailDecoded, sizeof(tailDecoded), encodedSeal + sealAt,
                           tailBlock.storedSize) == sizeof(textTail));
    assert(!memcmp(tailDecoded, textTail, sizeof(textTail)));
    assert(sealAt + tailBlock.storedSize == sealPos);

    CaptureBlocks::BlockRing busyRing(storage, sizeof(storage)); PsramSnapshot busySync(busyRing);
    assert(compressionDispatch(true, true, true, false) == CompressionDecision::Backlog);
    auto sealRaw = [&]() {
      return busySync.appendBlock(0, sizeof(textTail), CaptureBlocks::kCodecRaw, textCrc,
          textTail, sizeof(textTail)) == PsramSnapshot::Result::Ok;
    };
    assert(busySync.beginManual(sealed, 0, sealRaw) == PsramSnapshot::Result::Ok);
    assert(sealed.blockCount == 1);
  }

  uint8_t payload[2 * CaptureBlocks::kRawBlockSize] = {};
  CaptureBlocks::BlockRing ring(payload, sizeof(payload));
  const uint32_t rawCrc = CaptureBlocks::crc32(raw, sizeof(raw));
  assert(ring.append(0, sizeof(raw), CaptureBlocks::kCodecRaw, rawCrc,
      raw, sizeof(raw)) == CaptureBlocks::BlockRing::Result::Ok);
  assert(ring.compressLatest(0, firstCompressed, compressedSize, false, 0));
  assert(ring.append(sizeof(raw), sizeof(tail), compressTail ? CaptureBlocks::kCodecZstd : CaptureBlocks::kCodecRaw,
      CaptureBlocks::crc32(tail, sizeof(tail)), compressTail ? compressed : tail,
      compressTail ? compressedTail : sizeof(tail)) == CaptureBlocks::BlockRing::Result::Ok);
  CaptureBlocks::BlockRing::Snapshot snapshot{};
  assert(ring.begin(snapshot, 0) == CaptureBlocks::BlockRing::Result::Ok);
  uint8_t archive[CaptureBlocks::kArchiveHeaderSize + 2 * CaptureBlocks::kBlockHeaderSize + 2 * CaptureBlocks::kRawBlockSize] = {};
  size_t offset = 0;
  while (offset < snapshot.encodedSize) {
    size_t copied = 0;
    assert(ring.read(snapshot, offset, archive + offset, snapshot.encodedSize - offset, copied) ==
        CaptureBlocks::BlockRing::Result::Ok);
    assert(copied);
    offset += copied;
  }
  CaptureBlocks::ArchiveHeader header{};
  assert(CaptureBlocks::decodeArchiveHeader(archive, snapshot.encodedSize, header));
  assert(header.blockCount == 2 && header.rawDataBytes == sizeof(raw) + sizeof(tail));

  FILE* output = fopen(argv[1], "wb");
  assert(output);
  assert(fwrite(archive, 1, snapshot.encodedSize, output) == snapshot.encodedSize);
  assert(fclose(output) == 0);
  printf("Zstd %s block fixture: raw=%u+%u encoded=%u compress_bound=%u context_peak=%u tail_codec=%s\n",
      ZSTD_versionString(), static_cast<unsigned>(sizeof(raw)), static_cast<unsigned>(sizeof(tail)),
      static_cast<unsigned>(snapshot.encodedSize),
      static_cast<unsigned>(bound), static_cast<unsigned>(peakBytes), compressTail ? "zstd" : "raw");

  ZSTD_freeCCtx(context);
  free(compressed); free(firstCompressed);
  return 0;
}
