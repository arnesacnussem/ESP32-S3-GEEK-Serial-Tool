#include "../src/snapshot_transaction.h"
#include <assert.h>
#include <string.h>

int main() {
  SnapshotTransaction t; uint32_t token, old; uint8_t out[20];
  uint8_t one[10] = {1, 1, 1, 0, 0, 0, 0, 0, 0, 0};
  uint8_t two[10] = {1, 2, 2, 0, 0, 0, 0, 0, 0, 0};
  assert(!t.start(1, one, 10, token));
  t.authorize(1);
  assert(!t.start(2, two, 10, token)); t.read(out); assert(out[0] == 0);
  assert(t.start(1, one, 10, token));
  t.read(out); assert(out[1] == 6 && out[4] == 1);
  assert(!t.start(1, one, 10, old));
  assert(!t.start(2, two, 10, old)); t.read(out); assert(out[1] == 6 && out[4] == 1);
  assert(!t.start(1, two, 10, old)); t.read(out); assert(out[1] == 6 && out[4] == 2);
  t.busy(token);
  assert(t.start(1, one, 10, token));
  uint8_t done[20] = {1, 1, 1, 0, 1};
  t.finish(token, one, done);
  assert(!t.start(1, one, 10, old)); t.read(out); assert(out[1] == 1 && out[4] == 1);
  uint8_t altered[10]; memcpy(altered, one, 10); altered[6] = 1;
  assert(!t.start(1, altered, 10, old)); t.read(out); assert(out[1] == 3);
  assert(t.start(1, two, 10, token));
  assert(!t.start(1, one, 10, old)); t.read(out); assert(out[1] == 3 && out[4] == 1);
  t.reset(); t.finish(token, two, done); t.read(out); assert(out[0] == 0);
  assert(!t.start(1, one, 10, token));
  t.authorize(2);
  assert(!t.start(1, one, 10, token));
  assert(t.start(2, one, 10, token));
  assert(!t.start(2, one, 3, old)); t.read(out); assert(out[1] == 3);
}
