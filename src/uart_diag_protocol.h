#pragma once

#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace UartDiagProtocol {

constexpr uint8_t kMagic[4] = {'N', 'D', 'A', 'P'};
constexpr uint8_t kHostToGeek = 1;
constexpr uint8_t kGeekToHost = 2;
constexpr size_t kHeaderBytes = 13;
constexpr size_t kCrcBytes = 4;
constexpr size_t kMaxPayloadBytes = 256;
constexpr size_t kMaxFrameBytes = kHeaderBytes + kMaxPayloadBytes + kCrcBytes;
constexpr uint16_t kMaxFrames = 256;

inline uint16_t read16(const uint8_t* p) {
  return static_cast<uint16_t>(p[0]) | (static_cast<uint16_t>(p[1]) << 8);
}

inline uint32_t read32(const uint8_t* p) {
  return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
}

inline void write16(uint8_t* p, uint16_t value) {
  p[0] = static_cast<uint8_t>(value);
  p[1] = static_cast<uint8_t>(value >> 8);
}

inline void write32(uint8_t* p, uint32_t value) {
  for (unsigned i = 0; i < 4; ++i) p[i] = static_cast<uint8_t>(value >> (8 * i));
}

inline uint32_t crc32(const uint8_t* data, size_t length) {
  uint32_t crc = 0xffffffffu;
  for (size_t i = 0; i < length; ++i) {
    crc ^= data[i];
    for (unsigned bit = 0; bit < 8; ++bit)
      crc = (crc >> 1) ^ (0xedb88320u & (0u - (crc & 1u)));
  }
  return crc ^ 0xffffffffu;
}

inline uint8_t payloadByte(uint32_t runId, uint8_t direction, uint16_t sequence,
                          uint16_t index) {
  uint32_t value = runId ^ (static_cast<uint32_t>(direction) << 24) ^
                   (static_cast<uint32_t>(sequence) * 0x9e3779b9u) ^
                   (static_cast<uint32_t>(index) * 0x85ebca6bu) ^ 0xa5b3571du;
  value ^= value >> 16;
  value *= 0x7feb352du;
  value ^= value >> 15;
  value *= 0x846ca68bu;
  value ^= value >> 16;
  return static_cast<uint8_t>(value);
}

inline size_t makeFrame(uint32_t runId, uint8_t direction, uint16_t sequence,
                        uint16_t payloadLength, uint8_t* out, size_t capacity) {
  if (!out || (direction != kHostToGeek && direction != kGeekToHost) ||
      payloadLength > kMaxPayloadBytes || capacity < kHeaderBytes + payloadLength + kCrcBytes)
    return 0;
  memcpy(out, kMagic, sizeof(kMagic));
  write32(out + 4, runId);
  out[8] = direction;
  write16(out + 9, sequence);
  write16(out + 11, payloadLength);
  for (uint16_t i = 0; i < payloadLength; ++i)
    out[kHeaderBytes + i] = payloadByte(runId, direction, sequence, i);
  const size_t bodyLength = kHeaderBytes + payloadLength;
  write32(out + bodyLength, crc32(out, bodyLength));
  return bodyLength + kCrcBytes;
}

struct FrameStats {
  uint32_t validFrames = 0;
  uint32_t payloadBytes = 0;
  uint32_t badCrc = 0;
  uint32_t duplicates = 0;
  uint32_t outOfOrder = 0;
  uint32_t foreignFrames = 0;
  uint32_t resyncBytes = 0;
  uint32_t partialFrames = 0;
  uint32_t missingFrames = 0;
};

// Fixed-memory streaming decoder. It never allocates and accepts a maximum of
// 256 frames per run (64 KiB payload at the configured 256-byte frame size).
class FrameDecoder {
 public:
  void begin(uint32_t runId, uint8_t direction, uint16_t expectedFrames) {
    runId_ = runId;
    direction_ = direction;
    expectedFrames_ = expectedFrames > kMaxFrames ? kMaxFrames : expectedFrames;
    nextExpected_ = 0;
    used_ = 0;
    finished_ = false;
    memset(seen_, 0, sizeof(seen_));
    stats_ = {};
  }

  void feed(const uint8_t* data, size_t length) {
    if (!data || finished_) return;
    for (size_t i = 0; i < length; ++i) {
      if (used_ == sizeof(buffer_)) discardPrefix(1);
      buffer_[used_++] = data[i];
      parseAvailable();
    }
  }

  void finish() {
    if (finished_) return;
    if (used_) ++stats_.partialFrames;
    used_ = 0;
    uint32_t seenCount = 0;
    for (uint16_t i = 0; i < expectedFrames_; ++i) if (seen_[i]) ++seenCount;
    stats_.missingFrames = expectedFrames_ - seenCount;
    finished_ = true;
  }

  FrameStats stats() const {
    FrameStats current = stats_;
    uint32_t seenCount = 0;
    for (uint16_t i = 0; i < expectedFrames_; ++i) if (seen_[i]) ++seenCount;
    current.missingFrames = expectedFrames_ - seenCount;
    return current;
  }

 private:
  bool magicPrefix() const {
    const size_t compare = used_ < sizeof(kMagic) ? used_ : sizeof(kMagic);
    return memcmp(buffer_, kMagic, compare) == 0;
  }

  void discardPrefix(size_t count) {
    removePrefix(count);
    stats_.resyncBytes += static_cast<uint32_t>(count);
  }

  void consumePrefix(size_t count) {
    removePrefix(count);
  }

  void removePrefix(size_t count) {
    if (count >= used_) used_ = 0;
    else {
      memmove(buffer_, buffer_ + count, used_ - count);
      used_ -= count;
    }
  }

  void parseAvailable() {
    while (used_) {
      if (!magicPrefix()) { discardPrefix(1); continue; }
      if (used_ < kHeaderBytes) return;
      const uint32_t runId = read32(buffer_ + 4);
      const uint8_t direction = buffer_[8];
      const uint16_t sequence = read16(buffer_ + 9);
      const uint16_t payloadLength = read16(buffer_ + 11);
      if (payloadLength > kMaxPayloadBytes) { discardPrefix(1); continue; }
      const size_t frameLength = kHeaderBytes + payloadLength + kCrcBytes;
      if (used_ < frameLength) return;
      const uint32_t expectedCrc = read32(buffer_ + frameLength - kCrcBytes);
      if (crc32(buffer_, frameLength - kCrcBytes) != expectedCrc) {
        ++stats_.badCrc;
        discardPrefix(1);
        continue;
      }
      if (runId != runId_ || direction != direction_) {
        ++stats_.foreignFrames;
      } else if (sequence >= expectedFrames_) {
        ++stats_.foreignFrames;
      } else if (seen_[sequence]) {
        ++stats_.duplicates;
      } else {
        if (sequence != nextExpected_) ++stats_.outOfOrder;
        seen_[sequence] = true;
        ++stats_.validFrames;
        stats_.payloadBytes += payloadLength;
        while (nextExpected_ < expectedFrames_ && seen_[nextExpected_]) ++nextExpected_;
      }
      consumePrefix(frameLength);
    }
  }

  uint8_t buffer_[kMaxFrameBytes] = {};
  bool seen_[kMaxFrames] = {};
  size_t used_ = 0;
  uint32_t runId_ = 0;
  uint8_t direction_ = 0;
  uint16_t expectedFrames_ = 0, nextExpected_ = 0;
  bool finished_ = false;
  FrameStats stats_{};
};

}  // namespace UartDiagProtocol
