import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateMeter } from '../uart-rate.js';

test('reports nothing measured before any byte arrives', () => {
  const meter = createRateMeter({ now: () => 0 });
  assert.deepEqual(meter.read(), { rx: 0, tx: 0, measured: false });
});

test('averages each channel separately over the elapsed span', () => {
  let clock = 1000;
  const meter = createRateMeter({ windowMs: 3000, now: () => clock });
  clock = 1000; meter.addRx(100);
  clock = 1500; meter.addRx(100);
  clock = 1500; meter.addTx(50);
  const rate = meter.read();
  assert.equal(rate.measured, true);
  assert.equal(rate.rx, 200 * 1000 / 500);
  assert.equal(rate.tx, 50 * 1000 / 500);
});

test('drops samples older than the window and decays to zero when traffic stops', () => {
  let clock = 0;
  const meter = createRateMeter({ windowMs: 1000, now: () => clock });
  meter.addRx(1000);
  clock = 500; meter.addRx(1000);
  clock = 1000;
  assert.equal(meter.read().rx, 2000);
  clock = 2500;
  const idle = meter.read();
  assert.equal(idle.measured, true);
  assert.equal(idle.rx, 0);
});

test('never divides by a near-zero span', () => {
  let clock = 0;
  const meter = createRateMeter({ windowMs: 3000, minSpanMs: 250, now: () => clock });
  meter.addRx(10);
  clock = 1;
  assert.equal(meter.read().rx, 10 * 1000 / 250);
});

test('merges samples from the same instant and survives reset', () => {
  let clock = 0;
  const meter = createRateMeter({ now: () => clock });
  meter.addRx(10); meter.addRx(5); meter.addTx(3);
  clock = 1000;
  assert.deepEqual(meter.read(), { rx: 15, tx: 3, measured: true });
  meter.reset();
  assert.deepEqual(meter.read(), { rx: 0, tx: 0, measured: false });
});

test('ignores zero, negative and non-finite byte counts', () => {
  let clock = 0;
  const meter = createRateMeter({ now: () => clock });
  meter.addRx(0); meter.addRx(-5); meter.addRx(Number.NaN); meter.addTx(Number.POSITIVE_INFINITY);
  assert.deepEqual(meter.read(), { rx: 0, tx: 0, measured: false });
});

test('rejects a non-positive window', () => {
  assert.throws(() => createRateMeter({ windowMs: 0 }), /invalid rate window/);
  assert.throws(() => createRateMeter({ windowMs: -1 }), /invalid rate window/);
});
