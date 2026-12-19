#include "capture_core.h"

#include <limits.h>
#include <string.h>
#ifdef ARDUINO
#include <rom/crc.h>
#endif

namespace CaptureBlocks {
namespace {
uint32_t read32(const uint8_t* p) {
  return uint32_t(p[0]) | (uint32_t(p[1]) << 8) | (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24);
}
uint64_t read64(const uint8_t* p) {
  uint64_t value = 0;
  for (unsigned i = 0; i < 8; ++i) value |= uint64_t(p[i]) << (8 * i);
  return value;
}
void put16(uint8_t* p, uint16_t value) { p[0] = value; p[1] = value >> 8; }
void put32(uint8_t* p, uint32_t value) {
  for (unsigned i = 0; i < 4; ++i) p[i] = value >> (8 * i);
}
void put64(uint8_t* p, uint64_t value) {
  for (unsigned i = 0; i < 8; ++i) p[i] = value >> (8 * i);
}
uint32_t matrixTimes(const uint32_t* matrix, uint32_t vector) {
  uint32_t sum = 0;
  while (vector) {
    if (vector & 1) sum ^= *matrix;
    vector >>= 1; ++matrix;
  }
  return sum;
}
void matrixSquare(uint32_t* square, const uint32_t* matrix) {
  for (unsigned n = 0; n < 32; ++n) square[n] = matrixTimes(matrix, matrix[n]);
}
}  // namespace

uint32_t crc32(const uint8_t* bytes, size_t length) {
#ifdef ARDUINO
  return crc32_le(0, bytes, length);
#else
  uint32_t crc = 0xffffffffu;
  for (size_t i = 0; i < length; ++i) {
    crc ^= bytes[i];
    for (unsigned bit = 0; bit < 8; ++bit)
      crc = (crc >> 1) ^ ((crc & 1) ? 0xedb88320u : 0);
  }
  return crc ^ 0xffffffffu;
#endif
}

uint32_t crc32Combine(uint32_t first, uint32_t second, uint64_t secondLength) {
  if (!secondLength) return first;
  uint32_t even[32] = {}, odd[32] = {};
  odd[0] = 0xedb88320u;
  uint32_t row = 1;
  for (unsigned n = 1; n < 32; ++n) { odd[n] = row; row <<= 1; }
  matrixSquare(even, odd);
  matrixSquare(odd, even);
  do {
    matrixSquare(even, odd);
    if (secondLength & 1) first = matrixTimes(even, first);
    secondLength >>= 1;
    if (!secondLength) break;
    matrixSquare(odd, even);
    if (secondLength & 1) first = matrixTimes(odd, first);
    secondLength >>= 1;
  } while (secondLength);
  return first ^ second;
}

void encodeArchiveHeader(const ArchiveHeader& header, uint8_t out[kArchiveHeaderSize]) {
  memset(out, 0, kArchiveHeaderSize);
  memcpy(out, "GZC1", 4);
  put16(out + 4, 1); put16(out + 6, kArchiveHeaderSize);
  put64(out + 8, header.rawStart); put64(out + 16, header.rawEnd);
  put64(out + 24, header.rawDataBytes); put32(out + 32, header.rawCrc32);
  put32(out + 36, header.blockCount); put32(out + 40, header.bodySize);
  put32(out + 44, header.flags); put32(out + 48, crc32(out, 48));
}

bool decodeArchiveHeader(const uint8_t* bytes, size_t length, ArchiveHeader& header) {
  if (!bytes || length < kArchiveHeaderSize || memcmp(bytes, "GZC1", 4) ||
      bytes[4] != 1 || bytes[5] != 0 || bytes[6] != kArchiveHeaderSize || bytes[7] != 0 ||
      read32(bytes + 48) != crc32(bytes, 48)) return false;
  header.rawStart = read64(bytes + 8); header.rawEnd = read64(bytes + 16);
  header.rawDataBytes = read64(bytes + 24); header.rawCrc32 = read32(bytes + 32);
  header.blockCount = read32(bytes + 36); header.bodySize = read32(bytes + 40);
  header.flags = read32(bytes + 44);
  return header.rawEnd >= header.rawStart &&
      header.rawEnd - header.rawStart >= header.rawDataBytes &&
      !(header.flags & ~kArchiveHasGaps);
}

void encodeBlockHeader(const BlockHeader& header, uint8_t out[kBlockHeaderSize]) {
  memset(out, 0, kBlockHeaderSize);
  memcpy(out, "BLK1", 4); out[4] = header.codec;
  put64(out + 8, header.rawOffset); put32(out + 16, header.rawSize);
  put32(out + 20, header.storedSize); put32(out + 24, header.rawCrc32);
  put32(out + 28, crc32(out, 28));
}

bool decodeBlockHeader(const uint8_t* bytes, size_t length, BlockHeader& header) {
  if (!bytes || length < kBlockHeaderSize || memcmp(bytes, "BLK1", 4) ||
      bytes[5] || bytes[6] || bytes[7] || read32(bytes + 28) != crc32(bytes, 28)) return false;
  header.codec = bytes[4]; header.rawOffset = read64(bytes + 8);
  header.rawSize = read32(bytes + 16); header.storedSize = read32(bytes + 20);
  header.rawCrc32 = read32(bytes + 24);
  if (header.codec == kCodecGap) return header.rawSize && !header.storedSize && !header.rawCrc32;
  if (header.codec != kCodecRaw && header.codec != kCodecZstd) return false;
  if (!header.rawSize || header.rawSize > kRawBlockSize || !header.storedSize) return false;
  if (header.codec == kCodecRaw && header.storedSize != header.rawSize) return false;
  if (header.codec == kCodecZstd && header.storedSize >= header.rawSize) return false;
  return true;
}

BlockRing::BlockRing(uint8_t* payload, size_t payloadCapacity)
    : payload_(payload), payloadCapacity_(payloadCapacity) {}

void BlockRing::copyPayload(size_t offset, uint8_t* out, size_t length) const {
  size_t first = payloadCapacity_ - offset;
  if (first > length) first = length;
  memcpy(out, payload_ + offset, first);
  if (first < length) memcpy(out + first, payload_, length - first);
}

void BlockRing::writePayload(size_t offset, const uint8_t* data, size_t length) {
  size_t first = payloadCapacity_ - offset;
  if (first > length) first = length;
  memcpy(payload_ + offset, data, first);
  if (first < length) memcpy(payload_, data + first, length - first);
}

BlockHeader BlockRing::readHeader(size_t offset) const {
  uint8_t bytes[kBlockHeaderSize];
  copyPayload(offset, bytes, sizeof(bytes));
  BlockHeader header{};
  // All records in the ring were written by appendRecord under the caller's lock.
  decodeBlockHeader(bytes, sizeof(bytes), header);
  return header;
}

void BlockRing::evictOldest() {
  const BlockHeader old = readHeader(payloadHead_);
  const size_t recordSize = kBlockHeaderSize + old.storedSize;
  payloadHead_ = (payloadHead_ + recordSize) % payloadCapacity_;
  payloadUsed_ -= recordSize;
  storedPayloadBytes_ -= old.storedSize;
  if (old.codec == kCodecZstd) compressedStoredBytes_ -= recordSize;
  else rawStoredBytes_ -= recordSize;
  if (old.codec == kCodecGap) --gapCount_;
  else rawDataBytes_ -= old.rawSize;
  if (old.rawSize > UINT64_MAX - evictedRawBytes_) evictedRawBytes_ = UINT64_MAX;
  else evictedRawBytes_ += old.rawSize;
  --blockCount_;
  if (evictionEpoch_ != UINT64_MAX) ++evictionEpoch_;
  else counterExhausted_ = true;
}

BlockRing::Result BlockRing::appendRecord(const BlockHeader& header, const uint8_t* data) {
  const size_t recordSize = kBlockHeaderSize + static_cast<size_t>(header.storedSize);
  if (!payload_ || payloadCapacity_ < recordSize) return Result::InvalidArgument;
  if (counterExhausted_) return Result::CounterExhausted;
  while (payloadUsed_ > payloadCapacity_ - recordSize) {
    evictOldest();
    if (counterExhausted_) return Result::CounterExhausted;
  }
  const size_t offset = (payloadHead_ + payloadUsed_) % payloadCapacity_;
  lastRecordOffset_ = offset;
  uint8_t bytes[kBlockHeaderSize];
  encodeBlockHeader(header, bytes);
  writePayload(offset, bytes, sizeof(bytes));
  if (header.storedSize)
    writePayload((offset + kBlockHeaderSize) % payloadCapacity_, data, header.storedSize);
  payloadUsed_ += recordSize;
  storedPayloadBytes_ += header.storedSize;
  if (header.codec == kCodecZstd) compressedStoredBytes_ += recordSize;
  else rawStoredBytes_ += recordSize;
  ++blockCount_;
  if (header.codec == kCodecGap) ++gapCount_;
  else rawDataBytes_ += header.rawSize;
  writeOffset_ += header.rawSize;
  return Result::Ok;
}

BlockRing::Result BlockRing::append(uint64_t rawOffset, uint32_t rawSize, uint8_t codec,
                                    uint32_t rawCrc, const uint8_t* bytes, size_t storedSize) {
  if (!rawSize || rawSize > kRawBlockSize || !bytes || rawOffset != writeOffset_ ||
      rawSize > UINT64_MAX - rawOffset || storedSize > UINT32_MAX)
    return Result::InvalidArgument;
  if (codec == kCodecRaw) {
    if (storedSize != rawSize || crc32(bytes, storedSize) != rawCrc) return Result::InvalidArgument;
  } else if (codec == kCodecZstd) {
    if (!storedSize || storedSize >= rawSize) return Result::InvalidArgument;
  } else return Result::InvalidArgument;
  BlockHeader header{};
  header.codec = codec; header.rawOffset = rawOffset; header.rawSize = rawSize;
  header.storedSize = static_cast<uint32_t>(storedSize); header.rawCrc32 = rawCrc;
  return appendRecord(header, bytes);
}

BlockRing::Result BlockRing::appendGap(uint64_t rawOffset, uint32_t missingBytes) {
  if (!missingBytes || rawOffset != writeOffset_ || missingBytes > UINT64_MAX - rawOffset)
    return Result::InvalidArgument;
  BlockHeader header{};
  header.codec = kCodecGap; header.rawOffset = rawOffset; header.rawSize = missingBytes;
  return appendRecord(header, nullptr);
}

bool BlockRing::compressLatest(uint64_t rawOffset, const uint8_t* encoded, size_t encodedSize,
                               bool snapshotActive, uint64_t generation, uint64_t snapshotEnd) {
  if ((snapshotActive && rawOffset < snapshotEnd) || generation != generation_ || !blockCount_ ||
      !encoded || !encodedSize || counterExhausted_ || (!snapshotActive && mutationEpoch_ == UINT64_MAX))
    return false;
  BlockHeader header = readHeader(lastRecordOffset_);
  if (header.rawOffset != rawOffset || header.codec != kCodecRaw || encodedSize >= header.storedSize)
    return false;
  const size_t saved = header.storedSize - encodedSize;
  header.codec = kCodecZstd;
  header.storedSize = static_cast<uint32_t>(encodedSize);
  uint8_t bytes[kBlockHeaderSize];
  encodeBlockHeader(header, bytes);
  writePayload(lastRecordOffset_, bytes, sizeof(bytes));
  writePayload((lastRecordOffset_ + kBlockHeaderSize) % payloadCapacity_, encoded, encodedSize);
  payloadUsed_ -= saved;
  storedPayloadBytes_ -= saved;
  rawStoredBytes_ -= kBlockHeaderSize + header.rawSize;
  compressedStoredBytes_ += kBlockHeaderSize + encodedSize;
  if (!snapshotActive) ++mutationEpoch_; // The active snapshot ends before this record.
  return true;
}

BlockRing::Result BlockRing::clear() {
  payloadHead_ = payloadUsed_ = lastRecordOffset_ = blockCount_ = gapCount_ = storedPayloadBytes_ = 0;
  rawStoredBytes_ = compressedStoredBytes_ = 0;
  writeOffset_ = evictedRawBytes_ = rawDataBytes_ = 0;
  counterExhausted_ = false;
  if (generation_ == UINT64_MAX || evictionEpoch_ == UINT64_MAX) {
    counterExhausted_ = true;
    return Result::CounterExhausted;
  }
  ++generation_; ++evictionEpoch_;
  return Result::Ok;
}

BlockRing::Result BlockRing::info(Info& out) const {
  if (counterExhausted_) return Result::CounterExhausted;
  out = {};
  out.generation = generation_; out.writeOffset = writeOffset_;
  out.droppedRawBytes = evictedRawBytes_; out.rawDataBytes = rawDataBytes_;
  out.storedPayloadBytes = storedPayloadBytes_; out.payloadCapacity = payloadCapacity_;
  out.rawStoredBytes = rawStoredBytes_; out.compressedStoredBytes = compressedStoredBytes_;
  out.blockCount = static_cast<uint32_t>(blockCount_);
  out.gapCount = static_cast<uint32_t>(gapCount_);
  out.overwritten = evictedRawBytes_ != 0;
  out.oldestOffset = blockCount_ ? readHeader(payloadHead_).rawOffset : writeOffset_;
  return Result::Ok;
}

BlockRing::Result BlockRing::begin(Snapshot& out, uint64_t rawCursor,
                                   void (*yieldLock)(void*), void* yieldContext) const {
  if (counterExhausted_) return Result::CounterExhausted;
  out = {};
  const uint64_t generation = generation_, epoch = evictionEpoch_, mutation = mutationEpoch_, endOffset = writeOffset_;
  const size_t count = blockCount_, used = payloadUsed_;
  auto cooperate = [&]() {
    if (yieldLock) yieldLock(yieldContext);
    return generation == generation_ && epoch == evictionEpoch_ && mutation == mutationEpoch_ && !counterExhausted_;
  };
  const uint64_t oldest = count ? readHeader(payloadHead_).rawOffset : endOffset;
  if (rawCursor < oldest || rawCursor > endOffset) return Result::Gap;
  size_t offset = payloadHead_, skipped = 0, index = 0;
  while (index < count) {
    const BlockHeader item = readHeader(offset);
    if (item.rawOffset == rawCursor) break;
    if (rawCursor < item.rawOffset + item.rawSize) return Result::Gap;
    const size_t recordSize = kBlockHeaderSize + item.storedSize;
    offset = (offset + recordSize) % payloadCapacity_;
    skipped += recordSize;
    ++index;
    if (yieldLock && !cooperate()) return Result::Invalidated;
  }
  if (index == count && rawCursor != endOffset) return Result::Gap;
  const size_t bodySize = used - skipped;
  if (bodySize > UINT32_MAX - kArchiveHeaderSize || count - index > UINT32_MAX)
    return Result::CounterExhausted;
  out.generation = generation_; out.mutationEpoch = mutationEpoch_;
  out.bodyOffset = offset; out.rawStart = rawCursor; out.rawEnd = rawCursor;
  out.owner = this; out.bodySize = static_cast<uint32_t>(bodySize);
  out.encodedSize = static_cast<uint32_t>(kArchiveHeaderSize + bodySize);
  bool haveData = false;
  for (; index < count; ++index) {
    const BlockHeader item = readHeader(offset);
    out.rawEnd = item.rawOffset + item.rawSize;
    if (item.codec == kCodecGap) out.flags |= kArchiveHasGaps;
    else {
      out.rawCrc32 = haveData ? crc32Combine(out.rawCrc32, item.rawCrc32, item.rawSize) : item.rawCrc32;
      out.rawDataBytes += item.rawSize; haveData = true;
    }
    ++out.blockCount;
    offset = (offset + kBlockHeaderSize + item.storedSize) % payloadCapacity_;
    if (yieldLock && !cooperate()) return Result::Invalidated;
  }
  return Result::Ok;
}

bool BlockRing::snapshotValid(const Snapshot& snapshot) const {
  if (snapshot.owner != this || snapshot.generation != generation_ ||
      snapshot.mutationEpoch != mutationEpoch_ || counterExhausted_) return false;
  if (!snapshot.blockCount) return true;
  if (!blockCount_) return false;
  return readHeader(payloadHead_).rawOffset <= snapshot.rawStart && snapshot.rawEnd <= writeOffset_;
}

BlockRing::Result BlockRing::read(const Snapshot& snapshot, size_t encodedOffset,
                                  uint8_t* out, size_t requested, size_t& copied) const {
  copied = 0;
  if (snapshot.owner != this || encodedOffset > snapshot.encodedSize || (requested && !out))
    return Result::InvalidArgument;
  if (!snapshotValid(snapshot)) return Result::Invalidated;
  if (encodedOffset == snapshot.encodedSize) return Result::End;
  if (!requested) return Result::Ok;
  if (requested > 512) requested = 512;
  if (encodedOffset < kArchiveHeaderSize) {
    ArchiveHeader archive{};
    archive.rawStart = snapshot.rawStart; archive.rawEnd = snapshot.rawEnd;
    archive.rawDataBytes = snapshot.rawDataBytes; archive.rawCrc32 = snapshot.rawCrc32;
    archive.blockCount = snapshot.blockCount; archive.bodySize = snapshot.bodySize;
    archive.flags = snapshot.flags;
    uint8_t bytes[kArchiveHeaderSize]; encodeArchiveHeader(archive, bytes);
    const size_t amount = kArchiveHeaderSize - encodedOffset < requested ?
        kArchiveHeaderSize - encodedOffset : requested;
    memcpy(out, bytes + encodedOffset, amount);
    copied = amount; encodedOffset += amount;
  }
  if (copied < requested && encodedOffset < snapshot.encodedSize) {
    const size_t bodyOffset = encodedOffset - kArchiveHeaderSize;
    const size_t available = snapshot.bodySize - bodyOffset;
    const size_t amount = available < requested - copied ? available : requested - copied;
    copyPayload((snapshot.bodyOffset + bodyOffset) % payloadCapacity_, out + copied, amount);
    copied += amount;
  }
  return Result::Ok;
}

}  // namespace CaptureBlocks
