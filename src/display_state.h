#pragma once
#include <stdint.h>

namespace DisplayState {
constexpr int kBarX = 4, kBarY = 126, kBarWidth = 232, kBarHeight = 9;
constexpr int kStorageWidth = 146, kBufferWidth = 39, kFlashWidth = 43;

inline int barWidth(uint64_t used, uint64_t capacity, int width) {
  if (!capacity) return 0;
  if (used >= capacity) return width;
  return static_cast<int>(used * width / capacity);
}

inline int roundedBarWidth(uint64_t used, uint64_t capacity, int width) {
  if (!capacity) return 0;
  if (used >= capacity) return width;
  return static_cast<int>((used * width + capacity / 2) / capacity);
}

inline uint64_t roundedKilobytes(uint64_t bytes) {
  return bytes / 1024 + (bytes % 1024 >= 512);
}

inline uint32_t usedBytes(uint32_t total, uint32_t free) {
  return total > free ? total - free : 0;
}

inline bool bluetoothIndicatorVisible(bool connected) {
  return connected;
}

inline bool shouldShowMemoryDetails(bool shortPress, bool startedDuringPairing,
                                    bool pairingNow, bool samePairGeneration) {
  return shortPress && !startedDuringPairing && !pairingNow && samePairGeneration;
}

inline bool toggleMemoryDetails(bool visible, bool shortPress, bool startedDuringPairing,
                                bool pairingNow, bool samePairGeneration) {
  return shouldShowMemoryDetails(shortPress, startedDuringPairing, pairingNow, samePairGeneration) ? !visible : visible;
}

}  // namespace DisplayState
