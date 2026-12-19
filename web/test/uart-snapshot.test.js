import test from 'node:test';
import assert from 'node:assert/strict';
import { baudResultMessage, createDeviceClient } from '../uart-snapshot.js';
import { crc32 } from '../download.js';

function makeSyncInfo(generation) {
  const view = new DataView(new ArrayBuffer(152));
  view.setUint8(0, 2); view.setUint8(1, 0); view.setUint8(2, 1); view.setUint8(3, 0);
  view.setBigUint64(4, 0x1122334455667788n, true); view.setBigUint64(12, generation, true);
  view.setBigUint64(20, 1000n, true); view.setBigUint64(28, 2500n, true);
  view.setUint32(36, 1536 * 1024, true); view.setBigUint64(40, 7n, true);
  view.setBigUint64(48, 0n, true); view.setBigUint64(56, 0n, true); view.setBigUint64(64, 0n, true);
  view.setUint32(72, 8192, true); view.setBigUint64(76, 1500n, true);
  view.setBigUint64(84, 2500n, true); view.setBigUint64(92, 0n, true);
  view.setBigUint64(100, 0n, true); view.setUint32(108, 0, true); view.setUint32(112, 2, true);
  view.setUint32(116, 1, true); view.setUint32(120, 0, true); view.setUint32(124, 1, true);
  view.setUint32(128, 0, true); view.setUint8(132, 0);
  view.setUint32(136, 0, true); view.setUint32(140, 0, true); view.setUint32(144, 0, true);
  view.setUint32(148, crc32(new Uint8Array(view.buffer, 0, 148)), true);
  return view;
}

function clearMock({ changeGeneration = true } = {}) {
  let generation = 4n, command;
  const settings = {
    async writeValueWithResponse(view) {
      command = [view.getUint8(0), view.getUint8(1), view.getUint32(2, true)];
      if (changeGeneration && command[1] === 3) generation++;
    },
    async readValue() {
      const view = new DataView(new ArrayBuffer(18));
      view.setUint8(0, 1); view.setUint8(1, 0); view.setUint8(2, 1); view.setUint8(3, 255); view.setUint8(4, 1);
      return view;
    },
  };
  const syncInfo = { async readValue() { return makeSyncInfo(generation); } };
  return { client: createDeviceClient({ settings, syncInfo }), command: () => command };
}

test('PSRAM clear uses the authenticated settings command and verifies the new generation readback', async () => {
  const mock = clearMock();
  assert.equal(await mock.client.clearSnapshot(), true);
  assert.deepEqual(mock.command(), [1, 3, 0]);
  const unchanged = clearMock({ changeGeneration: false });
  await assert.rejects(unchanged.client.clearSnapshot(), /generation/);
});
test('baud uses little endian and waits for persisted result', async () => {
  let value, count = 0;
  const baud = { async writeValueWithResponse(v) { value = v.getUint32(0, true); }, async readValue() { const v = new DataView(new ArrayBuffer(10)); v.setUint8(0, ++count === 1 ? 1 : 2); v.setUint32(1, value, true); v.setUint32(5, value, true); v.setUint8(9, 1); return v; } };
  const client = createDeviceClient({ baud }, () => true, async () => {});
  assert.deepEqual(await client.setBaud(230400), { result: 2, current: 230400, persisted: 230400, known: true });
  await assert.rejects(client.setBaud(123), /不支持/);
});
test('baud persistence failure reports changed running rate and unknown persistence', async () => {
  const baud = { async writeValueWithResponse() {}, async readValue() { const v = new DataView(new ArrayBuffer(10)); v.setUint8(0, 5); v.setUint32(1, 9600, true); v.setUint32(5, 115200, true); return v; } };
  let status;
  await assert.rejects(createDeviceClient({ baud }).setBaud(9600, s => { status = s; }), /已改变为 9600.*持久化未知/);
  assert.deepEqual(status, { result: 5, current: 9600, persisted: 115200, known: false });
});
test('baud busy and cancellation are reported distinctly in operation and status', async () => {
  for (const [result, message] of [[4, /设备忙.*本次请求未被接受/], [6, /尚未应用.*已取消/]]) {
    const baud = { async writeValueWithResponse() {}, async readValue() { const v = new DataView(new ArrayBuffer(10)); v.setUint8(0, result); v.setUint32(1, 115200, true); return v; } };
    let status;
    await assert.rejects(createDeviceClient({ baud }).setBaud(9600, s => { status = s; }), message);
    assert.equal(status.result, result); assert.match(baudResultMessage(status.result), message);
  }
});
test('save pause count is a little-endian u32', async () => {
  const captureRisks = { async readValue() { return new DataView(Uint8Array.of(0x78, 0x56, 0x34, 0x12).buffer); } };
  assert.equal(await createDeviceClient({ captureRisks }).readSavePauseCount(), 0x12345678);
});

test('UART pause and backlight controls are not exposed', () => {
  const client = createDeviceClient({});
  assert.equal(client.setUartCaptureEnabled, undefined);
  assert.equal(client.setBacklightBrightness, undefined);
});

test('PSRAM sync identity uses boot ID, clear generation and absolute range', async () => {
  const syncInfo = { async readValue() {
    const view = new DataView(new ArrayBuffer(152)); view.setUint8(0, 2); view.setUint8(1, 0); view.setUint8(2, 1); view.setUint8(3, 1);
    view.setBigUint64(4, 0x1122334455667788n, true); view.setBigUint64(12, 4n, true);
    view.setBigUint64(20, 1000n, true); view.setBigUint64(28, 2500n, true); view.setUint32(36, 1536 * 1024, true);
    view.setBigUint64(40, 7n, true); view.setBigUint64(48, 1000n, true);
    view.setBigUint64(56, 2000n, true); view.setBigUint64(64, 4n, true);
    view.setUint32(72, 8192, true); view.setBigUint64(76, 1500n, true);
    view.setBigUint64(84, 2500n, true); view.setBigUint64(92, 12n, true);
    view.setBigUint64(100, 0n, true); view.setUint32(108, 0, true); view.setUint32(112, 2, true);
    view.setUint32(116, 1, true); view.setUint32(120, 1, true); view.setUint32(124, 0, true);
    view.setUint32(128, 0, true); view.setUint8(132, 1);
    view.setUint32(136, 4096, true); view.setUint32(140, 8192, true); view.setUint32(144, 7000, true);
    view.setUint32(148, crc32(new Uint8Array(view.buffer, 0, 148)), true);
    return view;
  } };
  const info = await createDeviceClient({ syncInfo }).readSyncInfo();
  assert.equal(info.bootId, 0x1122334455667788n); assert.equal(info.generation, 4n);
  assert.equal(info.oldestOffset, 1000n); assert.equal(info.writeOffset, 2500n);
  assert.equal(info.captureEnabled, true); assert.equal(info.encodedCapacity, 1536 * 1024);
  assert.equal(info.encodedPayloadUsed, 8192); assert.equal(info.rawDataBytes, 1500n);
  assert.equal(info.pendingRawBytes, 12n); assert.equal(info.zstdHeapPeak, 8192);
  assert.equal(info.compressionBusy, true);
  assert.equal(info.pausedRxBytes, 7n); assert.equal(info.syncSnapshotActive, true);
  assert.equal(info.activeSnapshotStart, 1000n); assert.equal(info.activeSnapshotEnd, 2000n);
});
test('PSRAM sync status rejects a torn or corrupt long-read value', async () => {
  const value = new DataView(new ArrayBuffer(152)); value.setUint8(0, 2); value.setUint8(1, 0);
  const syncInfo = { async readValue() { return value; } };
  await assert.rejects(createDeviceClient({ syncInfo }).readSyncInfo(), /CRC32/);
});
test('UART sends chunks at most 20 bytes and reports partial acceptance', async () => {
  const chunks = []; let reads = 0;
  const tx = { async writeValueWithResponse(v) { chunks.push([...v]); } };
  const txStatus = { async readValue() { return new DataView(Uint8Array.of(++reads === 2 ? 4 : 2, 0).buffer); } };
  const client = createDeviceClient({ tx, txStatus });
  await assert.rejects(client.send(new Uint8Array(25)), /已确认入队 20 \/ 25/);
  assert.deepEqual(chunks.map(c => c.length), [20, 5]);
});
test('disconnect after write aborts operation', async () => {
  let active = true;
  const tx = { async writeValueWithResponse() { active = false; } };
  await assert.rejects(createDeviceClient({ tx }, () => active).send(Uint8Array.of(1)), /断开/);
});
