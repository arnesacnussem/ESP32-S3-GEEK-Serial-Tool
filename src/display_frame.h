#pragma once

#include <stdint.h>
#include "display_state.h"

namespace DisplayFrame {
template <typename Sprite>
inline void clear(Sprite& sprite, uint16_t color) {
  sprite.fillSprite(color);
}

template <typename Sprite>
inline void storageBar(Sprite& sprite, uint64_t raw, uint64_t compressed, uint64_t capacity,
                       uint64_t bufferUsed, uint64_t bufferCapacity,
                       uint64_t flashUsed, uint64_t flashCapacity,
                       uint16_t border, uint16_t rawColor, uint16_t compressedColor,
                       uint16_t bufferColor) {
  const int rawWidth = DisplayState::barWidth(raw, capacity, DisplayState::kStorageWidth);
  const int usedWidth = DisplayState::barWidth(raw + compressed, capacity, DisplayState::kStorageWidth);
  const int bufferWidth = DisplayState::roundedBarWidth(bufferUsed, bufferCapacity, DisplayState::kBufferWidth);
  const int flashWidth = DisplayState::barWidth(flashUsed, flashCapacity, DisplayState::kFlashWidth);
  sprite.drawRect(DisplayState::kBarX, DisplayState::kBarY, DisplayState::kBarWidth, DisplayState::kBarHeight, border);
  const int innerY = DisplayState::kBarY + 1, innerHeight = DisplayState::kBarHeight - 2;
  sprite.fillRect(5, innerY, rawWidth, innerHeight, rawColor);
  sprite.fillRect(5 + rawWidth, innerY, usedWidth - rawWidth, innerHeight, compressedColor);
  sprite.drawFastVLine(151, innerY, innerHeight, border);
  sprite.fillRect(152, innerY, bufferWidth, innerHeight, bufferColor);
  sprite.drawFastVLine(191, innerY, innerHeight, border);
  sprite.fillRect(192, innerY, flashWidth, innerHeight, border);
}
}  // namespace DisplayFrame
