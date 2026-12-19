#include "../src/capture_actions.h"
#include <assert.h>
#include <string.h>
int main() {
  uint32_t pending = 115200; uint8_t result = 1;
  cancelPendingBaud(pending, result); assert(!pending && result == 6);
  result = 1; cancelPendingBaud(pending, result); assert(result == 1);
  assert(!saveRejection(false, false, true, true, false));
  assert(!strcmp(saveRejection(false, false, true, true, true), "WAIT FOR UART IDLE"));
  assert(!strcmp(saveRejection(false, false, false, true, false), "NO DATA TO SAVE"));
  assert(!strcmp(saveRejection(false, false, true, false, false), "FILESYSTEM NOT MOUNTED"));
  assert(!strcmp(saveRejection(false, true, true, true, false), "SAVE BUSY"));
  assert(!strcmp(saveRejection(true, true, true, true, true), "PAIRING - SAVE CANCELED"));
}
