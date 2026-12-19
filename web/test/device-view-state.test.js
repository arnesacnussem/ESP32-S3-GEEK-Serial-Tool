import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { captureReadback, startStatusPolling } from '../device-view-state.js';

test('status page no longer parses or displays the removed startup stage', async () => {
  const source = await readFile(new URL('../src.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /启动阶段|data\.stage|const stages\s*=/);
});

test('manual PSRAM download commits the stage before beginning a snapshot', async () => {
  const source = await readFile(new URL('../../src/main.cpp', import.meta.url), 'utf8');
  const begin = source.indexOf('void processDownload()');
  const end = source.indexOf('void pumpDownloadNotifications()', begin);
  assert.ok(begin >= 0 && end > begin);
  // The sealed tail is compressed inline so the frozen snapshot already holds
  // its encoded block; normal capture still only dispatches asynchronously.
  assert.match(source.slice(begin, end), /beginManual\(snapshot, rawCursor,[\s\S]*?appendCaptureStageLocked\(true\)/);
  assert.match(source, /bool appendCaptureStageLocked\(bool compressInline\)/);
  assert.match(source, /ZSTD_compress2\(zstdContext, zstdOutput, zstdOutputCapacity, rawBlockStage, size\)/);
});

test('UART status display uses settings readback as its source of truth and flags stale SyncInfo', () => {
  assert.deepEqual(captureReadback({ uartCaptureEnabled: false }, { captureEnabled: true }), {
    enabled: false, mismatch: true, label: 'UART 已暂停',
  });
  assert.deepEqual(captureReadback({ uartCaptureEnabled: true }, { captureEnabled: false }), {
    enabled: true, mismatch: true, label: 'UART 接收中',
  });
});

test('UART status readbacks agree after pause and resume; missing settings remain unknown', () => {
  assert.deepEqual(captureReadback({ uartCaptureEnabled: false }, { captureEnabled: false }), {
    enabled: false, mismatch: false, label: 'UART 已暂停',
  });
  assert.deepEqual(captureReadback({ uartCaptureEnabled: true }, { captureEnabled: true }), {
    enabled: true, mismatch: false, label: 'UART 接收中',
  });
  assert.deepEqual(captureReadback(null, { captureEnabled: true }), {
    enabled: null, mismatch: false, label: 'UART 状态未知',
  });
});

test('automatic polling schedules 100ms and never piles up while a read is blocked', async () => {
  let tick, release, count = 0, cancelled = false;
  const stop = startStatusPolling({
    gate: action => action(),
    read: () => { count++; return new Promise(resolve => { release = resolve; }); },
    schedule: (fn, ms) => { assert.equal(ms, 100); tick = fn; return 1; },
    cancel: id => { assert.equal(id, 1); cancelled = true; },
  });
  tick(); tick(); tick();
  assert.equal(count, 1);
  release(); await new Promise(resolve => setImmediate(resolve));
  tick(); assert.equal(count, 2);
  stop(); assert.equal(cancelled, true);
  release();
});
