#include "psram_snapshot.h"

PsramSnapshot::Result PsramSnapshot::translate(CaptureBlocks::BlockRing::Result result) {
  using R = CaptureBlocks::BlockRing::Result;
  switch (result) {
    case R::Ok: return Result::Ok;
    case R::End: return Result::End;
    case R::Invalidated: return Result::Invalidated;
    case R::InvalidArgument: return Result::InvalidArgument;
    case R::CounterExhausted: return Result::CounterExhausted;
    case R::Gap: return Result::Gap;
  }
  return Result::InvalidArgument;
}

PsramSnapshot::Result PsramSnapshot::appendBlock(uint64_t rawOffset, uint32_t rawLength,
    uint8_t codec, uint32_t rawCrc32, const uint8_t* encoded, size_t encodedLength) {
  return translate(ring_.append(rawOffset, rawLength, codec, rawCrc32, encoded, encodedLength));
}

PsramSnapshot::Result PsramSnapshot::appendGap(uint64_t rawOffset, uint32_t missingBytes) {
  return translate(ring_.appendGap(rawOffset, missingBytes));
}

PsramSnapshot::Result PsramSnapshot::clear() { return translate(ring_.clear()); }

PsramSnapshot::Result PsramSnapshot::info(Info& out) const {
  CaptureBlocks::BlockRing::Info info{};
  const auto result = ring_.info(info);
  if (result != CaptureBlocks::BlockRing::Result::Ok) return translate(result);
  out.dropped = info.droppedRawBytes; out.generation = info.generation;
  out.oldestOffset = info.oldestOffset; out.writeOffset = info.writeOffset;
  out.length = static_cast<size_t>(info.writeOffset - info.oldestOffset);
  out.capacity = info.payloadCapacity; out.rawDataBytes = info.rawDataBytes;
  out.storedPayloadBytes = info.storedPayloadBytes;
  out.blockCount = info.blockCount; out.gapCount = info.gapCount;
  return Result::Ok;
}

PsramSnapshot::Result PsramSnapshot::begin(Snapshot& snapshot) const {
  Info current{};
  const Result status = info(current);
  if (status != Result::Ok) return status;
  return beginFrom(snapshot, current.oldestOffset);
}

PsramSnapshot::Result PsramSnapshot::beginFrom(Snapshot& snapshot, uint64_t rawCursor,
                                               void (*yieldLock)(void*), void* yieldContext) const {
  CaptureBlocks::BlockRing::Snapshot ringSnapshot{};
  const auto result = ring_.begin(ringSnapshot, rawCursor, yieldLock, yieldContext);
  if (result != CaptureBlocks::BlockRing::Result::Ok) return translate(result);
  CaptureBlocks::BlockRing::Info current{};
  if (ring_.info(current) != CaptureBlocks::BlockRing::Result::Ok) return Result::CounterExhausted;
  snapshot = {};
  snapshot.dropped = current.droppedRawBytes;
  snapshot.generation = current.generation;
  snapshot.startOffset = ringSnapshot.rawStart;
  snapshot.endOffset = ringSnapshot.rawEnd;
  snapshot.length = ringSnapshot.encodedSize;
  snapshot.rawDataBytes = ringSnapshot.rawDataBytes;
  snapshot.rawCrc32 = ringSnapshot.rawCrc32;
  snapshot.blockCount = ringSnapshot.blockCount;
  snapshot.flags = ringSnapshot.flags;
  snapshot.ringSnapshot = ringSnapshot;
  snapshot.owner = this;
  return Result::Ok;
}

PsramSnapshot::Result PsramSnapshot::read(const Snapshot& snapshot, size_t encodedOffset,
    uint8_t* out, size_t requested, size_t& copied) const {
  copied = 0;
  if (snapshot.owner != this || encodedOffset > snapshot.length || (requested && !out))
    return Result::InvalidArgument;
  return translate(ring_.read(snapshot.ringSnapshot, encodedOffset, out, requested, copied));
}
