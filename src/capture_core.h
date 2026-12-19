#pragma once

#include <stddef.h>
#include <stdint.h>

namespace CaptureBlocks {
constexpr size_t kRawBlockSize = 8192;
constexpr size_t kArchiveHeaderSize = 52;
constexpr size_t kBlockHeaderSize = 32;
constexpr uint8_t kCodecRaw = 0;
constexpr uint8_t kCodecZstd = 1;
constexpr uint8_t kCodecGap = 2;
constexpr uint32_t kArchiveHasGaps = 1;

struct ArchiveHeader {
  uint64_t rawStart = 0;
  uint64_t rawEnd = 0;
  uint64_t rawDataBytes = 0;
  uint32_t rawCrc32 = 0;
  uint32_t blockCount = 0;
  uint32_t bodySize = 0;
  uint32_t flags = 0;
};

struct BlockHeader {
  uint8_t codec = kCodecRaw;
  uint64_t rawOffset = 0;
  uint32_t rawSize = 0;
  uint32_t storedSize = 0;
  uint32_t rawCrc32 = 0;
};

uint32_t crc32(const uint8_t* bytes, size_t length);
uint32_t crc32Combine(uint32_t first, uint32_t second, uint64_t secondLength);
void encodeArchiveHeader(const ArchiveHeader& header, uint8_t out[kArchiveHeaderSize]);
bool decodeArchiveHeader(const uint8_t* bytes, size_t length, ArchiveHeader& header);
void encodeBlockHeader(const BlockHeader& header, uint8_t out[kBlockHeaderSize]);
bool decodeBlockHeader(const uint8_t* bytes, size_t length, BlockHeader& header);

// Serialized block headers and their payloads share the same circular buffer.
// The caller serializes all access; no separate per-block allocation is needed.
class BlockRing {
 public:
  enum class Result { Ok, End, InvalidArgument, Invalidated, CounterExhausted, Gap };

  struct Snapshot {
    uint64_t generation = 0;
    uint64_t mutationEpoch = 0;
    size_t bodyOffset = 0;
    uint64_t rawStart = 0;
    uint64_t rawEnd = 0;
    uint64_t rawDataBytes = 0;
    uint32_t rawCrc32 = 0;
    uint32_t blockCount = 0;
    uint32_t bodySize = 0;
    uint32_t encodedSize = 0;
    uint32_t flags = 0;
    const BlockRing* owner = nullptr;
  };

  struct Info {
    uint64_t generation = 0;
    uint64_t oldestOffset = 0;
    uint64_t writeOffset = 0;
    uint64_t droppedRawBytes = 0;
    uint64_t rawDataBytes = 0;
    uint64_t storedPayloadBytes = 0;
    uint64_t rawStoredBytes = 0, compressedStoredBytes = 0;
    uint32_t blockCount = 0;
    uint32_t gapCount = 0;
    size_t payloadCapacity = 0;
    bool overwritten = false;
  };

  BlockRing(uint8_t* payload, size_t payloadCapacity);
  BlockRing(const BlockRing&) = delete;
  BlockRing& operator=(const BlockRing&) = delete;

  // Append a complete, byte-exact block. rawOffset must follow the previous
  // stored record; callers insert an explicit gap record for known loss.
  Result append(uint64_t rawOffset, uint32_t rawSize, uint8_t codec,
                uint32_t rawCrc32, const uint8_t* payload, size_t storedSize);
  Result appendGap(uint64_t rawOffset, uint32_t missingBytes);
  // With an active snapshot, replace only a block starting at or after its end.
  bool compressLatest(uint64_t rawOffset, const uint8_t* encoded, size_t encodedSize,
                      bool snapshotActive, uint64_t generation, uint64_t snapshotEnd = UINT64_MAX);
  Result clear();
  Result info(Info& out) const;
  // If supplied, yieldLock releases and reacquires the caller's lock.
  Result begin(Snapshot& out, uint64_t rawCursor, void (*yieldLock)(void*) = nullptr,
               void* yieldContext = nullptr) const;
  Result read(const Snapshot& snapshot, size_t encodedOffset,
              uint8_t* out, size_t requested, size_t& copied) const;

  size_t size() const { return payloadUsed_; }  // Headers plus stored payloads.
  size_t capacity() const { return payloadCapacity_; }
  bool overwritten() const { return evictedRawBytes_ != 0; }
  uint64_t overwrittenBytes() const { return evictedRawBytes_; }
  size_t blockCount() const { return blockCount_; }
  uint64_t generation() const { return generation_; }

 private:
  void evictOldest();
  void copyPayload(size_t offset, uint8_t* out, size_t length) const;
  void writePayload(size_t offset, const uint8_t* data, size_t length);
  BlockHeader readHeader(size_t offset) const;
  Result appendRecord(const BlockHeader& header, const uint8_t* data);
  bool snapshotValid(const Snapshot& snapshot) const;

  uint8_t* payload_;
  size_t payloadCapacity_;
  size_t payloadHead_ = 0, payloadUsed_ = 0;
  size_t lastRecordOffset_ = 0;
  size_t blockCount_ = 0, gapCount_ = 0, storedPayloadBytes_ = 0;
  size_t rawStoredBytes_ = 0, compressedStoredBytes_ = 0;
  uint64_t generation_ = 0, evictionEpoch_ = 0, mutationEpoch_ = 0;
  uint64_t writeOffset_ = 0, evictedRawBytes_ = 0, rawDataBytes_ = 0;
  bool counterExhausted_ = false;
};

}  // namespace CaptureBlocks
