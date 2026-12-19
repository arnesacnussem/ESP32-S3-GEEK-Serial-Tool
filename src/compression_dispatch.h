#pragma once
#include <stdint.h>

enum class CompressionDecision { Attempt, Compressed, Backlog, Size, Error };

// The caller holds the capture lock while deciding and reserving the worker.
inline CompressionDecision compressionDispatch(bool ready, bool workerAvailable, bool workerBusy,
                                               bool snapshotActive) {
  if (!ready || !workerAvailable) return CompressionDecision::Error;
  if (workerBusy || snapshotActive) return CompressionDecision::Backlog;
  return CompressionDecision::Attempt;
}

inline CompressionDecision compressionResult(bool error, bool smaller, bool committed) {
  if (error) return CompressionDecision::Error;
  if (!smaller) return CompressionDecision::Size;
  return committed ? CompressionDecision::Compressed : CompressionDecision::Backlog;
}

inline void recordCompressionDecision(CompressionDecision decision, uint32_t& compressed,
                                      uint32_t& backlog, uint32_t& size, uint32_t& error) {
  uint32_t* counter = decision == CompressionDecision::Compressed ? &compressed :
      decision == CompressionDecision::Backlog ? &backlog :
      decision == CompressionDecision::Size ? &size :
      decision == CompressionDecision::Error ? &error : nullptr;
  if (counter && *counter != UINT32_MAX) ++*counter;
}
