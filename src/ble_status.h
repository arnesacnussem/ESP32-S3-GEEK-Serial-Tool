#pragma once
#include <stddef.h>
#include <stdint.h>

struct BleStatus {
  uint8_t mode; // 0 waiting, 1 capturing, 2 saving, 3 USB export, 4 error
  uint8_t stage; // Reserved in v1; retained for wire compatibility and encoded as 0.
  uint32_t baud;
  uint32_t bufferUsed;
  uint32_t bufferCapacity;
  uint32_t fifoEvents;
  uint32_t driverEvents;
  uint64_t overwrittenBytes;
  uint32_t internalFree;
  uint32_t psramFree;
};

// Fixed versioned encoding. No credentials, device identifiers or log contents.
constexpr size_t kBleStatusSize = 40;
void encodeBleStatus(const BleStatus& status, uint8_t out[kBleStatusSize]);
