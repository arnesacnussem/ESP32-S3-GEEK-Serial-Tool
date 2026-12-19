#pragma once
#include <stdint.h>
#include <stddef.h>
#include <string.h>

// All calls require the caller's short critical section, never the ring lock.
class SnapshotTransaction {
 public:
  void reset() { ++epoch_; authorized_ = false; have_ = false; running_ = false; memset(reply_, 0, 20); }
  void authorize(uint16_t connection) { reset(); authorized_ = true; connection_ = connection; }
  bool start(uint16_t connection, const uint8_t* data, size_t size, uint32_t& token) {
    if (!authorized_ || connection != connection_) return false;
    uint8_t response[20] = {1, 3};
    if (size != 10) { memcpy(reply_, response, 20); return false; }
    response[2] = data[1]; memcpy(response + 4, data + 2, 8);
    uint32_t seq = uint32_t(data[2]) | (uint32_t(data[3]) << 8) | (uint32_t(data[4]) << 16) | (uint32_t(data[5]) << 24);
    if (!seq || (have_ && (seq < sequence_ || (seq == sequence_ && memcmp(request_, data, 10))))) {
      memcpy(reply_, response, 20); return false;
    }
    if (running_ && seq != sequence_) { response[1] = 6; memcpy(reply_, response, 20); return false; }
    if (have_ && seq == sequence_) {
      memcpy(reply_, cached_, 20);
      if (running_ || cached_[1] != 6) return false;
    } else {
      sequence_ = seq; have_ = true; memcpy(request_, data, 10);
      response[1] = 6; memcpy(cached_, response, 20); memcpy(reply_, response, 20);
    }
    running_ = true; token = epoch_; return true;
  }
  void busy(uint32_t token) { if (token == epoch_) running_ = false; }
  void finish(uint32_t token, const uint8_t* request, const uint8_t* response) {
    if (token != epoch_ || !have_ || memcmp(request_, request, 10)) return;
    running_ = false; memcpy(cached_, response, 20); memcpy(reply_, response, 20);
  }
  void read(uint8_t* out) const { memcpy(out, reply_, 20); }
 private:
  uint32_t epoch_ = 0;
  uint32_t sequence_ = 0;
  uint16_t connection_ = 0;
  bool authorized_ = false, have_ = false, running_ = false;
  uint8_t request_[10] = {}, cached_[20] = {}, reply_[20] = {};
};
