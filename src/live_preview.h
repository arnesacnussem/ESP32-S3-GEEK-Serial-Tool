#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>

// Caller serializes all access with the capture lock. No dynamic allocation.
class LivePreview {
 public:
  static constexpr size_t kCapacity = 512;
  static constexpr size_t kHeaderSize = 15;
  static constexpr size_t kMaxResponseSize = 512;
  static constexpr size_t kMaxPayload = kMaxResponseSize - kHeaderSize;
  void attach(uint8_t* storage, size_t capacity) {
    externalQueue_ = storage;
    externalCapacity_ = storage && capacity >= kCapacity ? capacity : 0;
    clear();
  }
  void begin(uint32_t session, size_t pendingBytes = 0) { clear(); session_ = session; skipBytes_ = pendingBytes; }
  void clear() { session_ = 0; head_ = size_ = skipBytes_ = 0; dropped_ = sequence_ = 0; }
  size_t pendingSkip() const { return skipBytes_; }
  bool resetSession(bool authorized, const uint8_t* command, size_t size, uint32_t& counter, size_t pendingBytes = 0) {
    if (!authorized || !command || size != 1 || command[0] != 1) return false;
    clear();
    if (counter == UINT32_MAX) return false;
    begin(++counter, pendingBytes);
    return true;
  }
  void append(const uint8_t* data, size_t n) {
    if (!session_) return;
    const size_t skipped = n < skipBytes_ ? n : skipBytes_;
    skipBytes_ -= skipped; data += skipped; n -= skipped;
    const size_t capacity = queueCapacity();
    size_t accepted = n < capacity - size_ ? n : capacity - size_;
    for (size_t i = 0; i < accepted; ++i) queueAt(head_ + size_ + i) = data[i];
    size_ += accepted;
    size_t lost = n - accepted;
    dropped_ = lost > UINT32_MAX - dropped_ ? UINT32_MAX : dropped_ + static_cast<uint32_t>(lost);
  }
  // Response: status (0 raw, 3 Zstd frame), payload length u16, session u32,
  // sequence u32, dropped u32, followed by up to maxPayload bytes.
  size_t read(uint8_t out[kMaxResponseSize], size_t maxPayload) {
    memset(out, 0, kHeaderSize);
    if (!session_) { out[0] = 2; return kHeaderSize; }
    if (maxPayload > kMaxPayload) maxPayload = kMaxPayload;
    size_t count = size_ < maxPayload ? size_ : maxPayload;
    if (count) ++sequence_; // modulo 2^32; empty polls retain the last batch number
    out[1] = count; out[2] = count >> 8;
    for (unsigned i = 0; i < 4; ++i) {
      out[3 + i] = session_ >> (8 * i);
      out[7 + i] = sequence_ >> (8 * i);
      out[11 + i] = dropped_ >> (8 * i);
    }
    for (size_t i = 0; i < count; ++i) out[kHeaderSize + i] = queueAt(head_ + i);
    head_ = (head_ + count) % queueCapacity(); size_ -= count;
    return kHeaderSize + count;
  }
 private:
  size_t queueCapacity() const { return externalQueue_ ? externalCapacity_ : kCapacity; }
  uint8_t& queueAt(size_t index) { return (externalQueue_ ? externalQueue_ : queue_)[index % queueCapacity()]; }
  uint8_t queue_[kCapacity] = {};
  uint8_t* externalQueue_ = nullptr;
  size_t externalCapacity_ = 0;
  size_t head_ = 0, size_ = 0, skipBytes_ = 0;
  uint32_t session_ = 0, sequence_ = 0, dropped_ = 0;
};
