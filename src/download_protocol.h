#pragma once
#include <stddef.h>
#include <stdint.h>

namespace DownloadProtocol {
constexpr uint8_t kProtocolVersion = 4;
constexpr size_t kRequestSize = 12;
constexpr size_t kResponseHeaderSize = 16;
constexpr size_t kMaxResponseSize = 512;
constexpr size_t kMaxChunkPayload = kMaxResponseSize - kResponseHeaderSize;
constexpr uint8_t kMaxWindow = 4;
constexpr uint8_t kAckStart = 0x01;
constexpr uint8_t kAckRetry = 0x02;
constexpr uint8_t kAckFinish = 0x04;
constexpr uint8_t kAckCancel = 0x08;
constexpr uint8_t kInfoFingerprint = 0x01;
constexpr uint8_t kInfoDelete = 0x02;
constexpr uint8_t kInfoArchiveMeta = 0x04;
constexpr uint32_t kArchiveHeaderBytes = 52;
constexpr uint8_t kStreamRequireIdentity = 0x01;
constexpr uint8_t kStreamPsramSync = 0x02;

enum Op : uint8_t { Info = 0, List = 1, Stream = 2, Ack = 3 };
enum Result : uint8_t {
  Pending = 0, Ok = 1, End = 2, Invalid = 3, Denied = 4, Busy = 5, Io = 6,
  Ready = 7, FileInfo = 8, Deleted = 9, NotFound = 10, IdentityChanged = 11, Gap = 12,
  SnapshotChanged = 13
};
struct Request {
  uint8_t op = 0;
  uint16_t file = 0;
  uint32_t offset = 0;
  uint16_t maxPayload = 0;
  uint8_t window = 0;
  uint8_t flags = 0;
};
inline bool samePsramRequest(const Request& a, const Request& b) {
  return a.op == Stream && b.op == Stream && a.flags == kStreamPsramSync && b.flags == a.flags &&
      a.file == b.file && a.offset == b.offset && a.maxPayload == b.maxPayload && a.window == b.window;
}
bool decode(const uint8_t* bytes, size_t length, Request& out);
uint16_t maxPayloadForNotificationMtu(uint16_t mtu);
uint32_t crc32(const uint8_t* bytes, size_t length);
bool encodeResponse(uint8_t* out, size_t capacity, size_t& outLength, Result result,
                    const Request& request, uint32_t size, uint32_t crc,
                    const uint8_t* payload, size_t payloadLength);
bool formatLogFileName(uint16_t id, char* out, size_t capacity);
bool parseLogFileName(const char* name, uint16_t& id);
}
