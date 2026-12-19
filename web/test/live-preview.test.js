import test from 'node:test';
import assert from 'node:assert/strict';
import { createGattGate, createLivePreview, createPreviewDecoder } from '../live-preview.js';
import { initializeZstd } from '../zstd-codec.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { compress } = require('@bokuweb/zstd-wasm');

function frame({ status = 0, session = 1, seq = 0, dropped = 0, bytes = [] } = {}) {
  const header = 15;
  const v = new DataView(new ArrayBuffer(header + bytes.length));
  v.setUint8(0, status); v.setUint16(1, bytes.length, true); v.setUint32(3, session, true);
  v.setUint32(7, seq, true); v.setUint32(11, dropped, true);
  bytes.forEach((b, i) => v.setUint8(header + i, b)); return v;
}
test('opening resets the device queue before the first read', async () => {
  let queue = [79, 76, 68], reads = 0, release;
  const received = [], actions = [];
  const characteristic = {
    async writeValueWithResponse(value) {
      actions.push('reset'); assert.deepEqual([...value], [1]);
      queue = []; await new Promise(resolve => { release = resolve; }); queue.push(78, 69, 87);
    },
    async readValue() { actions.push('read'); reads++; return frame({ session: 2, seq: 1, bytes: queue.splice(0) }); },
  };
  const preview = createLivePreview({ characteristic, gate: createGattGate(), resetOnStart: true,
    onUpdate: () => {}, onBytes: bytes => received.push(...bytes), onError: error => { throw error; },
    schedule: () => 1, cancel: () => {} });
  preview.start(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 0); release(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(actions, ['reset', 'read']); assert.deepEqual(received, [78, 69, 87]);
  preview.stop();
});
test('streaming UTF-8 across packets, busy, wrap and bounded display', () => {
  const decode = createPreviewDecoder(4);
  assert.equal(decode(frame({ seq: 0xffffffff, bytes: [0xe4, 0xbd] })).text, '');
  assert.equal(decode(frame({ status: 1, session: 0 })), null);
});
test('UTF-8 completion, sequence wrap and display truncation', () => {
  const decode = createPreviewDecoder(4);
  decode(frame({ seq: 0xffffffff, bytes: [0xe4, 0xbd] }));
  let state = decode(frame({ seq: 0, bytes: [0xa0, 0x61] }));
  assert.equal(state.text, '你a'); assert.equal(state.gaps, 0);
  state = decode(frame({ seq: 1, bytes: [0x62, 0x63, 0x64] }));
  assert.equal(state.text, 'abcd'); assert.equal(state.truncated, true);
});
test('drop count increase does not split UTF-8 bytes already queued across batches', () => {
  const decode = createPreviewDecoder();
  decode(frame({ seq: 1, bytes: [0xe4] }));
  const middle = decode(frame({ seq: 2, dropped: 3, bytes: [0xbd] }));
  assert.equal(middle.text, ''); assert.equal(middle.dropped, 3);
  const end = decode(frame({ seq: 3, dropped: 3, bytes: [0xa0] }));
  assert.equal(end.text, '你'); assert.equal(end.gaps, 0);
});
test('session changes reset decoder, counters and text; gaps and drop counts are signaled', () => {
  const decode = createPreviewDecoder();
  decode(frame({ seq: 8, bytes: [0xe4] }));
  let state = decode(frame({ seq: 10, dropped: 7, bytes: [0x41] }));
  assert.equal(state.text, 'A'); assert.equal(state.gaps, 1); assert.equal(state.dropped, 7);
  state = decode(frame({ seq: 11, dropped: 7 })); assert.equal(state.gaps, 2);
  state = decode(frame({ session: 2, seq: 1, bytes: [0x42] }));
  assert.equal(state.text, 'B'); assert.equal(state.changes, 1); assert.equal(state.gaps, 0); assert.equal(state.dropped, 0);
  assert.throws(() => decode(frame({ session: 2, dropped: 1, status: 2 })), /未授权/);
  assert.throws(() => decode(new DataView(new ArrayBuffer(14))), /长度/);
  const malformed = frame({ bytes: [0x41] });
  assert.throws(() => decode(new DataView(malformed.buffer, 0, 15)), /载荷长度/);
});
test('decoder accepts a single MTU-sized batch', () => {
  const bytes = Array.from({ length: 497 }, () => 0x41);
  const state = createPreviewDecoder()(frame({ seq: 1, bytes }));
  assert.equal(state.text.length, 497);
  assert.equal(state.sequence, 1);
});
test('decoder accepts a self-contained Zstd preview frame', async () => {
  await initializeZstd();
  const raw = new TextEncoder().encode('UART-LINE\n'.repeat(40));
  const compressed = compress(raw, 1);
  const header = 15;
  const v = new DataView(new ArrayBuffer(header + compressed.length));
  v.setUint8(0, 3); v.setUint16(1, compressed.length, true); v.setUint32(3, 9, true);
  v.setUint32(7, 1, true); v.setUint32(11, 0, true);
  new Uint8Array(v.buffer, header).set(compressed);
  const state = await createPreviewDecoder()(v);
  assert.equal(state.text, new TextDecoder().decode(raw));
  assert.deepEqual([...state.bytes], [...raw]);
  assert.equal(state.compressed, true);
});
test('GATT gate serializes preview with foreground and stop discards in-flight result', async () => {
  const gate = createGattGate(); let release; const pending = new Promise(resolve => { release = resolve; });
  const events = [], scheduled = [];
  const foreground = gate(async () => { events.push('foreground start'); await pending; events.push('foreground end'); });
  const preview = createLivePreview({ gate, characteristic: { async readValue() { events.push('read'); return frame(); } }, onUpdate: () => events.push('update'), onError: () => events.push('error'), schedule: cb => { scheduled.push(cb); return 1; }, cancel() {} });
  preview.start(); await Promise.resolve(); assert.deepEqual(events, ['foreground start']);
  preview.stop(); release(); await foreground; await gate(() => {});
  assert.deepEqual(events, ['foreground start', 'foreground end']); assert.equal(scheduled.length, 0);
});
test('stop invalidates an in-flight read', async () => {
  const gate = createGattGate(); let release, updates = 0, cancelled = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const preview = createLivePreview({ gate, characteristic: { async readValue() { await pending; return frame(); } }, onUpdate: () => updates++, onError: () => assert.fail(), schedule: () => 1, cancel: () => cancelled++ });
  preview.start(); await Promise.resolve(); preview.stop(); release(); await gate(() => {}); await Promise.resolve();
  assert.equal(updates, 0); assert.equal(cancelled, 0);
});
test('successful read schedules one poll and stop cancels it', async () => {
  const gate = createGattGate(); let timerCallback, cancelled = null, updates = 0;
  const preview = createLivePreview({ gate, characteristic: { async readValue() { return frame(); } }, onUpdate: () => updates++, onError: () => assert.fail(), schedule: cb => { timerCallback = cb; return 42; }, cancel: id => { cancelled = id; } });
  preview.start(); await gate(() => {}); await Promise.resolve(); await Promise.resolve();
  assert.equal(updates, 1); assert.equal(typeof timerCallback, 'function');
  preview.stop(); assert.equal(cancelled, 42);
  timerCallback(); await gate(() => {}); assert.equal(updates, 1);
});

test('live preview exposes the original byte batch for terminal rendering', async () => {
  const gate = createGattGate(); let bytes = null, state = null;
  const preview = createLivePreview({
    gate,
    characteristic: { async readValue() { return frame({ seq: 4, bytes: [0x1b, 0x5b, 0x33, 0x31, 0x6d] }); } },
    onUpdate: value => { state = value; },
    onBytes: value => { bytes = value; },
    onError: error => assert.fail(error),
    schedule: () => 1,
    cancel() {},
  });
  preview.start(); await gate(() => {}); await Promise.resolve();
  assert.deepEqual([...bytes], [0x1b, 0x5b, 0x33, 0x31, 0x6d]);
  assert.equal(state.sequence, 4);
  preview.stop();
});
