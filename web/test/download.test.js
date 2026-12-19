import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient, crc32, logFileName, rawLogFileName, sha256Hex } from '../download.js';
import { encodeArchiveHeader, encodeBlockHeader, ARCHIVE_HEADER_SIZE, BLOCK_HEADER_SIZE, CODEC_RAW } from '../block-archive.js';
import { createGattGate } from '../live-preview.js';
import { startStatusPolling } from '../device-view-state.js';

const VERSION = 4, HEADER = 16, MAX_CHUNK = 496;
const OP_INFO = 0, OP_LIST = 1, OP_STREAM = 2, OP_ACK = 3;
const ACK_START = 1, ACK_RETRY = 2, ACK_FINISH = 4, ACK_CANCEL = 8;
const INFO_FINGERPRINT = 1, INFO_DELETE = 2, INFO_ARCHIVE_META = 4;
const STREAM_REQUIRE_IDENTITY = 1, STREAM_PSRAM_SYNC = 2;
const RESULT_FILE_INFO = 8, RESULT_DELETED = 9, RESULT_IDENTITY_CHANGED = 11;

function decodeRequest(view) {
  return { version: view.getUint8(0), op: view.getUint8(1), file: view.getUint16(2, true),
    offset: view.getUint32(4, true), maxPayload: view.getUint16(8, true),
    window: view.getUint8(10), flags: view.getUint8(11) };
}

function responseFrame(op, file, result, offset, size, data = new Uint8Array(), checksum = crc32(data)) {
  const out = new Uint8Array(HEADER + data.length), v = new DataView(out.buffer);
  v.setUint8(0, VERSION); v.setUint8(1, result); v.setUint16(2, (op << 14) | file, true);
  v.setUint32(4, offset, true); v.setUint32(8, size, true); v.setUint32(12, checksum, true);
  out.set(data, HEADER); return out;
}

const bytesFromHex = value => Uint8Array.from(value.match(/.{2}/g) || [], byte => parseInt(byte, 16));

function rawArchive(raw, rawStart = 0n, flags = 0) {
  const blocks = [];
  for (let offset = 0; offset < raw.length; offset += 4096) {
    const data = raw.slice(offset, Math.min(offset + 4096, raw.length));
    blocks.push({ codec: CODEC_RAW, rawOffset: rawStart + BigInt(offset), rawSize: data.length,
      storedSize: data.length, rawCrc32: crc32(data), header: null, data });
  }
  const bodySize = blocks.reduce((n, block) => n + BLOCK_HEADER_SIZE + block.data.length, 0);
  for (const block of blocks) block.header = encodeBlockHeader(block);
  const archive = { rawStart, rawEnd: rawStart + BigInt(raw.length), rawDataBytes: BigInt(raw.length),
    rawCrc32: crc32(raw), blockCount: blocks.length, bodySize, flags };
  const header = encodeArchiveHeader(archive);
  const bytes = new Uint8Array(ARCHIVE_HEADER_SIZE + bodySize);
  bytes.set(header); let cursor = ARCHIVE_HEADER_SIZE;
  for (const block of blocks) {
    bytes.set(block.header, cursor); cursor += block.header.length;
    bytes.set(block.data, cursor); cursor += block.data.length;
  }
  return { bytes, header, archive, raw: raw.slice() };
}

function listPayload(id, archive) {
  const data = new Uint8Array(16), view = new DataView(data.buffer);
  view.setUint16(0, id, true); view.setUint32(2, Number(archive.archive.rawEnd - archive.archive.rawStart), true);
  view.setUint32(6, Number(archive.archive.rawDataBytes), true); view.setUint32(10, archive.archive.blockCount, true);
  view.setUint16(14, archive.archive.flags, true); return data;
}

function mock(rawBytes, options = {}) {
  const fileArchive = rawArchive(rawBytes, options.fileRawStart ?? 0n, options.archiveFlags ?? 0);
  if (options.corruptArchiveHeader) fileArchive.bytes[12] ^= 1;
  const requests = [], listeners = new Set();
  const dropped = new Set(), corrupted = new Set();
  let subscribed = false, active = true, stream = null;
  const control = { async writeValueWithResponse(view) {
    if (!active) throw new Error('disconnected');
    if (!subscribed) throw new Error('not subscribed');
    if (options.unauthorized) throw new Error('Insufficient Authentication');
    const r = decodeRequest(view); requests.push(r);
    if (r.version !== VERSION) throw new Error('protocol version');
    if (r.op === OP_INFO && r.flags === INFO_FINGERPRINT) {
      const fingerprint = options.infoFingerprint || await sha256Hex(fileArchive.bytes);
      const digest = bytesFromHex(fingerprint), chunkLimit = options.infoChunkSize ?? digest.length;
      const data = digest.slice(r.offset, Math.min(r.offset + chunkLimit, digest.length));
      emit(responseFrame(OP_INFO, r.file, RESULT_FILE_INFO, r.offset,
        fileArchive.bytes.length + (options.badMetaSize ? 1 : 0), data,
        options.badInfoCrc ? crc32(data) ^ 1 : undefined));
      return;
    }
    if (r.op === OP_INFO && r.flags === INFO_ARCHIVE_META) {
      const source = fileArchive.bytes.subarray(0, ARCHIVE_HEADER_SIZE);
      const chunkLimit = options.infoChunkSize ?? MAX_CHUNK;
      const data = source.slice(r.offset, Math.min(r.offset + chunkLimit, source.length));
      emit(responseFrame(OP_INFO, r.file, RESULT_FILE_INFO, r.offset, fileArchive.bytes.length, data,
        options.badMetaCrc ? crc32(data) ^ 1 : undefined));
      return;
    }
    if (r.op === OP_INFO && r.flags === INFO_DELETE) {
      emit(responseFrame(OP_INFO, r.file, RESULT_DELETED, 0, 0)); return;
    }
    if (r.op === OP_LIST) {
      const data = r.file === 0 ? listPayload(7, fileArchive) : new Uint8Array();
      const checksum = data.length && options.badListCrc ? crc32(data) ^ 1 : undefined;
      emit(responseFrame(OP_LIST, r.file, data.length ? 1 : 2, 0,
        data.length ? fileArchive.bytes.length + (options.badListSize ? 1 : 0) : 0, data, checksum));
      return;
    }
    if (r.op === OP_STREAM && r.flags === STREAM_REQUIRE_IDENTITY) {
      if (options.identityMismatch) {
        emit(responseFrame(OP_STREAM, r.file, RESULT_IDENTITY_CHANGED, r.offset, fileArchive.bytes.length)); return;
      }
      beginStream({ requestFile: r.file, requestOffset: r.offset, streamFile: r.file,
        streamOffset: r.offset, archive: fileArchive, chunkSize: r.maxPayload });
      return;
    }
    if (r.op === OP_STREAM && r.flags === STREAM_PSRAM_SYNC) {
      const rootStart = options.syncDataStart ?? 1000n;
      const rootEnd = rootStart + BigInt(rawBytes.length);
      const absoluteCursor = (BigInt(r.file) << 32n) | BigInt(r.offset);
      if (absoluteCursor < rootStart || absoluteCursor > rootEnd) throw new Error('mock PSRAM cursor outside ring');
      const tail = rawBytes.slice(Number(absoluteCursor - rootStart));
      const archive = rawArchive(tail, absoluteCursor);
      beginStream({ requestFile: r.file, requestOffset: r.offset, streamFile: 0,
        streamOffset: 0, archive, chunkSize: r.maxPayload,
        bootId: options.syncBootId ?? 0x1122334455667788n,
        generation: options.syncGeneration ?? 4n,
        rootStart, rootEnd, absoluteCursor });
      return;
    }
    if (r.op !== OP_ACK || !stream || r.file !== stream.file) throw new Error('invalid command');
    if (r.flags === ACK_START) {
      stream.ready = true; sendWindow(); return;
    }
    if (r.flags === ACK_CANCEL || r.flags === ACK_FINISH) { stream = null; return; }
    if (r.flags === ACK_RETRY) {
      stream.acked = r.offset; stream.next = r.offset; stream.end = r.offset; sendWindow(); return;
    }
    stream.acked = r.offset; sendWindow();
  } };

  function beginStream({ requestFile, requestOffset, streamFile, streamOffset, archive, chunkSize,
    bootId = 0n, generation = 0n, rootStart = 0n, rootEnd = 0n, absoluteCursor = 0n }) {
    const encoded = archive.bytes;
    const acceptedChunk = Math.min(chunkSize, options.payloadLimit ?? MAX_CHUNK);
    stream = { file: streamFile, requestFile, requestOffset, bytes: encoded, size: encoded.length,
      start: streamOffset, acked: streamOffset, next: streamOffset, end: streamOffset,
      chunkSize: acceptedChunk, window: Math.min(decodeRequest(requestView).window, 4), ready: false,
      bootId, generation, rootStart, rootEnd, absoluteCursor, archive };
    const ready = Uint8Array.of(acceptedChunk & 255, acceptedChunk >> 8, stream.window);
    const checksum = options.badReadyCrc ? crc32(ready) ^ 1 : undefined;
    emit(responseFrame(OP_STREAM, requestFile, 7, requestOffset,
      encoded.length + (options.badReadySize ? 1 : 0), ready, checksum));
  }

  const response = {
    async startNotifications() {
      if (options.subscriptionError) throw new Error('subscription denied');
      subscribed = true; return response;
    },
    addEventListener(name, listener) { if (name === 'characteristicvaluechanged') listeners.add(listener); },
    removeEventListener(name, listener) { if (name === 'characteristicvaluechanged') listeners.delete(listener); },
  };
  function emit(bytesFrame) {
    queueMicrotask(() => {
      if (!subscribed) return;
      const copy = bytesFrame.slice(), event = { target: { value: new DataView(copy.buffer) } };
      for (const listener of listeners) listener(event);
      if (options.disconnectOnNotify) active = false;
    });
  }
  function sendWindow() {
    if (!stream || !stream.ready) return;
    if (stream.acked === stream.size) {
      emit(responseFrame(OP_STREAM, stream.file, 2, stream.size,
        stream.size + (options.badEofSize ? 1 : 0)));
      return;
    }
    const frames = [];
    for (let i = 0; i < stream.window && stream.next < stream.size; ++i) {
      const offset = stream.next;
      if (options.streamGapAt === offset) {
        stream.next = stream.size;
        emit(responseFrame(OP_STREAM, stream.file, 12, offset, stream.size));
        return;
      }
      if (options.streamChangedAt === offset) {
        stream.next = stream.size;
        emit(responseFrame(OP_STREAM, stream.file, 13, offset, stream.size));
        return;
      }
      const data = stream.bytes.slice(offset, Math.min(offset + stream.chunkSize, stream.size));
      stream.next += data.length;
      let checksum = crc32(data);
      if (options.corruptOnceAt === offset && !corrupted.has(offset)) { checksum ^= 1; corrupted.add(offset); }
      const frame = responseFrame(OP_STREAM, stream.file, 1, offset,
        stream.size + (options.badDataSize ? 1 : 0), data, checksum);
      if (options.dropOnceAt === offset && !dropped.has(offset)) { dropped.add(offset); continue; }
      frames.push(frame); if (options.duplicateAt === offset) frames.push(frame);
    }
    stream.end = stream.next;
    if (options.reverseWindow) frames.reverse();
    frames.forEach(emit);
  }
  let requestView;
  const originalWrite = control.writeValueWithResponse;
  control.writeValueWithResponse = async view => {
    requestView = view;
    if (decodeRequest(view).op === OP_STREAM) options.onStreamStart?.();
    if (options.writeDelayMs) await new Promise(resolve => setTimeout(resolve, options.writeDelayMs));
    await originalWrite(view);
  };

  const syncStatus = async () => stream?.file === 0 ? ({
    bootId: stream.bootId, generation: stream.generation,
    oldestOffset: options.syncCurrentOldestOffset ?? stream.rootStart,
    writeOffset: stream.rootEnd, encodedCapacity: 1536 * 1024, captureEnabled: true,
    pausedRxBytes: options.syncPausedRxBytes ?? 0n, syncSnapshotActive: !options.syncSnapshotInactive,
    activeSnapshotStart: options.syncActiveStart ?? stream.absoluteCursor,
    activeSnapshotEnd: stream.rootEnd, activeSnapshotGeneration: stream.generation,
  }) : null;
  return { client: createClient(control, response, () => active, async () => {},
    { notificationTimeoutMs: options.timeoutMs ?? 20, maxRetries: options.maxRetries ?? 3, gate: options.gate,
      readSyncInfo: syncStatus }), requests };
}

test('status reads and foreground GATT work proceed during a long download', async () => {
  const gate = createGattGate();
  const raw = new Uint8Array(8192).fill(71);
  let reads = 0, foreground = false, transferActive = false;
  const { client } = mock(raw, { gate, timeoutMs: 1000, payloadLimit: 64, writeDelayMs: 15,
    onStreamStart: () => { transferActive = true; } });
  const stop = startStatusPolling({ gate, read: async () => { if (transferActive) reads++; } });
  const result = await downloadFromDevice(client, raw, { onWindow: async () => {
    if (foreground) return;
    await gate(async () => { foreground = true; });
  } });
  stop();
  assert.deepEqual(result, raw);
  assert.equal(foreground, true);
  assert.ok(reads >= 3, `expected status reads during transfer, got ${reads}`);
});

test('IEEE CRC32 standard vector and archive file names', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(logFileName(1), 'log_01.gzc'); assert.equal(logFileName(123), 'log_123.gzc');
  assert.equal(rawLogFileName(1), 'log_01.txt');
});

async function downloadFromDevice(client, raw, options = {}) {
  const info = await client.fileInfo(7), chunks = [];
  await client.download(info, { ...options, fingerprint: info.fingerprint,
    onWindow: async window => { chunks.push(...window.chunks); await options.onWindow?.(window); } });
  const out = new Uint8Array(info.rawSize);
  let cursor = 0;
  for (const chunk of chunks.sort((a, b) => a.offset - b.offset)) {
    assert.equal(chunk.offset, cursor); out.set(chunk.bytes, cursor); cursor += chunk.bytes.length;
  }
  assert.equal(cursor, raw.length);
  return out;
}

test('file info returns encoded identity, verified archive metadata, and delete targets only the requested ID', async () => {
  const raw = Uint8Array.of(1, 2, 3, 4), { client, requests } = mock(raw, { infoChunkSize: 4 });
  const info = await client.fileInfo(7);
  assert.equal(info.id, 7); assert.equal(info.rawSize, raw.length); assert.equal(info.rawDataBytes, raw.length);
  assert.equal(info.blockCount, 1); assert.equal(info.encodedSize, ARCHIVE_HEADER_SIZE + BLOCK_HEADER_SIZE + raw.length);
  assert.equal(info.fingerprint, await sha256Hex(rawArchive(raw).bytes));
  assert.deepEqual(requests.filter(r => r.op === OP_INFO && r.flags === INFO_FINGERPRINT).map(r => r.offset),
    [0, 4, 8, 12, 16, 20, 24, 28]);
  assert.equal(requests.some(r => r.op === OP_INFO && r.flags === INFO_ARCHIVE_META), true);
  assert.equal(await client.deleteFile(7), true);
  assert.deepEqual(requests.filter(r => r.op === OP_INFO && r.flags === INFO_DELETE).map(r => [r.file, r.offset]), [[7, 0]]);
});

test('subscribed notify stream lists and decodes a bounded archive with CRC and identity', async () => {
  const raw = Uint8Array.from({ length: 1025 }, (_, i) => i % 251), { client, requests } = mock(raw, { payloadLimit: 167 });
  const listed = await client.listFiles();
  assert.equal(listed[0].id, 7); assert.equal(listed[0].size, raw.length); assert.match(listed[0].name, /\.gzc$/);
  assert.deepEqual(await downloadFromDevice(client, raw), raw);
  assert(requests.every(r => r.version === VERSION));
  assert(requests.filter(r => r.op === OP_STREAM).every(r => r.maxPayload === MAX_CHUNK && r.window === 4 && r.flags === STREAM_REQUIRE_IDENTITY));
  assert(requests.some(r => r.op === OP_ACK && r.flags === ACK_START));
  assert(requests.some(r => r.op === OP_ACK && r.flags === ACK_FINISH));
});

test('MTU 517 uses the bounded notification payload limit', async () => {
  const raw = Uint8Array.from({ length: 1025 }, (_, i) => i % 251);
  assert.deepEqual(await downloadFromDevice(mock(raw, { payloadLimit: 496 }).client, raw), raw);
});

test('small negotiated MTU uses the server-advertised 4-byte payload', async () => {
  const raw = Uint8Array.from({ length: 17 }, (_, i) => i + 1);
  assert.deepEqual(await downloadFromDevice(mock(raw, { payloadLimit: 4 }).client, raw), raw);
});

test('CRC failure retries the same contiguous encoded offset', async () => {
  const raw = Uint8Array.from({ length: 1200 }, (_, i) => i % 251), { client, requests } = mock(raw, { corruptOnceAt: 0 });
  assert.deepEqual(await downloadFromDevice(client, raw), raw);
  assert(requests.some(r => r.op === OP_ACK && r.flags === ACK_RETRY && r.offset === 0));
});

test('a dropped encoded frame is retransmitted and duplicate frames are ignored', async () => {
  const raw = Uint8Array.from({ length: 1400 }, (_, i) => i % 253), { client, requests } = mock(raw, { dropOnceAt: 0, duplicateAt: 496 });
  assert.deepEqual(await downloadFromDevice(client, raw), raw);
  assert(requests.some(r => r.op === OP_ACK && r.flags === ACK_RETRY && r.offset === 0));
});

test('out-of-order notifications trigger offset retry without accepting gaps', async () => {
  const raw = Uint8Array.from({ length: 1200 }, (_, i) => i % 239), { client, requests } = mock(raw, { reverseWindow: true });
  assert.deepEqual(await downloadFromDevice(client, raw), raw);
  assert(requests.some(r => r.op === OP_ACK && r.flags === ACK_RETRY));
});

test('empty file still verifies archive header, EOF, and finish confirmation', async () => {
  const raw = new Uint8Array(), { client, requests } = mock(raw);
  assert.equal((await downloadFromDevice(client, raw)).length, 0);
  assert(requests.some(r => r.op === OP_ACK && r.flags === ACK_FINISH));
});

test('authorization and notification subscription are mandatory', async () => {
  await assert.rejects(mock(new Uint8Array(10), { unauthorized: true }).client.listFiles(), /Insufficient Authentication/);
  await assert.rejects(mock(new Uint8Array(10), { subscriptionError: true }).client.listFiles(), /subscription denied/);
});

test('identity mismatch refuses a partial prefix and requires a fresh read', async () => {
  const raw = Uint8Array.from({ length: 8192 }, (_, i) => i % 253), { client } = mock(raw, { identityMismatch: true });
  const info = await client.fileInfo(7), prefix = raw.slice(0, 64);
  await assert.rejects(client.download(info, { fingerprint: info.fingerprint }), /身份发生变化/);
});

test('resume starts only at an acknowledged encoded block boundary and persists raw blocks before ACK', async () => {
  const raw = Uint8Array.from({ length: 9000 }, (_, i) => i % 251), { client, requests } = mock(raw);
  const info = await client.fileInfo(7), prefix = raw.slice(0, 4096), persisted = [];
  const transportOffset = ARCHIVE_HEADER_SIZE + BLOCK_HEADER_SIZE + 4096;
  const result = await client.download(info, { startOffset: prefix.length, transportOffset,
    prefix, prefixBlocks: 1, fingerprint: info.fingerprint,
    onWindow: async window => persisted.push({ ...window, chunks: [...window.chunks] }) });
  assert.equal(result.rawSize, raw.length);
  const suffix = new Uint8Array(raw.length - prefix.length); let cursor = 0;
  for (const chunk of persisted.flatMap(item => item.chunks).sort((a, b) => a.offset - b.offset)) {
    assert.equal(chunk.offset, prefix.length + cursor); suffix.set(chunk.bytes, cursor); cursor += chunk.bytes.length;
  }
  assert.deepEqual(new Uint8Array([...prefix, ...suffix]), raw);
  assert.equal(requests.find(r => r.op === OP_STREAM).offset, transportOffset);
  assert.equal(persisted[0].offset, prefix.length);
  assert.equal(persisted.at(-1).endOffset, raw.length);
});

test('PSRAM sync starts at an absolute cursor, verifies the block archive, and ACKs contiguous raw chunks', async () => {
  const raw = Uint8Array.from({ length: 700 }, (_, i) => i % 251);
  const info = { bootId: 0x1122334455667788n, generation: 4n, oldestOffset: 1000n, writeOffset: 1700n,
    encodedCapacity: 1536 * 1024, captureEnabled: true, pausedRxBytes: 0n,
    rawReceivedOffset: 1700n, pendingRawBytes: 0n, storeFault: false };
  const { client, requests } = mock(raw, { payloadLimit: 128 }); const windows = [];
  const stream = await client.syncSegment({ info, cursor: 1200n, cacheOffset: 256,
    onWindow: async window => windows.push(window) });
  assert.equal(stream.transferred, 500); assert.equal(stream.baseOffset, 1200n); assert.equal(stream.endOffset, 1700n);
  assert.equal(requests[0].file, 0); assert.equal(requests[0].offset, 1200); assert.equal(requests[0].flags, STREAM_PSRAM_SYNC);
  assert.equal(windows[0].offset, 0); assert.equal(windows[0].chunks[0].offset, 0); assert.equal(windows.at(-1).endOffset, 500);
});

test('PSRAM manual sync requests a snapshot even at the pre-flush write cursor', async () => {
  const raw = Uint8Array.of(1, 2, 3, 4, 5);
  const { client, requests } = mock(raw, { syncDataStart: 0n, syncBootId: 1n, syncGeneration: 2n });
  const info = { bootId: 1n, generation: 2n, oldestOffset: 0n, writeOffset: 0n, pausedRxBytes: 0n };
  const chunks = [];
  const segment = await client.syncSegment({ info, cursor: 0n,
    onWindow: async window => chunks.push(...window.chunks.flatMap(chunk => [...chunk.bytes])) });
  assert.equal(segment.endOffset, 5n);
  assert.deepEqual(chunks, [...raw]);
  assert.ok(requests.some(request => request.op === OP_STREAM && request.flags === STREAM_PSRAM_SYNC));
});

test('PSRAM cursor high bits are bound into the request selector without aliasing', async () => {
  const base = 0x100000000n, raw = Uint8Array.from({ length: 32 }, (_, i) => i);
  const info = { bootId: 1n, generation: 2n, oldestOffset: base, writeOffset: base + 32n,
    pausedRxBytes: 0n, rawReceivedOffset: base + 32n, pendingRawBytes: 0n, storeFault: false };
  const { client, requests } = mock(raw, { syncDataStart: base, syncBootId: 1n, syncGeneration: 2n });
  await client.syncSegment({ info, cursor: base });
  assert.equal(requests[0].file, 1); assert.equal(requests[0].offset, 0);
});

test('PSRAM sync refuses restart identity changes, ring gaps, moved snapshots, and pause-drop changes', async () => {
  const raw = Uint8Array.from({ length: 32 }, (_, i) => i);
  const info = { bootId: 1n, generation: 2n, oldestOffset: 100n, writeOffset: 132n,
    pausedRxBytes: 0n, rawReceivedOffset: 132n, pendingRawBytes: 0n, storeFault: false };
  const restart = mock(raw, { syncDataStart: 100n, syncBootId: 9n });
  await assert.rejects(restart.client.syncSegment({ info, cursor: 100n }), error => error.code === 'PSRAM_IDENTITY_CHANGED');
  assert(!restart.requests.some(r => r.op === OP_ACK && r.flags === ACK_START));
  const gap = mock(raw, { syncDataStart: 100n });
  await assert.rejects(gap.client.syncSegment({ info, cursor: 99n }), error => error.code === 'PSRAM_GAP');
  assert.equal(gap.requests.length, 0);
  const moved = mock(raw, { syncDataStart: 100n, syncActiveStart: 101n, syncBootId: 1n, syncGeneration: 2n });
  await assert.rejects(moved.client.syncSegment({ info, cursor: 100n }), error => error.code === 'PSRAM_RANGE_MOVED');
  assert(!moved.requests.some(r => r.op === OP_ACK && r.flags === ACK_START));
  const paused = mock(raw, { syncDataStart: 100n, syncPausedRxBytes: 1n, syncBootId: 1n, syncGeneration: 2n });
  await assert.rejects(paused.client.syncSegment({ info, cursor: 100n }), error => error.code === 'PSRAM_GAP');
});

test('a snapshot invalidated during Notify streaming is reported as an explicit PSRAM gap', async () => {
  const raw = Uint8Array.from({ length: 64 }, (_, i) => i);
  const info = { bootId: 1n, generation: 2n, oldestOffset: 100n, writeOffset: 164n,
    pausedRxBytes: 0n, rawReceivedOffset: 164n, pendingRawBytes: 0n, storeFault: false };
  const { client } = mock(raw, { syncDataStart: 100n, syncBootId: 1n, syncGeneration: 2n, streamGapAt: 0 });
  await assert.rejects(client.syncSegment({ info, cursor: 100n }), error => error.code === 'PSRAM_GAP');
});

test('snapshot invalidation is distinct from a proven PSRAM data gap', async () => {
  const raw = Uint8Array.from({ length: 64 }, (_, i) => i);
  const info = { bootId: 1n, generation: 2n, oldestOffset: 100n, writeOffset: 164n,
    pausedRxBytes: 0n, rawReceivedOffset: 164n, pendingRawBytes: 0n, storeFault: false };
  const { client } = mock(raw, { syncDataStart: 100n, syncBootId: 1n, syncGeneration: 2n, streamChangedAt: 0 });
  await assert.rejects(client.syncSegment({ info, cursor: 100n }), error => error.code === 'PSRAM_SNAPSHOT_CHANGED');
});

test('Flash metadata, list size, READY, data and EOF sizes/CRCs are checked', async () => {
  const raw = new Uint8Array(16);
  await assert.rejects(mock(raw, { badListCrc: true }).client.listFiles(), /列表 CRC32/);
  await assert.rejects(mock(raw, { badMetaSize: true }).client.fileInfo(7), /身份读取期间大小变化/);
  await assert.rejects(mock(raw, { badMetaCrc: true }).client.fileInfo(7), /CRC32/);
  for (const [option, message] of [['badReadyCrc', /READY/], ['badReadySize', /READY/],
    ['badDataSize', /编码数据长度/], ['badEofSize', /编码数据长度/]])
    await assert.rejects(downloadFromDevice(mock(raw, { [option]: true }).client, raw), message);
});

test('corrupt GZC headers and archived gaps are rejected, not exported as complete files', async () => {
  await assert.rejects(mock(new Uint8Array(32), { corruptArchiveHeader: true }).client.fileInfo(7), /GZC/);
  const gap = mock(new Uint8Array(32), { archiveFlags: 1 });
  const info = await gap.client.fileInfo(7);
  await assert.rejects(gap.client.download(info, { fingerprint: info.fingerprint }), error => error.code === 'CAPTURE_GAP');
});

test('disconnect during a stream stops the client', async () => {
  const raw = new Uint8Array(1000);
  await assert.rejects(downloadFromDevice(mock(raw, { disconnectOnNotify: true, timeoutMs: 10 }).client, raw), /断开/);
});
