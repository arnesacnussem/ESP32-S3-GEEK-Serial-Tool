import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadImage, flashDevice } from '../flash.js';

const manifest = { partitionMd5: 'table', update: { size: 4, md5: 'app' } };
const data = new Uint8Array(4);
const update = loader => flashDevice({
  main() {}, chip: { CHIP_NAME: 'ESP32-S3' }, IS_STUB: true,
  detectFlashSize: () => '16MB', flashMd5sum: () => 'table',
  eraseFlash: assert.fail, writeFlash: assert.fail, after: assert.fail,
  ...loader,
}, manifest, 'update', data, () => {});

test('reject incompatible boards and partitions before writing', async () => {
  await assert.rejects(update({ chip: { CHIP_NAME: 'ESP32' } }), /ESP32-S3/);
  await assert.rejects(update({ detectFlashSize: () => '8MB' }), /16 MB/);
  await assert.rejects(update({ flashMd5sum: () => 'unknown' }), /分区表/);
});

test('a failed readback never reports success or resets', async () => {
  await assert.rejects(update({ writeFlash() {} }), /写入校验失败/);
});

test('a corrupt download is rejected before opening the serial port', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(data));
  await assert.rejects(downloadImage('v1', { size: 4, sha256: 'wrong' }), /文件校验失败/);
});
