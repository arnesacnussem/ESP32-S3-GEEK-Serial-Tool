#pragma once

#include <stddef.h>
#include <stdint.h>

namespace DeviceSettings {
constexpr uint8_t kVersion = 1;
constexpr size_t kCommandSize = 6;
constexpr size_t kStatusSize = 18;
constexpr uint8_t kClearPsram = 3;

enum Result : uint8_t { Ok = 0, Invalid = 2, Unauthorized = 3, Busy = 4 };

struct Command {
  uint8_t operation = 0;
  uint32_t value = 0;
};

struct Status {
  uint8_t result = Ok;
  uint32_t savePauseCount = 0;
};

inline bool decodeCommand(const uint8_t* bytes, size_t length, Command& out) {
  if (!bytes || length != kCommandSize || bytes[0] != kVersion) return false;
  const uint8_t operation = bytes[1];
  const uint32_t value = uint32_t(bytes[2]) | (uint32_t(bytes[3]) << 8) |
                         (uint32_t(bytes[4]) << 16) | (uint32_t(bytes[5]) << 24);
  if (operation != kClearPsram || value != 0) return false;
  out.operation = operation;
  out.value = value;
  return true;
}

inline bool mutationsBusy(bool saving, bool paused, bool exportMode, bool baudPending,
                          bool txPending) {
  return saving || paused || exportMode || baudPending || txPending;
}

inline void encodeStatus(const Status& status, uint8_t out[kStatusSize]) {
  out[0] = kVersion;
  out[1] = status.result;
  out[2] = 1;  // Capture is enabled outside the save/export pause.
  for (unsigned i = 3; i < 14; ++i) out[i] = 0;
  for (unsigned i = 0; i < 4; ++i) out[14 + i] = status.savePauseCount >> (8 * i);
}
}  // namespace DeviceSettings
