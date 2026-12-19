import { crc32, sha256Hex } from '../download.js';
import { openArtifactStore } from '../artifact-store.js';
import { Terminal } from 'ghostty-web';
import { encodeArchiveHeader, encodeBlockHeader, ARCHIVE_HEADER_SIZE, BLOCK_HEADER_SIZE,
  CODEC_RAW, CODEC_ZSTD, RAW_BLOCK_SIZE } from '../block-archive.js';
import firmwareFixtureBase64 from './fixtures/zstd-v1.5.5.gzc.b64?raw';

const SERVICE = '2c7618f0-5c62-48fb-97de-472dbe126801';
const uuid = n => `2c7618f${n}-5c62-48fb-97de-472dbe126801`;
const writes = [], notifications = [];
const fixture = { writes, controlRequests: [], settingsWrites: [], uartEnabled: true, syncCaptureOverride: null,
  settingsReads: 0, syncReads: 0, statusReads: 0, controlDelayMs: 0, riskError: false, brightness: 255, pausedBytes: 0n, mtu: 517, characteristicErrors: {},
  previewQueue: [], previewSession: 1, previewSequence: 0, previewDropped: 0, previewReads: 0, previewResets: 0, previewDelivered: [],
  manualSeals: 0, appendAfterSnapshot: null, dropPsramReadyOnce: false,
  syncFaultOnStart: null, syncOldestOverride: null, authorized: true,
  baud: 115200, baudWrites: [], baudReads: 0, baudResult: 2, holdNextBaudRead: false, releaseBaudRead: null,
  raw: null, archive: null, activeSnapshot: null, deleted: false };
fixture.terminalWrites = [];
const originalTerminalOpen = Terminal.prototype.open;
Terminal.prototype.open = function(...args) {
  const result = originalTerminalOpen.apply(this, args); fixture.terminal = this; return result;
};
const originalTerminalWrite = Terminal.prototype.write;
Terminal.prototype.write = function(data, ...args) {
  fixture.terminalWrites.push([...((typeof data === 'string') ? new TextEncoder().encode(data) : data)]);
  return originalTerminalWrite.call(this, data, ...args);
};
fixture.generation = 0n;
fixture.appendPreview = bytes => fixture.previewQueue.push(Uint8Array.from(bytes));
window.__consoleFixture = fixture;
fixture.seedCache = async (name, text) => {
  const bytes = new TextEncoder().encode(text), hash = await sha256Hex(bytes);
  const store = await openArtifactStore();
  try {
    const record = await store.createTransfer({ deviceKey: 'controlled-fixture-device', source: 'psram',
      deviceName: 'GEEK-Capture', name, expectedSize: bytes.length });
    await store.appendVerifiedWindow(record.id, 0, [{ offset: 0, bytes }]);
    await store.finalizeTransfer(record.id, { expectedSize: bytes.length, fingerprint: hash, integrity: 'verified' });
    return bytes.length;
  } finally { store.close(); }
};
window.__cacheXss = 0;

function makeRawArchive(raw, rawStart = 0n) {
  const parts = [];
  for (let offset = 0; offset < raw.length; offset += RAW_BLOCK_SIZE) {
    const data = raw.slice(offset, Math.min(offset + RAW_BLOCK_SIZE, raw.length));
    const codec = CODEC_RAW, stored = data;
    const header = encodeBlockHeader({ codec, rawOffset: rawStart + BigInt(offset), rawSize: data.length,
      storedSize: stored.length, rawCrc32: crc32(data) });
    parts.push({ data: stored, header, raw: data });
  }
  const bodySize = parts.reduce((sum, part) => sum + BLOCK_HEADER_SIZE + part.data.length, 0);
  const archiveHeader = encodeArchiveHeader({ rawStart, rawEnd: rawStart + BigInt(raw.length),
    rawDataBytes: BigInt(raw.length), rawCrc32: crc32(raw), blockCount: parts.length, bodySize, flags: 0 });
  const bytes = new Uint8Array(ARCHIVE_HEADER_SIZE + bodySize); bytes.set(archiveHeader);
  let cursor = ARCHIVE_HEADER_SIZE;
  for (const part of parts) { bytes.set(part.header, cursor); cursor += part.header.length; bytes.set(part.data, cursor); cursor += part.data.length; }
  return { bytes, header: archiveHeader, parts, rawStart, rawEnd: rawStart + BigInt(raw.length) };
}

function decodeFixtureArchive() {
  const bytes = Uint8Array.from(atob(firmwareFixtureBase64.trim()), char => char.charCodeAt(0));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), parts = [];
  let offset = ARCHIVE_HEADER_SIZE;
  const blockCount = view.getUint32(36, true);
  for (let i = 0; i < blockCount; i++) {
    const block = new DataView(bytes.buffer, bytes.byteOffset + offset, BLOCK_HEADER_SIZE);
    const codec = bytes[offset + 4], rawSize = block.getUint32(16, true), storedSize = block.getUint32(20, true);
    parts.push({ header: bytes.slice(offset, offset + BLOCK_HEADER_SIZE), data: bytes.slice(offset + BLOCK_HEADER_SIZE, offset + BLOCK_HEADER_SIZE + storedSize),
      raw: null, codec, rawSize });
    offset += BLOCK_HEADER_SIZE + storedSize;
  }
  return { bytes, header: bytes.slice(0, ARCHIVE_HEADER_SIZE), parts,
    rawStart: view.getBigUint64(8, true), rawEnd: view.getBigUint64(16, true) };
}

fixture.raw = new Uint8Array(RAW_BLOCK_SIZE + 137);
const fixturePattern = new TextEncoder().encode('GEEK UART block fixture.\r\n<img src=x onerror=window.__cacheXss=1>\r\n');
for (let i = 0; i < RAW_BLOCK_SIZE; i++) fixture.raw[i] = fixturePattern[i % fixturePattern.length];
let fixtureRandom = 0x71d49a33;
for (let i = RAW_BLOCK_SIZE; i < fixture.raw.length; i++) {
  fixtureRandom = (fixtureRandom ^ (fixtureRandom << 13)) >>> 0;
  fixtureRandom = (fixtureRandom ^ (fixtureRandom >>> 17)) >>> 0;
  fixtureRandom = (fixtureRandom ^ (fixtureRandom << 5)) >>> 0;
  fixture.raw[i] = fixtureRandom >>> 24;
}
fixture.archive = decodeFixtureArchive();
fixture.syncPayloadBytes = fixture.archive.bytes.length - ARCHIVE_HEADER_SIZE - fixture.archive.parts.length * BLOCK_HEADER_SIZE;
fixture.staged = 137;
fixture.ringLength = () => fixture.raw.length - fixture.staged;
fixture.ringArchive = () => makeRawArchive(fixture.raw.slice(0, fixture.ringLength()));
fixture.appendRaw = bytes => {
  const append = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const combined = new Uint8Array(fixture.raw.length + append.length);
  combined.set(fixture.raw); combined.set(append, fixture.raw.length);
  fixture.raw = combined; fixture.syncPayloadBytes += append.length;
  return fixture.raw.length;
};
// Simulates UART bytes that are received but still in the sub-8 KiB device stage.
fixture.appendStage = bytes => {
  const append = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const combined = new Uint8Array(fixture.raw.length + append.length);
  combined.set(fixture.raw); combined.set(append, fixture.raw.length);
  fixture.raw = combined; fixture.staged += append.length;
  return fixture.raw.length;
};
fixture.flushStage = () => { fixture.staged = 0; };

function view(length, setup) {
  const buffer = new ArrayBuffer(length), data = new DataView(buffer);
  setup(data);
  return data;
}

class Characteristic extends EventTarget {
  constructor(name, reader = () => new DataView(new ArrayBuffer(0)), writer = () => {}) {
    super(); this.name = name; this.reader = reader; this.writer = writer; this.notifications = false;
  }
  async readValue() { return this.reader(); }
  async writeValueWithResponse(value) { await this.writer(value); }
  async startNotifications() { this.notifications = true; return this; }
  async stopNotifications() { this.notifications = false; return this; }
  notify(frame) {
    notifications.push([...frame]);
    const copy = frame.slice(), event = new Event('characteristicvaluechanged');
    Object.defineProperty(event, 'target', { value: { value: new DataView(copy.buffer) } });
    this.dispatchEvent(event);
  }
}

const VERSION = 4, HEADER = 16;
const OP_INFO = 0, OP_LIST = 1, OP_STREAM = 2, OP_ACK = 3;
const ACK_START = 1, ACK_RETRY = 2, ACK_FINISH = 4, ACK_CANCEL = 8;
const INFO_FINGERPRINT = 1, INFO_DELETE = 2, INFO_ARCHIVE_META = 4;
const STREAM_REQUIRE_IDENTITY = 1, STREAM_PSRAM_SYNC = 2;
let stream = null;
function request(view) { return { version: view.getUint8(0), op: view.getUint8(1), file: view.getUint16(2, true),
  offset: view.getUint32(4, true), maxPayload: view.getUint16(8, true), window: view.getUint8(10), flags: view.getUint8(11) }; }
function response(op, file, result, offset, size, data = new Uint8Array()) {
  const bytes = new Uint8Array(HEADER + data.length), v = new DataView(bytes.buffer);
  v.setUint8(0, VERSION); v.setUint8(1, result); v.setUint16(2, (op << 14) | file, true);
  v.setUint32(4, offset, true); v.setUint32(8, size, true); v.setUint32(12, crc32(data), true);
  bytes.set(data, HEADER); return bytes;
}
function notify(frame) { queueMicrotask(() => chars.get(uuid(3))?.notify(frame)); }
function beginStream({ requestFile, requestOffset, streamFile, streamOffset, archive, maxPayload, window }) {
  const mtuPayload = Math.max(0, Math.min(496, fixture.mtu - 3 - HEADER));
  const chunkSize = Math.min(maxPayload, mtuPayload);
  stream = { requestFile, requestOffset, file: streamFile, bytes: archive.bytes,
    size: archive.bytes.length, start: streamOffset, acked: streamOffset, next: streamOffset,
    chunkSize, window: Math.min(window, 4), archive };
  if (streamFile === 0) fixture.activeSnapshot = { start: archive.rawStart, end: archive.rawEnd, generation: fixture.generation };
  if (streamFile === 0 && fixture.dropPsramReadyOnce) fixture.dropPsramReadyOnce = false;
  else notify(response(OP_STREAM, requestFile, 7, requestOffset, stream.size,
    Uint8Array.of(chunkSize & 255, chunkSize >> 8, stream.window)));
}
function sendWindow() {
  if (!stream) return;
  if (stream.acked === stream.size) { notify(response(OP_STREAM, stream.file, 2, stream.size, stream.size)); return; }
  for (let i = 0; i < stream.window && stream.next < stream.size; i++) {
    const offset = stream.next, data = stream.bytes.slice(offset, Math.min(offset + stream.chunkSize, stream.size));
    stream.next += data.length; notify(response(OP_STREAM, stream.file, 1, offset, stream.size, data));
  }
}

async function controlWrite(view) {
  const r = request(view);
  if (fixture.controlDelayMs) await new Promise(resolve => setTimeout(resolve, fixture.controlDelayMs));
  fixture.controlRequests.push({ ...r });
  if (r.version !== VERSION) throw new Error('fixture expects protocol v4');
  if (r.op === OP_LIST) {
    if (r.file !== 0 || fixture.deleted) { notify(response(OP_LIST, r.file, 2, 0, 0)); return; }
    const data = new Uint8Array(16), v = new DataView(data.buffer);
    v.setUint16(0, 1, true); v.setUint32(2, fixture.raw.length, true);
    v.setUint32(6, fixture.raw.length, true); v.setUint32(10, fixture.archive.parts.length, true);
    v.setUint16(14, 0, true);
    notify(response(OP_LIST, r.file, 1, 0, fixture.archive.bytes.length, data)); return;
  }
  if (r.op === OP_INFO && r.flags === INFO_FINGERPRINT) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', fixture.archive.bytes));
    const data = digest.slice(r.offset, Math.min(r.offset + 496, digest.length));
    notify(response(OP_INFO, r.file, 8, r.offset, fixture.archive.bytes.length, data)); return;
  }
  if (r.op === OP_INFO && r.flags === INFO_ARCHIVE_META) {
    const data = fixture.archive.header.slice(r.offset, Math.min(r.offset + 496, ARCHIVE_HEADER_SIZE));
    notify(response(OP_INFO, r.file, 8, r.offset, fixture.archive.bytes.length, data)); return;
  }
  if (r.op === OP_INFO && r.flags === INFO_DELETE) {
    fixture.deleted = true; notify(response(OP_INFO, r.file, 9, 0, 0)); return;
  }
  if (r.op === OP_STREAM && r.flags === STREAM_REQUIRE_IDENTITY) {
    beginStream({ requestFile: r.file, requestOffset: r.offset, streamFile: r.file,
      streamOffset: r.offset, archive: fixture.archive, maxPayload: r.maxPayload, window: r.window }); return;
  }
  if (r.op === OP_STREAM && r.flags === STREAM_PSRAM_SYNC) {
    const cursor = (BigInt(r.file) << 32n) | BigInt(r.offset);
    if (stream && fixture.activeSnapshot && stream.requestFile === r.file && stream.requestOffset === r.offset) {
      notify(response(OP_STREAM, r.file, 7, r.offset, stream.size,
        Uint8Array.of(stream.chunkSize & 255, stream.chunkSize >> 8, stream.window))); return;
    }
    fixture.manualSeals++; fixture.flushStage();
    const ring = fixture.raw.slice(0, fixture.ringLength());
    beginStream({ requestFile: r.file, requestOffset: r.offset, streamFile: 0, streamOffset: 0,
      archive: makeRawArchive(ring.slice(Number(cursor)), cursor), maxPayload: r.maxPayload, window: r.window });
    if (fixture.appendAfterSnapshot) { fixture.appendStage(fixture.appendAfterSnapshot); fixture.appendAfterSnapshot = null; }
    return;
  }
  if (r.op !== OP_ACK || !stream || r.file !== stream.file) throw new Error('fixture invalid control request');
  if (r.flags === ACK_START) {
    if (stream.file === 0 && fixture.syncFaultOnStart) {
      if (fixture.syncFaultOnStart === 'clear') { fixture.generation++; fixture.raw = new Uint8Array(); fixture.staged = 0; }
      else if (fixture.syncFaultOnStart === 'overwrite') fixture.syncOldestOverride = fixture.activeSnapshot.start + 1n;
      fixture.syncFaultOnStart = null;
      notify(response(OP_STREAM, stream.file, 13, 0, stream.size)); return;
    }
    sendWindow(); return;
  }
  if (r.flags === ACK_RETRY) { stream.next = r.offset; stream.acked = r.offset; sendWindow(); return; }
  if (r.flags === ACK_FINISH || r.flags === ACK_CANCEL) { stream = null; fixture.activeSnapshot = null; return; }
  stream.acked = r.offset; sendWindow();
}

const chars = new Map();
chars.set(uuid(1), new Characteristic('status', () => { fixture.statusReads++; return view(40, data => {
  data.setUint8(0, 1); data.setUint8(1, 1); data.setUint8(2, 3);
  const payloadBytes = fixture.archive.bytes.length - ARCHIVE_HEADER_SIZE - fixture.archive.parts.length * BLOCK_HEADER_SIZE;
  data.setUint32(4, fixture.baud, true); data.setUint32(8, fixture.syncPayloadBytes ?? payloadBytes, true); data.setUint32(12, 1048576, true);
  data.setUint32(16, 0, true); data.setUint32(20, 0, true); data.setUint32(24, 0, true);
  data.setUint32(28, 0, true); data.setUint32(32, 192000, true); data.setUint32(36, 440000, true);
}); }));
chars.set(uuid(2), new Characteristic('control', () => new DataView(new ArrayBuffer(0)), controlWrite));
chars.set(uuid(3), new Characteristic('response'));
chars.set(uuid(4), new Characteristic('baud', async () => {
  fixture.baudReads++;
  const baud = fixture.baud, result = fixture.baudResult;
  if (fixture.holdNextBaudRead) {
    fixture.holdNextBaudRead = false;
    await new Promise(resolve => { fixture.releaseBaudRead = resolve; });
    fixture.releaseBaudRead = null;
  }
  return view(10, data => {
    data.setUint8(0, result); data.setUint32(1, baud, true); data.setUint32(5, baud, true); data.setUint8(9, 1);
  });
}, value => {
  const requested = new DataView(value.buffer, value.byteOffset, value.byteLength).getUint32(0, true);
  fixture.baudWrites.push(requested);
  if (fixture.baudResult === 2) fixture.baud = requested;
}));
chars.set(uuid(5), new Characteristic('tx', () => new DataView(new ArrayBuffer(0)), value => {
  writes.push([...new Uint8Array(value.buffer, value.byteOffset, value.byteLength)]);
}));
chars.set(uuid(6), new Characteristic('tx-status', () => view(2, data => data.setUint8(0, 2))));
chars.set(uuid(9), new Characteristic('capture-risks', () => {
  if (fixture.riskError) throw new Error('模拟读取失败');
  return view(4, data => data.setUint32(0, 0, true));
}));
chars.set(uuid('a'), new Characteristic('preview', () => {
  fixture.previewReads++;
  const bytes = fixture.previewQueue.shift() || new Uint8Array();
  if (bytes.length) { fixture.previewSequence++; fixture.previewDelivered.push(...bytes); }
  return view(15 + bytes.length, data => {
    data.setUint8(0, 0); data.setUint16(1, bytes.length, true); data.setUint32(3, fixture.previewSession, true);
    data.setUint32(7, fixture.previewSequence, true); data.setUint32(11, fixture.previewDropped, true);
    new Uint8Array(data.buffer, 15).set(bytes);
  });
}, value => {
  const command = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (command.length !== 1 || command[0] !== 1) throw new Error('invalid preview command');
  fixture.previewQueue.length = 0; fixture.previewSession++; fixture.previewSequence = 0;
  fixture.previewDropped = 0; fixture.previewResets++;
}));
chars.set(uuid('b'), new Characteristic('settings', () => { fixture.settingsReads++; return view(18, data => {
  data.setUint8(0, 1); data.setUint8(1, 0); data.setUint8(2, fixture.uartEnabled ? 1 : 0);
  data.setUint8(3, fixture.brightness); data.setUint8(4, 1);
  data.setBigUint64(6, fixture.pausedBytes, true); data.setUint32(14, 0, true);
}); }, value => {
  const data = new DataView(value.buffer, value.byteOffset, value.byteLength);
  fixture.settingsWrites.push([...new Uint8Array(value.buffer, value.byteOffset, value.byteLength)]);
  if (data.getUint8(0) !== 1) return;
  if (data.getUint8(1) === 1) {
    fixture.uartEnabled = data.getUint32(2, true) === 1;
    if (!fixture.uartEnabled) fixture.pausedBytes += 10n;
  } else if (data.getUint8(1) === 2) fixture.brightness = data.getUint32(2, true);
  else if (data.getUint8(1) === 3) {
    fixture.raw = new Uint8Array(); fixture.archive = makeRawArchive(fixture.raw);
    fixture.generation++; fixture.activeSnapshot = null; fixture.pausedBytes = 0n; fixture.deleted = false; fixture.syncPayloadBytes = 0; fixture.staged = 0;
  }
}));
chars.set(uuid('c'), new Characteristic('sync-info', () => { fixture.syncReads++; return view(152, data => {
  data.setUint8(0, 2); data.setUint8(1, fixture.authorized ? 0 : 3);
  data.setUint8(2, fixture.syncCaptureOverride === null ? (fixture.uartEnabled ? 1 : 0) : fixture.syncCaptureOverride ? 1 : 0);
  data.setUint8(3, fixture.activeSnapshot ? 1 : 0);
  data.setBigUint64(4, 1n, true); data.setBigUint64(12, fixture.generation, true);
  const ringArchive = fixture.ringArchive();
  data.setBigUint64(20, fixture.syncOldestOverride ?? 0n, true); data.setBigUint64(28, BigInt(fixture.ringLength()), true);
  data.setUint32(36, 1048576, true); data.setBigUint64(40, 0n, true);
  data.setBigUint64(48, fixture.activeSnapshot?.start ?? 0n, true);
  data.setBigUint64(56, fixture.activeSnapshot?.end ?? 0n, true);
  data.setBigUint64(64, fixture.activeSnapshot?.generation ?? 0n, true);
  const payloadBytes = ringArchive.bytes.length - ARCHIVE_HEADER_SIZE - ringArchive.parts.length * BLOCK_HEADER_SIZE;
   const compressedBlocks = ringArchive.parts.filter(part => part.header[4] === CODEC_ZSTD).length;
   const rawBlocks = ringArchive.parts.length - compressedBlocks;
   data.setUint32(72, payloadBytes, true);
  data.setBigUint64(76, BigInt(fixture.ringLength()), true);
  data.setBigUint64(84, BigInt(fixture.raw.length), true); data.setBigUint64(92, BigInt(fixture.staged), true);
   data.setBigUint64(100, 0n, true); data.setUint32(108, 0, true); data.setUint32(112, ringArchive.parts.length, true);
   data.setUint32(116, compressedBlocks, true); data.setUint32(120, 0, true); data.setUint32(124, rawBlocks, true);
  data.setUint32(128, 0, true); data.setUint8(132, 0);
  data.setUint32(136, 0, true); data.setUint32(140, 0, true); data.setUint32(144, 0, true);
  data.setUint32(148, crc32(new Uint8Array(data.buffer, 0, 148)), true);
}); }));

const service = { async getCharacteristic(id) {
  const configuredError = fixture.characteristicErrors[id];
  if (configuredError) {
    const error = new Error(configuredError.message);
    error.name = configuredError.name || 'Error';
    if (configuredError.code !== undefined) error.code = configuredError.code;
    throw error;
  }
  const characteristic = chars.get(id);
  if (!characteristic) throw new Error(`fixture characteristic unavailable: ${id}`);
  return characteristic;
} };
const device = new EventTarget();
device.id = 'controlled-fixture-device'; device.name = 'GEEK-Capture';
device.gatt = { connected: false, async connect() {
  this.connected = true;
  return { async getPrimaryService(id) { if (id !== SERVICE) throw new Error('unexpected service'); return service; } };
}, disconnect() { this.connected = false; device.dispatchEvent(new Event('gattserverdisconnected')); } };
Object.defineProperty(navigator, 'bluetooth', { configurable: true, value: {
  async requestDevice() { return device; },
} });

if (!new URL(import.meta.url).searchParams.has('setupOnly')) await import('../src.jsx');
