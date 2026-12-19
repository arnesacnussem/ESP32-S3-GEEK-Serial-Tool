#include "../src/download_protocol.h"
#include <cassert>
#include <cstring>
int main() {
  using namespace DownloadProtocol;
  Request r{};
  const uint8_t input[] = {4, 2, 0x34, 0x12, 0x78, 0x56, 0x34, 0x12, 0xf4, 0x01, 4, 0};
  assert(decode(input, sizeof(input), r));
  assert(r.op == Stream && r.file == 0x1234 && r.offset == 0x12345678 &&
         r.maxPayload == 500 && r.window == 4 && r.flags == 0);
  assert(!decode(input, 11, r));
  assert(!decode(nullptr, sizeof(input), r));
  const uint8_t badVersion[] = {3, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0};
  const uint8_t badOp[] = {4, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0};
  const uint8_t badWindow[] = {4, 2, 1, 0, 0, 0, 0, 0, 0x10, 0, 5, 0};
  const uint8_t badFlags[] = {4, 3, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0x80};
  const uint8_t ackStart[] = {4, 3, 1, 0, 0, 0, 0, 0, 0, 0, 0, kAckStart};
  const uint8_t fileInfo[] = {4, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, kInfoFingerprint};
  const uint8_t fileInfoChunk[] = {4, 0, 1, 0, 4, 0, 0, 0, 0, 0, 0, kInfoFingerprint};
  const uint8_t fileInfoOutOfRange[] = {4, 0, 1, 0, 32, 0, 0, 0, 0, 0, 0, kInfoFingerprint};
  const uint8_t archiveMeta[] = {4, 0, 1, 0, 48, 0, 0, 0, 0, 0, 0, kInfoArchiveMeta};
  const uint8_t archiveMetaOutOfRange[] = {4, 0, 1, 0, 52, 0, 0, 0, 0, 0, 0, kInfoArchiveMeta};
  const uint8_t deleteFile[] = {4, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, kInfoDelete};
  const uint8_t deleteOffset[] = {4, 0, 2, 0, 1, 0, 0, 0, 0, 0, 0, kInfoDelete};
  const uint8_t psramSync[] = {4, 2, 1, 0, 0, 0, 0, 0, 0xf0, 0x01, 4, kStreamPsramSync};
  const uint8_t badPsramSource[] = {4, 2, 0, 0, 0, 0, 0, 0, 0xf0, 0x01, 4, 0};
  const uint8_t psramAck[] = {4, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, kAckStart};
  assert(!decode(badVersion, sizeof(badVersion), r));
  assert(!decode(badOp, sizeof(badOp), r));
  assert(!decode(badWindow, sizeof(badWindow), r));
  assert(!decode(badFlags, sizeof(badFlags), r));
  assert(decode(ackStart, sizeof(ackStart), r) && r.op == Ack && r.flags == kAckStart);
  assert(decode(fileInfo, sizeof(fileInfo), r) && r.op == Info && r.file == 1 && r.flags == kInfoFingerprint);
  assert(decode(fileInfoChunk, sizeof(fileInfoChunk), r) && r.op == Info && r.file == 1 && r.offset == 4);
  assert(!decode(fileInfoOutOfRange, sizeof(fileInfoOutOfRange), r));
  assert(decode(archiveMeta, sizeof(archiveMeta), r) && r.flags == kInfoArchiveMeta && r.offset == 48);
  assert(!decode(archiveMetaOutOfRange, sizeof(archiveMetaOutOfRange), r));
  assert(decode(deleteFile, sizeof(deleteFile), r) && r.op == Info && r.file == 2 && r.flags == kInfoDelete);
  assert(!decode(deleteOffset, sizeof(deleteOffset), r));
  assert(decode(psramSync, sizeof(psramSync), r) && r.op == Stream && r.file == 1 && r.flags == kStreamPsramSync);
  Request duplicate = r; assert(samePsramRequest(r, duplicate));
  ++duplicate.offset; assert(!samePsramRequest(r, duplicate)); duplicate = r;
  ++duplicate.file; assert(!samePsramRequest(r, duplicate)); duplicate = r;
  --duplicate.maxPayload; assert(!samePsramRequest(r, duplicate)); duplicate = r;
  --duplicate.window; assert(!samePsramRequest(r, duplicate)); duplicate = r;
  duplicate.flags = kStreamRequireIdentity; assert(!samePsramRequest(r, duplicate));
  assert(!decode(badPsramSource, sizeof(badPsramSource), r));
  assert(decode(psramAck, sizeof(psramAck), r) && r.op == Ack && r.file == 0 && r.flags == kAckStart);
  assert(decode(input, sizeof(input), r));
  assert(maxPayloadForNotificationMtu(23) == 4);
  assert(maxPayloadForNotificationMtu(185) == 166);
  assert(maxPayloadForNotificationMtu(517) == 496);
  assert(maxPayloadForNotificationMtu(19) == 0);
  char name[16]; uint16_t id = 0;
  assert(formatLogFileName(1, name, sizeof(name)) && !strcmp(name, "log_01.gzc"));
  assert(formatLogFileName(9999, name, sizeof(name)) && !strcmp(name, "log_9999.gzc"));
  assert(!formatLogFileName(0, name, sizeof(name)));
  assert(parseLogFileName("log_01.gzc", id) && id == 1);
  assert(parseLogFileName("log_9999.gzc", id) && id == 9999);
  assert(!parseLogFileName("boot_01.txt", id));
  assert(!parseLogFileName("log_1.gzc", id));
  assert(!parseLogFileName("log_10000.gzc", id));
  assert(!parseLogFileName("log_01.txt", id));
  assert(crc32(reinterpret_cast<const uint8_t*>("123456789"), 9) == 0xcbf43926);
  uint8_t out[kMaxResponseSize]; size_t outLength = 0;
  assert(encodeResponse(out, sizeof(out), outLength, Ok, r, 17, 0xcbf43926,
                        reinterpret_cast<const uint8_t*>("hello"), 5));
  assert(outLength == kResponseHeaderSize + 5);
  assert(out[0] == kProtocolVersion && out[1] == Ok);
  assert(out[2] == 0x34 && out[3] == 0x92);  // op=Stream in selector high bits, file=0x1234
  assert(out[4] == 0x78 && out[7] == 0x12 && out[8] == 17);
  assert(out[12] == 0x26 && out[13] == 0x39 && out[14] == 0xf4 && out[15] == 0xcb);
  assert(!memcmp(out + kResponseHeaderSize, "hello", 5));
  assert(encodeResponse(out, sizeof(out), outLength, SnapshotChanged, r, 0, 0, nullptr, 0));
  assert(outLength == kResponseHeaderSize && out[1] == 13);
  assert(!encodeResponse(out, sizeof(out), outLength, Ok, r, 17, 0,
                         reinterpret_cast<const uint8_t*>("too long"), kMaxChunkPayload + 1));
}
