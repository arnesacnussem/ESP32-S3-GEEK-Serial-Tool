#include "../src/ble_status.h"
#include <cassert>
#include <cstdio>

int main() {
  BleStatus s = {1, 4, 115200, 0x12345678, 1572864, 3, 5, 0x102030405ULL, 300000, 400000};
  uint8_t actual[kBleStatusSize];
  encodeBleStatus(s, actual);
  const uint8_t expected[kBleStatusSize] = {
    1,1,0,0, 0x00,0xc2,0x01,0, 0x78,0x56,0x34,0x12, 0,0,0x18,0,
    3,0,0,0, 5,0,0,0, 5,4,3,2, 1,0,0,0, 0xe0,0x93,0x04,0, 0x80,0x1a,0x06,0
  };
  for (size_t i = 0; i < kBleStatusSize; ++i) assert(actual[i] == expected[i]);
  puts("BLE status encoding passed");
}
