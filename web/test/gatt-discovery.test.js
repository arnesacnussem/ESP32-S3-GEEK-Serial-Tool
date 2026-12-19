import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverGattCharacteristic } from '../gatt-discovery.js';

test('connect discovery preserves NotFoundError and does not claim firmware is missing', async () => {
  const original = new DOMException('Characteristic not found', 'NotFoundError');
  const result = await discoverGattCharacteristic({ async getCharacteristic() { throw original; } }, 'uuid-fc', 'PSRAM 游标');
  assert.equal(result.characteristic, null);
  assert.equal(result.issue.name, 'NotFoundError');
  assert.equal(result.issue.uuid, 'uuid-fc');
  assert.match(result.issue.display, /特征未被当前 GATT 查询返回/);
  assert.match(result.issue.display, /不能区分服务端注册问题与客户端缓存/);
  assert.match(result.issue.display, /重新连接/);
  assert.doesNotMatch(result.issue.display, /固件缺少/);
});

test('connect discovery preserves WinRT HRESULT and the original safe message', async () => {
  const original = Object.assign(new Error('The requested object was not found'), { code: -2147024874 });
  const result = await discoverGattCharacteristic({ async getCharacteristic() { throw original; } }, 'uuid-fb', '设备设置');
  assert.equal(result.issue.name, 'Error');
  assert.equal(result.issue.code, '-2147024874 (0x80070016)');
  assert.match(result.issue.display, /-2147024874 \(0x80070016\)/);
  assert.match(result.issue.display, /The requested object was not found/);
  assert.match(result.issue.display, /不能证明设备缺少该特征/);
});

test('connect discovery returns a found characteristic without an issue', async () => {
  const characteristic = { uuid: 'uuid-fc' };
  const result = await discoverGattCharacteristic({ async getCharacteristic() { return characteristic; } }, 'uuid-fc', 'PSRAM 游标');
  assert.equal(result.characteristic, characteristic);
  assert.equal(result.issue, null);
});
