#include "../src/download_window.h"
#include <assert.h>
#include <stdio.h>

namespace {
void windowIsBoundedAndRequiresCumulativeAck() {
  DownloadWindow window;
  assert(!window.begin(1, 2000, 0, 500, 4, false, true));
  assert(!window.begin(1, 2000, 0, 500, 4, true, false));
  assert(window.begin(1, 2000, 0, 500, 4, true, true));
  assert(window.canSend(true, true));

  uint8_t slots[4]; uint32_t offsets[4]; uint16_t lengths[4];
  for (uint8_t i = 0; i < 4; ++i) {
    assert(window.reserve(slots[i], offsets[i], lengths[i]));
    assert(offsets[i] == static_cast<uint32_t>(i) * 500);
    assert(lengths[i] == 500);
    assert(window.markSent(slots[i]));
  }
  uint8_t extra; uint32_t extraOffset; uint16_t extraLength;
  assert(!window.reserve(extra, extraOffset, extraLength));
  assert(window.acknowledge(1000, false) == DownloadWindow::AckResult::Accepted);
  assert(window.acknowledgedOffset() == 1000);
  assert(window.outstanding() == 2);
  assert(window.acknowledge(1000, false) == DownloadWindow::AckResult::Duplicate);
  assert(window.acknowledge(1250, false) == DownloadWindow::AckResult::Invalid);
  assert(window.acknowledge(2500, false) == DownloadWindow::AckResult::Invalid);
  assert(!window.reserve(extra, extraOffset, extraLength));
  assert(window.acknowledge(2000, false) == DownloadWindow::AckResult::Accepted);
  assert(window.readyForEof());
}

void retryRewindsAtVerifiedOffsetAndReusesSlots() {
  DownloadWindow window;
  assert(window.begin(7, 2000, 0, 500, 4, true, true));
  uint8_t slot; uint32_t offset; uint16_t length;
  for (uint32_t expected = 0; expected < 2000; expected += 500) {
    assert(window.reserve(slot, offset, length));
    assert(offset == expected && length == 500);
    assert(window.markSent(slot));
  }
  assert(window.acknowledge(500, false) == DownloadWindow::AckResult::Accepted);
  assert(window.acknowledge(1000, true) == DownloadWindow::AckResult::Retry);
  assert(window.acknowledgedOffset() == 1000);
  assert(window.nextOffset() == 1000);
  assert(window.outstanding() == 0);
  assert(window.reserve(slot, offset, length));
  assert(offset == 1000 && length == 500);
}

void unsentDataCannotBeAckedAndRollbackIsRetryable() {
  DownloadWindow window;
  assert(window.begin(2, 700, 600, 500, 2, true, true));
  uint8_t slot; uint32_t offset; uint16_t length;
  assert(window.reserve(slot, offset, length));
  assert(offset == 600 && length == 100);
  assert(window.acknowledge(700, false) == DownloadWindow::AckResult::Invalid);
  assert(window.rollback(slot));
  assert(window.nextOffset() == 600 && window.outstanding() == 0);
  assert(window.reserve(slot, offset, length));
  assert(offset == 600 && length == 100);
  assert(window.markSent(slot));
  assert(window.acknowledge(700, false) == DownloadWindow::AckResult::Accepted);
  assert(window.readyForEof());
}

void disconnectAndPermissionLossStopTheStream() {
  DownloadWindow window;
  assert(window.begin(3, 1000, 0, 400, 4, true, true));
  assert(window.canSend(true, true));
  assert(!window.canSend(false, true));
  assert(!window.canSend(true, false));
  window.disconnected();
  assert(!window.active());
  assert(!window.canSend(true, true));
  uint8_t slot; uint32_t offset; uint16_t length;
  assert(!window.reserve(slot, offset, length));
}

void fileZeroIsTheAuthenticatedPsramSyncSource() {
  DownloadWindow window;
  assert(!window.begin(0, 64, 0, 16, 4, false, true));
  assert(!window.begin(0, 64, 0, 16, 4, true, false));
  assert(window.begin(0, 64, 0, 16, 4, true, true));
  uint8_t slot; uint32_t offset; uint16_t length;
  assert(window.reserve(slot, offset, length));
  assert(offset == 0 && length == 16);
}
}  // namespace

int main() {
  windowIsBoundedAndRequiresCumulativeAck();
  retryRewindsAtVerifiedOffsetAndReusesSlots();
  unsentDataCannotBeAckedAndRollbackIsRetryable();
  disconnectAndPermissionLossStopTheStream();
  fileZeroIsTheAuthenticatedPsramSyncSource();
  puts("BLE download window tests passed");
}
