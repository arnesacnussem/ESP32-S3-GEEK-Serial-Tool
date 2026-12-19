#include "../src/device_settings.h"
#include <assert.h>
#include <stdint.h>

int main() {
  using namespace DeviceSettings;
  Command request{};
  const uint8_t captureOff[] = {1, 1, 0, 0, 0, 0};
  const uint8_t backlight[] = {1, 2, 0x80, 0, 0, 0};
  const uint8_t badVersion[] = {2, kClearPsram, 0, 0, 0, 0};
  const uint8_t clearPsram[] = {1, kClearPsram, 0, 0, 0, 0};
  const uint8_t badClearPsram[] = {1, kClearPsram, 1, 0, 0, 0};
  assert(!decodeCommand(captureOff, sizeof(captureOff), request));
  assert(!decodeCommand(backlight, sizeof(backlight), request));
  assert(decodeCommand(clearPsram, sizeof(clearPsram), request));
  assert(request.operation == kClearPsram && request.value == 0);
  assert(!decodeCommand(badVersion, sizeof(badVersion), request));
  assert(!decodeCommand(badClearPsram, sizeof(badClearPsram), request));
  assert(mutationsBusy(false, false, false, false, false) == false);
  assert(mutationsBusy(true, false, false, false, false));

  Status status{};
  status.result = Busy; status.savePauseCount = 0x12345678;
  uint8_t encoded[kStatusSize] = {};
  encodeStatus(status, encoded);
  assert(encoded[0] == 1 && encoded[1] == Busy && encoded[2] == 1);
  for (int i = 3; i < 14; ++i) assert(encoded[i] == 0);
  assert(encoded[14] == 0x78 && encoded[17] == 0x12);
}
