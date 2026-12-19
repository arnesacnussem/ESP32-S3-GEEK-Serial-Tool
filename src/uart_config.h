#pragma once
#include <stddef.h>
#include <stdint.h>

inline bool supportedUartBaud(uint32_t baud) {
  switch (baud) {
    case 9600: case 19200: case 38400: case 57600: case 115200:
    case 230400: case 460800: case 921600: return true;
    default: return false;
  }
}

inline bool decodeUartBaud(const uint8_t* data, size_t length, uint32_t& baud) {
  if (length != 4) return false;
  uint32_t value = uint32_t(data[0]) | (uint32_t(data[1]) << 8) |
                   (uint32_t(data[2]) << 16) | (uint32_t(data[3]) << 24);
  if (!supportedUartBaud(value)) return false;
  baud = value;
  return true;
}
