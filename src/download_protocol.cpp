#include "download_protocol.h"
#include <stdio.h>
#include <string.h>
namespace DownloadProtocol {
bool decode(const uint8_t* b, size_t n, Request& out) {
  if (!b || n != kRequestSize || b[0] != kProtocolVersion ||
      (b[1] != Info && b[1] != List && b[1] != Stream && b[1] != Ack)) return false;
  out.op = b[1]; out.file = b[2] | (static_cast<uint16_t>(b[3]) << 8);
  out.offset = b[4] | (static_cast<uint32_t>(b[5]) << 8) |
               (static_cast<uint32_t>(b[6]) << 16) | (static_cast<uint32_t>(b[7]) << 24);
  out.maxPayload = b[8] | (static_cast<uint16_t>(b[9]) << 8);
  out.window = b[10]; out.flags = b[11];
  if (out.op == Info) return out.file && out.file <= 9999 && !out.maxPayload && !out.window &&
      ((out.flags == kInfoFingerprint && out.offset < 32) ||
       (out.flags == kInfoDelete && out.offset == 0) ||
       (out.flags == kInfoArchiveMeta && out.offset < kArchiveHeaderBytes));
  if (out.op == List) return out.file <= 9999 && out.offset == 0 && !out.maxPayload && !out.window && !out.flags;
  if (out.op == Stream) {
    const bool psram = out.flags == kStreamPsramSync && out.file <= 0x3fff;
    const bool flash = out.file >= 1 && out.file <= 9999 &&
        (out.flags == 0 || out.flags == kStreamRequireIdentity);
    const bool sourceFlags = psram || flash;
    return sourceFlags && out.maxPayload && out.window && out.window <= kMaxWindow;
  }
  if (out.file > 9999) return false;
  if (out.maxPayload || out.window) return false;
  return out.flags == 0 || out.flags == kAckStart || out.flags == kAckRetry ||
         out.flags == kAckFinish || out.flags == kAckCancel;
}

uint16_t maxPayloadForNotificationMtu(uint16_t mtu) {
  if (mtu <= kResponseHeaderSize + 3) return 0;
  size_t responseLimit = mtu - 3;  // ATT Handle Value Notification header.
  if (responseLimit > kMaxResponseSize) responseLimit = kMaxResponseSize;
  return static_cast<uint16_t>(responseLimit - kResponseHeaderSize);
}

uint32_t crc32(const uint8_t* bytes, size_t length) {
  uint32_t crc = 0xffffffff;
  for (size_t i = 0; i < length; ++i) {
    crc ^= bytes[i];
    for (unsigned bit = 0; bit < 8; ++bit)
      crc = (crc >> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return crc ^ 0xffffffff;
}

bool encodeResponse(uint8_t* out, size_t capacity, size_t& outLength, Result result,
                    const Request& request, uint32_t size, uint32_t crc,
                    const uint8_t* payload, size_t payloadLength) {
  outLength = 0;
  if (!out || payloadLength > kMaxChunkPayload || (payloadLength && !payload) ||
      payloadLength > capacity || capacity - payloadLength < kResponseHeaderSize) return false;
  uint16_t selector = static_cast<uint16_t>((static_cast<uint16_t>(request.op & 0x03) << 14) |
                                            (request.file & 0x3fff));
  memset(out, 0, kResponseHeaderSize + payloadLength);
  out[0] = kProtocolVersion; out[1] = result;
  out[2] = selector; out[3] = selector >> 8;
  for (unsigned i = 0; i < 4; ++i) {
    out[4 + i] = request.offset >> (8 * i);
    out[8 + i] = size >> (8 * i);
    out[12 + i] = crc >> (8 * i);
  }
  if (payloadLength) memcpy(out + kResponseHeaderSize, payload, payloadLength);
  outLength = kResponseHeaderSize + payloadLength;
  return true;
}

bool formatLogFileName(uint16_t id, char* out, size_t capacity) {
  if (!id || id > 9999 || !out || !capacity) return false;
  int n = snprintf(out, capacity, "log_%02u.gzc", static_cast<unsigned>(id));
  return n > 0 && static_cast<size_t>(n) < capacity;
}
bool parseLogFileName(const char* name, uint16_t& id) {
  if (!name) return false;
  unsigned parsed = 0; int consumed = 0;
  if (sscanf(name, "log_%u.gzc%n", &parsed, &consumed) != 1 || name[consumed] != 0 || parsed < 1 || parsed > 9999) return false;
  char canonical[16];
  if (!formatLogFileName(static_cast<uint16_t>(parsed), canonical, sizeof(canonical))) return false;
  if (strcmp(name, canonical)) return false;
  id = static_cast<uint16_t>(parsed);
  return true;
}
}
