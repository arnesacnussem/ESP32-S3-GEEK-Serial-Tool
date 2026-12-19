#include "../src/uart_config.h"
#include <assert.h>
#include <stdio.h>
int main() {
  uint32_t baud = 42;
  const uint8_t standard[] = {0x00, 0xc2, 0x01, 0x00};
  const uint8_t invalid[] = {1, 2, 3, 4};
  assert(decodeUartBaud(standard, 4, baud) && baud == 115200);
  assert(!decodeUartBaud(standard, 3, baud) && baud == 115200);
  assert(!decodeUartBaud(invalid, 4, baud) && baud == 115200);
  assert(supportedUartBaud(921600) && !supportedUartBaud(0));
  puts("uart config tests passed");
}
