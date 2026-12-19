#pragma once
#include <stdint.h>

// Only cancel a rate not yet applied; an applied rate must finish persistence.
inline void cancelPendingBaud(uint32_t& requested, uint8_t& result) {
  if (requested) { requested = 0; result = 6; }
}

inline const char* saveRejection(bool pairing, bool busy, bool hasData, bool fsReady, bool rxActive) {
  if (pairing) return "PAIRING - SAVE CANCELED";
  if (busy) return "SAVE BUSY";
  if (!hasData) return "NO DATA TO SAVE";
  if (!fsReady) return "FILESYSTEM NOT MOUNTED";
  if (rxActive) return "WAIT FOR UART IDLE";
  return nullptr;
}
