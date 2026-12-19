import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { openArtifactStore } from '../artifact-store.js';
import { crc32, sha256Hex } from '../download.js';

let dbNumber = 0;
async function createStore() {
  return openArtifactStore({ name: `geek-artifact-test-${++dbNumber}` });
}

test('only contiguous CRC-checked windows advance the resumable cursor', async () => {
  const store = await createStore();
  const fullBytes = Uint8Array.of(1, 2, 3, 4, 5, 6, 7);
  const fingerprint = await sha256Hex(fullBytes);
  const record = await store.createTransfer({ deviceKey: 'device-A', source: 'flash',
    remoteId: 7, identity: fingerprint, name: 'log_07.txt', expectedSize: 7 });
  const first = Uint8Array.of(1, 2, 3, 4), second = Uint8Array.of(5, 6, 7);
  await store.appendVerifiedWindow(record.id, 0, [{ offset: 0, bytes: first, crc32: crc32(first) }]);
  await assert.rejects(store.appendVerifiedWindow(record.id, 5,
    [{ offset: 5, bytes: second, crc32: crc32(second) }]), /游标不连续/);
  const partial = await store.readTransfer(record.id);
  assert.equal(partial.record.nextOffset, 4);
  assert.deepEqual([...partial.bytes], [...first]);
  await store.appendVerifiedWindow(record.id, 4, [{ offset: 4, bytes: second, crc32: crc32(second) }]);
  const resumed = await store.readTransfer(record.id);
  assert.deepEqual([...resumed.bytes], [...fullBytes]);
  await store.finalizeTransfer(record.id, { fingerprint, integrity: 'verified' });
  assert.equal((await store.readTransfer(record.id, { requireComplete: true })).record.status, 'complete');
  store.close();
});

test('Flash resume stores raw offset, encoded transport boundary, and complete block count together', async () => {
  const store = await createStore();
  const record = await store.createTransfer({ deviceKey: 'device-zstd', source: 'flash', remoteId: 1,
    identity: 'encoded-sha256', name: 'log_01.txt', expectedSize: 8,
    encodedSize: 148, transportOffset: 0, blockCount: 0 });
  const first = Uint8Array.of(1, 2, 3, 4), second = Uint8Array.of(5, 6, 7, 8);
  await store.appendVerifiedWindow(record.id, 0, [{ offset: 0, bytes: first }],
    { transportOffset: 84, blockCount: 1 });
  const partial = (await store.readTransfer(record.id)).record;
  assert.equal(partial.nextOffset, 4); assert.equal(partial.transportOffset, 84); assert.equal(partial.blockCount, 1);
  await assert.rejects(store.appendVerifiedWindow(record.id, 4, [{ offset: 4, bytes: second }],
    { transportOffset: 80, blockCount: 2 }), /续传游标/);
  await store.appendVerifiedWindow(record.id, 4, [{ offset: 4, bytes: second }],
    { transportOffset: 148, blockCount: 2 });
  const full = (await store.readTransfer(record.id)).record;
  assert.equal(full.nextOffset, 8); assert.equal(full.transportOffset, 148); assert.equal(full.blockCount, 2);
  store.close();
});

test('partial data is not exportable and a changed Flash fingerprint cannot finalize it', async () => {
  const store = await createStore();
  const byte = Uint8Array.of(65), fingerprint = await sha256Hex(byte);
  const record = await store.createTransfer({ deviceKey: 'device-A', source: 'flash',
    remoteId: 2, identity: fingerprint, name: 'log_02.txt', expectedSize: 1 });
  await store.appendVerifiedWindow(record.id, 0, [{ offset: 0, bytes: byte, crc32: crc32(byte) }]);
  await assert.rejects(store.readTransfer(record.id, { requireComplete: true }), /不完整/);
  await assert.rejects(store.finalizeTransfer(record.id, { fingerprint: await sha256Hex(Uint8Array.of(66)), integrity: 'verified' }), /身份变化/);
  store.close();
});

test('resume candidates are scoped by device, source, remote ID and identity', async () => {
  const store = await createStore();
  const record = await store.createTransfer({ deviceKey: 'device-A', source: 'flash',
    remoteId: 1, identity: 'sha256:A', name: 'log_01.txt', expectedSize: 10 });
  const byte = Uint8Array.of(0x42);
  await store.appendVerifiedWindow(record.id, 0, [{ offset: 0, bytes: byte, crc32: crc32(byte) }]);
  assert.equal((await store.findPartial({ deviceKey: 'device-A', source: 'flash', remoteId: 1,
    identity: 'sha256:A', expectedSize: 10 })).id, record.id);
  assert.equal(await store.findPartial({ deviceKey: 'device-A', source: 'flash', remoteId: 1,
    identity: 'sha256:B', expectedSize: 10 }), null);
  assert.equal(await store.findPartial({ deviceKey: 'device-B', source: 'flash', remoteId: 1,
    identity: 'sha256:A', expectedSize: 10 }), null);
  store.close();
});

test('a marked ring gap is no longer resumable or exportable', async () => {
  const store = await createStore();
  const record = await store.createTransfer({ deviceKey: 'device-A', source: 'psram-live',
    remoteId: 0, identity: 'boot:epoch:start', name: 'psram.bin', startOffset: '1000', expectedSize: null });
  const bytes = Uint8Array.of(1, 2, 3);
  await store.appendVerifiedWindow(record.id, 0, [{ offset: 0, bytes, crc32: crc32(bytes) }]);
  await store.markUnresumable(record.id, 'gap', 'ring advanced past cursor');
  assert.equal(await store.findPartial({ deviceKey: 'device-A', source: 'psram-live', remoteId: 0,
    identity: 'boot:epoch:start' }), null);
  assert.equal((await store.listRecords('device-A'))[0].status, 'gap');
  await assert.rejects(store.readTransfer(record.id, { requireComplete: true }), /不完整/);
  store.close();
});

test('CRC corruption on IndexedDB read refuses resume; delete removes only selected record', async () => {
  const dbName = `geek-artifact-corrupt-${++dbNumber}`;
  const store = await openArtifactStore({ name: dbName });
  const a = await store.createTransfer({ deviceKey: 'device-A', source: 'flash', remoteId: 1,
    identity: 'sha256:A', name: 'log_01.txt', expectedSize: 1 });
  const b = await store.createTransfer({ deviceKey: 'device-A', source: 'flash', remoteId: 2,
    identity: 'sha256:B', name: 'log_02.txt', expectedSize: 1 });
  const bytes = Uint8Array.of(7);
  await store.appendVerifiedWindow(a.id, 0, [{ offset: 0, bytes, crc32: crc32(bytes) }]);
  await store.appendVerifiedWindow(b.id, 0, [{ offset: 0, bytes, crc32: crc32(bytes) }]);
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise((resolve, reject) => {
    const tx = db.transaction('chunks', 'readwrite');
    const request = tx.objectStore('chunks').index('byRecord').get(IDBKeyRange.only(a.id));
    request.onsuccess = () => {
      const chunk = request.result;
      chunk.data = Uint8Array.of(8).buffer;
      tx.objectStore('chunks').put(chunk);
    };
    request.onerror = () => reject(request.error);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  await assert.rejects(store.readTransfer(a.id), /CRC32/);
  const listed = await store.listRecords('device-A');
  assert.equal(listed.length, 2);
  await store.deleteRecord(a.id);
  assert.deepEqual((await store.listRecords('device-A')).map(item => item.id), [b.id]);
  store.close();
});

test('complete records are rechecked by SHA-256 and quota failure is explicit', async () => {
  const store = await createStore();
  const bytes = Uint8Array.of(1, 3, 5, 7);
  const fingerprint = await sha256Hex(bytes);
  const record = await store.createTransfer({ deviceKey: 'device-A', source: 'psram', remoteId: 0,
    identity: 'boot:1:generation:2:start:0', name: 'psram.bin', startOffset: '0', expectedSize: null });
  await store.appendVerifiedWindow(record.id, 0, [{ offset: 0, bytes, crc32: crc32(bytes) }]);
  await store.finalizeTransfer(record.id, { expectedSize: bytes.length, fingerprint, integrity: 'verified' });
  const dbName = `geek-artifact-test-${dbNumber}`;
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise((resolve, reject) => {
    const tx = db.transaction('chunks', 'readwrite');
    const request = tx.objectStore('chunks').index('byRecord').get(IDBKeyRange.only(record.id));
    request.onsuccess = () => { const chunk = request.result; chunk.data = Uint8Array.of(2, 4, 6, 8).buffer; chunk.crc32 = crc32(new Uint8Array(chunk.data)); tx.objectStore('chunks').put(chunk); };
    request.onerror = () => reject(request.error);
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
  });
  db.close();
  await assert.rejects(store.readTransfer(record.id, { requireComplete: true }), /SHA-256/);

  const originalPut = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function () { throw Object.assign(new Error('disk full'), { name: 'QuotaExceededError' }); };
  try {
    const partial = await store.createTransfer({ deviceKey: 'device-A', source: 'flash', remoteId: 9,
      identity: 'sha256:quota', name: 'log_09.txt', expectedSize: 1 });
    await assert.rejects(store.appendVerifiedWindow(partial.id, 0,
      [{ offset: 0, bytes: Uint8Array.of(9), crc32: crc32(Uint8Array.of(9)) }]), /存储空间不足/);
    assert.equal((await store.listRecords('device-A')).find(item => item.id === partial.id).status, 'partial');
  } finally { IDBObjectStore.prototype.put = originalPut; store.close(); }
});
