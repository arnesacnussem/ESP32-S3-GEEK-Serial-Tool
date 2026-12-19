import test from 'node:test';
import assert from 'node:assert/strict';
import { dismissTransferResult, formatBytes, formatEta, TransferMeter } from '../transfer-progress.js';

test('dismiss hides only finished results and never changes an active transfer', () => {
  const active = { state: 'active', completed: 12 };
  assert.strictEqual(dismissTransferResult(active), active);
  assert.equal(dismissTransferResult({ state: 'complete' }), null);
  assert.equal(dismissTransferResult({ state: 'incomplete' }), null);
});

test('known transfer reports bounded percent, current/average rate and ETA', () => {
  let now = 0;
  const meter = new TransferMeter(() => now);
  meter.reset(1000);
  now = 1000;
  let status = meter.update(500);
  assert.equal(status.percent, 50);
  assert.equal(status.averageRate, 500);
  assert.equal(status.etaSeconds, 1);
  now = 2000;
  status = meter.update(1000);
  assert.equal(status.percent, 100);
  assert.equal(status.averageRate, 500);
  assert.equal(status.etaSeconds, 0);
});

test('resumed offset is not counted as bytes transferred this attempt', () => {
  let now = 0;
  const meter = new TransferMeter(() => now);
  meter.reset(2000, 1000);
  now = 2000;
  const status = meter.update(1250);
  assert.equal(status.percent, 62.5);
  assert.equal(status.transferred, 250);
  assert.equal(status.averageRate, 125);
  assert.equal(status.etaSeconds, 6);
});

test('unknown length has no invented percentage or ETA', () => {
  let now = 0;
  const meter = new TransferMeter(() => now);
  meter.reset(null);
  now = 1000;
  const status = meter.update(500, null);
  assert.equal(status.total, null);
  assert.equal(status.percent, null);
  assert.equal(status.etaSeconds, null);
  assert.equal(status.averageRate, 500);
});

test('formatting never emits negative/unknown fake rates', () => {
  assert.equal(formatBytes(1024), '1.0 KiB');
  assert.equal(formatBytes(NaN), '—');
  assert.equal(formatEta(75), '2 分');
  assert.equal(formatEta(null), '—');
});
