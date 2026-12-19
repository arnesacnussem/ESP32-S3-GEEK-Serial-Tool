#pragma once

#include <stddef.h>
#include <stdint.h>

// Fixed metadata window for notification transfer; payload bytes live in the
// caller's fixed-size slots. No queue or allocation grows with file size.
class DownloadWindow {
 public:
  static constexpr uint8_t kMaxSlots = 4;
  static constexpr uint8_t kNoSlot = 0xff;

  enum class AckResult { Accepted, Duplicate, Retry, Invalid };

  bool begin(uint16_t file, uint32_t size, uint32_t offset, uint16_t chunkSize,
             uint8_t window, bool authorized, bool subscribed) {
    reset();
    if (!authorized || !subscribed || file > 9999 || offset > size ||
        !chunkSize || !window || window > kMaxSlots) return false;
    file_ = file;
    size_ = size;
    ackedOffset_ = nextOffset_ = offset;
    chunkSize_ = chunkSize;
    window_ = window;
    active_ = true;
    return true;
  }

  void disconnected() { reset(); }
  void abort() { reset(); }

  bool active() const { return active_; }
  bool canSend(bool authorized, bool subscribed) const {
    return active_ && authorized && subscribed;
  }
  bool readyForEof() const {
    return active_ && ackedOffset_ == size_ && nextOffset_ == size_ && outstanding_ == 0;
  }

  bool reserve(uint8_t& slot, uint32_t& offset, uint16_t& length) {
    if (!active_ || outstanding_ >= window_ || nextOffset_ >= size_) return false;
    for (uint8_t i = 0; i < kMaxSlots; ++i) {
      if (slots_[i].used) continue;
      offset = nextOffset_;
      uint32_t remaining = size_ - nextOffset_;
      length = remaining < chunkSize_ ? static_cast<uint16_t>(remaining) : chunkSize_;
      slots_[i].used = true;
      slots_[i].sent = false;
      slots_[i].offset = offset;
      slots_[i].length = length;
      nextOffset_ += length;
      ++outstanding_;
      slot = i;
      return true;
    }
    return false;
  }

  bool rollback(uint8_t slot) {
    if (slot >= kMaxSlots || !slots_[slot].used || slots_[slot].sent ||
        slots_[slot].offset + slots_[slot].length != nextOffset_) return false;
    nextOffset_ = slots_[slot].offset;
    clearSlot(slot);
    --outstanding_;
    return true;
  }

  bool markSent(uint8_t slot) {
    if (slot >= kMaxSlots || !slots_[slot].used || slots_[slot].sent) return false;
    slots_[slot].sent = true;
    return true;
  }

  uint8_t nextUnsentSlot() const {
    for (uint8_t i = 0; i < kMaxSlots; ++i)
      if (slots_[i].used && !slots_[i].sent) return i;
    return kNoSlot;
  }

  bool slotUsed(uint8_t slot) const { return slot < kMaxSlots && slots_[slot].used; }
  bool slotSent(uint8_t slot) const { return slot < kMaxSlots && slots_[slot].sent; }
  uint32_t slotOffset(uint8_t slot) const { return slots_[slot].offset; }
  uint16_t slotLength(uint8_t slot) const { return slots_[slot].length; }
  size_t outstanding() const { return outstanding_; }
  uint8_t windowSize() const { return window_; }
  uint16_t file() const { return file_; }
  uint16_t chunkSize() const { return chunkSize_; }
  uint32_t fileSize() const { return size_; }
  uint32_t acknowledgedOffset() const { return ackedOffset_; }
  uint32_t nextOffset() const { return nextOffset_; }

  AckResult acknowledge(uint32_t nextAck, bool retry) {
    if (!active_ || nextAck < ackedOffset_ || nextAck > nextOffset_) return AckResult::Invalid;
    if (nextAck == ackedOffset_ && !retry) return AckResult::Duplicate;

    uint32_t cursor = ackedOffset_;
    uint8_t prefixMask = 0;
    while (cursor < nextAck) {
      uint8_t found = kNoSlot;
      for (uint8_t i = 0; i < kMaxSlots; ++i) {
        if (slots_[i].used && slots_[i].offset == cursor) { found = i; break; }
      }
      if (found == kNoSlot || !slots_[found].sent) return AckResult::Invalid;
      cursor += slots_[found].length;
      if (cursor > nextAck) return AckResult::Invalid;
      prefixMask |= static_cast<uint8_t>(1u << found);
    }
    if (cursor != nextAck) return AckResult::Invalid;

    for (uint8_t i = 0; i < kMaxSlots; ++i) {
      if (prefixMask & (1u << i)) { clearSlot(i); --outstanding_; }
    }
    ackedOffset_ = nextAck;
    if (retry) {
      for (uint8_t i = 0; i < kMaxSlots; ++i) {
        if (slots_[i].used) { clearSlot(i); --outstanding_; }
      }
      nextOffset_ = nextAck;
      return AckResult::Retry;
    }
    return AckResult::Accepted;
  }

 private:
  struct Slot { uint32_t offset = 0; uint16_t length = 0; bool used = false, sent = false; };

  void clearSlot(uint8_t slot) { slots_[slot] = {}; }
  void reset() {
    for (uint8_t i = 0; i < kMaxSlots; ++i) clearSlot(i);
    file_ = 0; size_ = 0; ackedOffset_ = 0; nextOffset_ = 0;
    chunkSize_ = 0; window_ = 0; outstanding_ = 0; active_ = false;
  }

  Slot slots_[kMaxSlots] = {};
  uint16_t file_ = 0, chunkSize_ = 0;
  uint32_t size_ = 0, ackedOffset_ = 0, nextOffset_ = 0;
  uint8_t window_ = 0;
  size_t outstanding_ = 0;
  bool active_ = false;
};
