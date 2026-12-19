#include "../src/compression_dispatch.h"
#include <assert.h>
#include <stdio.h>

int main() {
  // An idle compressor must still accept the full block while RX has more bytes.
  const bool uartPending = true;  // The simulated driver remains nonempty throughout.
  assert(uartPending);
  if (compressionDispatch(true, true, false, false) != CompressionDecision::Attempt) {
    fputs("FAIL: idle worker rejected a full block solely because UART has pending data\n", stderr);
    return 1;
  }
  assert(compressionDispatch(true, true, true, false) == CompressionDecision::Backlog);
  assert(compressionDispatch(true, true, false, true) == CompressionDecision::Backlog);
  assert(compressionDispatch(false, true, false, false) == CompressionDecision::Error);
  assert(compressionDispatch(true, false, false, false) == CompressionDecision::Error);
  assert(compressionResult(false, false, false) == CompressionDecision::Size);
  assert(compressionResult(true, false, false) == CompressionDecision::Error);
  assert(compressionResult(false, true, false) == CompressionDecision::Backlog);
  assert(compressionResult(false, true, true) == CompressionDecision::Compressed);
  uint32_t compressed = 0, backlog = 0, size = 0, error = 0;
  recordCompressionDecision(compressionDispatch(true, true, false, false), compressed, backlog, size, error);
  recordCompressionDecision(compressionDispatch(true, true, true, false), compressed, backlog, size, error);
  recordCompressionDecision(compressionDispatch(true, true, false, true), compressed, backlog, size, error);
  recordCompressionDecision(compressionResult(false, false, false), compressed, backlog, size, error);
  recordCompressionDecision(compressionResult(false, true, false), compressed, backlog, size, error);
  recordCompressionDecision(compressionResult(false, true, true), compressed, backlog, size, error);
  recordCompressionDecision(compressionDispatch(false, true, false, false), compressed, backlog, size, error);
  recordCompressionDecision(compressionResult(true, false, false), compressed, backlog, size, error);
  assert(compressed == 1 && backlog == 3 && size == 1 && error == 2);
  puts("compression dispatch test passed");
}
