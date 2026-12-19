#include "../src/live_preview.h"
#include <assert.h>
#include <stdint.h>

static uint32_t u32(const uint8_t* p) { return uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16 | uint32_t(p[3]) << 24; }
static uint16_t u16(const uint8_t* p) { return uint16_t(p[0]) | uint16_t(p[1]) << 8; }
int main() {
  LivePreview p; uint8_t out[LivePreview::kMaxResponseSize], input[530];
  for (size_t i = 0; i < sizeof(input); ++i) input[i] = i;
  p.append(input, 1); size_t length = p.read(out, 6); assert(length == LivePreview::kHeaderSize && out[0] == 2);
  p.begin(7); p.append(input, sizeof(input)); length = p.read(out, 6);
  assert(length == LivePreview::kHeaderSize + 6 && out[0] == 0 && u16(out + 1) == 6);
  assert(u32(out + 3) == 7 && u32(out + 7) == 1 && u32(out + 11) == 18);
  for (unsigned i = 0; i < 6; ++i) assert(out[LivePreview::kHeaderSize + i] == i);
  p.append(input, 6);
  for (unsigned i = 0; i < 85; ++i) p.read(out, 6);
  length = p.read(out, 6);
  assert(length == LivePreview::kHeaderSize + 2 && u16(out + 1) == 2 &&
         out[LivePreview::kHeaderSize] == 4 && out[LivePreview::kHeaderSize + 1] == 5);
  length = p.read(out, 6);
  assert(length == LivePreview::kHeaderSize && u16(out + 1) == 0 && u32(out + 7) == 87 && u32(out + 11) == 18);
  p.clear(); length = p.read(out, 6); assert(length == LivePreview::kHeaderSize && out[0] == 2 && u16(out + 1) == 0);
  p.begin(8); length = p.read(out, 6); assert(out[0] == 0 && u16(out + 1) == 0 && u32(out + 3) == 8 && u32(out + 11) == 0);

  p.clear(); p.begin(9); p.append(input, sizeof(input)); length = p.read(out, LivePreview::kMaxPayload);
  assert(length == LivePreview::kMaxResponseSize && u16(out + 1) == LivePreview::kMaxPayload);
  p.begin(10); p.append(input, 8);
  uint32_t session = 10; const uint8_t reset = 1, invalid = 2;
  assert(!p.resetSession(false, &reset, 1, session));
  assert(!p.resetSession(true, &invalid, 1, session));
  assert(session == 10);
  assert(p.resetSession(true, &reset, 1, session) && session == 11);
  p.append(input + 8, 2); length = p.read(out, 6);
  assert(u32(out + 3) == 11 && u16(out + 1) == 2 && out[15] == 8 && out[16] == 9);
  uint8_t largeQueue[2048] = {};
  p.attach(largeQueue, sizeof(largeQueue)); p.begin(13); p.append(input, sizeof(input));
  length = p.read(out, LivePreview::kMaxPayload);
  assert(length == LivePreview::kMaxResponseSize && u16(out + 1) == LivePreview::kMaxPayload);
  assert(out[LivePreview::kHeaderSize] == 0 && out[LivePreview::kHeaderSize + 496] == 240);
  p.clear();
  p.append(input, 8);
  assert(p.resetSession(true, &reset, 1, session, 3) && session == 12);
  p.append(input, 2); assert(p.pendingSkip() == 1);
  const size_t remaining = p.pendingSkip(); p.clear(); p.begin(12, remaining);
  p.append(input + 2, 3); length = p.read(out, 6);
  assert(u32(out + 3) == 12 && u16(out + 1) == 2 && out[15] == 3 && out[16] == 4);
}
