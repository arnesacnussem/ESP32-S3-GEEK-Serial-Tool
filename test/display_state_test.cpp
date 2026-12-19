#include "../src/display_state.h"
#include <assert.h>
#include <stdint.h>

int main() {
  assert(DisplayState::roundedKilobytes(0) == 0);
  assert(DisplayState::roundedKilobytes(511) == 0);
  assert(DisplayState::roundedKilobytes(512) == 1);
  assert(DisplayState::roundedKilobytes(1535) == 1);
  assert(DisplayState::roundedKilobytes(1536) == 2);
  assert(DisplayState::roundedKilobytes(1536 * 1024) == 1536);

  assert(DisplayState::usedBytes(4096, 1024) == 3072);
  assert(DisplayState::usedBytes(1024, 4096) == 0);

  assert(DisplayState::bluetoothIndicatorVisible(true));
  assert(!DisplayState::bluetoothIndicatorVisible(false));

  assert(DisplayState::shouldShowMemoryDetails(true, false, false, true));
  assert(!DisplayState::shouldShowMemoryDetails(false, false, false, true));
  assert(!DisplayState::shouldShowMemoryDetails(true, true, true, true));
  assert(!DisplayState::shouldShowMemoryDetails(true, false, true, true));
  assert(!DisplayState::shouldShowMemoryDetails(true, false, false, false));
  bool visible = DisplayState::toggleMemoryDetails(false, true, false, false, true);
  assert(visible);
  visible = DisplayState::toggleMemoryDetails(visible, true, false, false, true);
  assert(!visible);
  assert(!DisplayState::toggleMemoryDetails(false, true, true, true, true));
  assert(DisplayState::kBarY + DisplayState::kBarHeight == 135);
  assert(DisplayState::kBarHeight == 9); // Original 6-pixel bar at 1.5x.
  assert(105 + 8 < DisplayState::kBarY); // Last text row stays above the bar.
  assert(DisplayState::kBarX + DisplayState::kBarWidth <= 240);
  assert(DisplayState::kStorageWidth + DisplayState::kBufferWidth + DisplayState::kFlashWidth + 4 == DisplayState::kBarWidth);
  assert(DisplayState::barWidth(0, 100, 190) == 0);
  assert(DisplayState::barWidth(50, 100, 190) == 95);
  assert(DisplayState::barWidth(200, 100, 190) == 190);

}
