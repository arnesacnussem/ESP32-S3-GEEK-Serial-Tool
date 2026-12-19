#pragma once

#include "capture_core.h"
#include <stddef.h>
#include <stdint.h>

// Non-owning snapshot adapter for the encoded block ring. The caller serializes
// append/clear/begin/read with its capture lock and never holds it during BLE I/O.
class PsramSnapshot {
 public:
  static constexpr size_t kMaxReadBytes = 512;
  enum class Result { Ok, End, Invalidated, InvalidArgument, CounterExhausted, Gap, StoreError };

  struct Snapshot {
    uint64_t dropped = 0, generation = 0;
    uint64_t startOffset = 0, endOffset = 0;
    size_t length = 0; // Serialized GZC stream length, including its archive header.
    uint64_t rawDataBytes = 0;
    uint32_t rawCrc32 = 0, blockCount = 0, flags = 0;
    CaptureBlocks::BlockRing::Snapshot ringSnapshot{};
    const PsramSnapshot* owner = nullptr;
  };

  struct Info {
    uint64_t dropped = 0, generation = 0;
    uint64_t oldestOffset = 0, writeOffset = 0;
    size_t length = 0, capacity = 0;
    uint64_t rawDataBytes = 0, storedPayloadBytes = 0;
    uint32_t blockCount = 0, gapCount = 0;
  };

  explicit PsramSnapshot(CaptureBlocks::BlockRing& ring) : ring_(ring) {}
  PsramSnapshot(const PsramSnapshot&) = delete;
  PsramSnapshot& operator=(const PsramSnapshot&) = delete;

  Result appendBlock(uint64_t rawOffset, uint32_t rawLength, uint8_t codec,
                     uint32_t rawCrc32, const uint8_t* encoded, size_t encodedLength);
  Result appendGap(uint64_t rawOffset, uint32_t missingBytes);
  Result clear();
  Result info(Info& info) const;
  Result begin(Snapshot& snapshot) const;
  Result beginFrom(Snapshot& snapshot, uint64_t rawCursor,
                   void (*yieldLock)(void*) = nullptr, void* yieldContext = nullptr) const;
  // Caller holds the capture lock. Commit once, then fix the snapshot boundary
  // before beginFrom cooperatively yields while scanning the ring.
  template <typename Flush>
  Result beginManual(Snapshot& snapshot, uint64_t rawCursor, Flush flush,
                     void (*yieldLock)(void*) = nullptr, void* yieldContext = nullptr) const {
    if (!flush()) return Result::StoreError;
    return beginFrom(snapshot, rawCursor, yieldLock, yieldContext);
  }
  Result read(const Snapshot& snapshot, size_t encodedOffset, uint8_t* out,
              size_t requested, size_t& copied) const;

 private:
  static Result translate(CaptureBlocks::BlockRing::Result result);
  CaptureBlocks::BlockRing& ring_;
};
