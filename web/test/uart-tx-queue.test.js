import test from 'node:test';
import assert from 'node:assert/strict';
import { createUartTxQueue } from '../uart-tx-queue.js';

const drainMicrotasks = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

test('bounded UART queue sends in BLE-sized ordered chunks', async () => {
  const chunks = [], statuses = [];
  const queue = createUartTxQueue({ send: async bytes => { chunks.push([...bytes]); return bytes.length; },
    maxBytes: 40, onStatus: status => statuses.push(status.queuedBytes) });
  assert.equal(queue.enqueue(Uint8Array.from({ length: 35 }, (_, i) => i)), true);
  await drainMicrotasks();
  assert.deepEqual(chunks.map(chunk => chunk.length), [20, 15]);
  assert.deepEqual(chunks.flat(), Array.from({ length: 35 }, (_, i) => i));
  assert.equal(queue.queuedBytes, 0);
  assert(statuses.includes(35));
  queue.close();
});

test('input over the fixed queue capacity is rejected without partial enqueue', async () => {
  let sent = 0;
  const queue = createUartTxQueue({ send: async bytes => { sent += bytes.length; return bytes.length; }, maxBytes: 8 });
  assert.equal(queue.enqueue(Uint8Array.of(1, 2, 3, 4, 5, 6)), true);
  assert.equal(queue.enqueue(Uint8Array.of(7, 8, 9)), false);
  await drainMicrotasks();
  assert.equal(sent, 6);
  queue.close();
});

test('a failed BLE enqueue drops the remaining volatile queue and does not retry blindly', async () => {
  let attempts = 0, error = null;
  const queue = createUartTxQueue({ send: async () => { attempts++; throw new Error('busy'); }, onError: e => { error = e; } });
  queue.enqueue(Uint8Array.from({ length: 45 }, (_, i) => i));
  await drainMicrotasks();
  assert.equal(attempts, 1);
  assert.match(error.message, /busy/);
  assert.equal(queue.queuedBytes, 0);
});

test('closing while a chunk is in flight prevents later chunks from being sent', async () => {
  let release, calls = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const queue = createUartTxQueue({ send: async bytes => { calls++; await pending; return bytes.length; } });
  queue.enqueue(new Uint8Array(40));
  await Promise.resolve();
  queue.close(); release(); await drainMicrotasks();
  assert.equal(calls, 1);
  assert.equal(queue.queuedBytes, 0);
});
