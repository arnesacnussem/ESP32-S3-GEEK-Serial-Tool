#include "ble_status.h"
#include <string.h>

static void u32(uint8_t* out, uint32_t value) {
  for (unsigned i = 0; i < 4; ++i) out[i] = value >> (8 * i);
}
void encodeBleStatus(const BleStatus& s, uint8_t out[kBleStatusSize]) {
  memset(out, 0, kBleStatusSize);
  out[0] = 1; out[1] = s.mode; out[2] = 0;
  u32(out + 4, s.baud); u32(out + 8, s.bufferUsed); u32(out + 12, s.bufferCapacity);
  u32(out + 16, s.fifoEvents); u32(out + 20, s.driverEvents);
  u32(out + 24, static_cast<uint32_t>(s.overwrittenBytes));
  u32(out + 28, static_cast<uint32_t>(s.overwrittenBytes >> 32));
  u32(out + 32, s.internalFree); u32(out + 36, s.psramFree);
}
