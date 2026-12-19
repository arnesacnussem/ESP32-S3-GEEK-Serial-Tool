#include "../src/display_frame.h"
#include <array>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

namespace {
constexpr int kSpriteWidth = 240;
constexpr int kSpriteHeight = 135;
// TFT_eSPI is configured for an unrotated 135x240 panel. A TFT_eSprite has
// its own 240x135 canvas, but its inherited fillScreen() still uses these.
constexpr int kTftBaseWidth = 135;
constexpr int kTftBaseHeight = 240;
constexpr uint16_t kBlack = 0x0000;
constexpr uint16_t kOldText = 0xffff;

class SpriteCanvas {
 public:
  SpriteCanvas() { pixels_.fill(kBlack); }

  void fillScreen(uint32_t color) { fillRect(0, 0, kTftBaseWidth, kTftBaseHeight, color); }

  void fillSprite(uint32_t color) { pixels_.fill(static_cast<uint16_t>(color)); }

  void drawFastVLine(int x, int y, int height, uint16_t color) { fillRect(x, y, 1, height, color); }
  void drawRect(int x, int y, int width, int height, uint16_t color) {
    fillRect(x, y, width, 1, color); fillRect(x, y + height - 1, width, 1, color);
    fillRect(x, y, 1, height, color); fillRect(x + width - 1, y, 1, height, color);
  }

  uint16_t pixel(int x, int y) const { return pixels_[y * kSpriteWidth + x]; }

  void drawText(const char* text, int x, int y, uint16_t color) {
    while (*text) {
      if (*text != ' ') fillRect(x, y, 5, 8, color);
      x += 6;
      ++text;
    }
  }

  void fillRect(int x, int y, int width, int height, uint16_t color) {
    if (x >= kSpriteWidth || y >= kSpriteHeight) return;
    if (x + width > kSpriteWidth) width = kSpriteWidth - x;
    if (y + height > kSpriteHeight) height = kSpriteHeight - y;
    for (int row = y; row < y + height; ++row)
      for (int col = x; col < x + width; ++col)
        pixels_[row * kSpriteWidth + col] = color;
  }

  std::array<uint16_t, kSpriteWidth * kSpriteHeight> pixels_;
};
}  // namespace

int main() {
  const char* rows[] = {
      "Bootloader: initializing",
      "Memory: 2048 KB available",
      "Kernel: starting drivers",
      "Network: link is up",
      "System: ready",
  };
  const int rowY[] = {25, 41, 57, 73, 89};

  // The source sends these CRLF lines 300 ms apart while render() reuses its
  // sprite every 100 ms. Model the reported old suffix at x=140 on each row.
  SpriteCanvas sprite;
  for (int y : rowY) sprite.drawText("...6789ABCDEF", 140, y, kOldText);
  DisplayFrame::clear(sprite, kBlack);

  for (size_t i = 0; i < sizeof(rows) / sizeof(rows[0]); ++i) {
    sprite.drawText(rows[i], 4, rowY[i], kOldText);
    int textEnd = 4 + static_cast<int>(strlen(rows[i])) * 6;
    for (int x = textEnd > 140 ? textEnd : 140; x < kSpriteWidth; ++x) {
      if (sprite.pixel(x, rowY[i] + 4) != kBlack) {
        fprintf(stderr, "stale sprite suffix remains at x=%d y=%d\n", x, rowY[i]);
        return 1;
      }
    }
  }

  DisplayFrame::storageBar(sprite, 25, 25, 100, 50, 100, 50, 100, 1, 2, 3, 4);
  if (sprite.pixel(5, 130) != 2 || sprite.pixel(42, 130) != 3 ||
      sprite.pixel(100, 130) != kBlack || sprite.pixel(152, 130) != 4 ||
      sprite.pixel(175, 130) != kBlack || sprite.pixel(151, 130) != 1 ||
      sprite.pixel(192, 130) != 1 || sprite.pixel(220, 130) != kBlack ||
      sprite.pixel(5, 125) != kBlack || sprite.pixel(5, 126) != 1) return 1;
  if (DisplayState::roundedBarWidth(16383, 16384, DisplayState::kBufferWidth) != DisplayState::kBufferWidth) return 1;
  puts("display frame clear and storage bar tests passed");
}
