import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import 'fake-indexeddb/auto';
import { openArtifactStore } from '../artifact-store.js';
import { sha256Hex } from '../download.js';
import { decodeCachedText, localTimestamp, textDownloadName } from '../cached-text.js';

test('verified IndexedDB chunks are decoded together and invalid bytes are replaced on download', async () => {
  const store = await openArtifactStore({ name: 'cached-utf8-complete-test' });
  const first = Uint8Array.of(0x41, 0xe4), second = Uint8Array.of(0xb8, 0xad, 0xff, 0x0a);
  const raw = Uint8Array.of(...first, ...second), hash = await sha256Hex(raw);
  const record = await store.createTransfer({ deviceKey: 'test', source: 'flash', identity: hash, name: 'x.bin', expectedSize: raw.length });
  await store.appendVerifiedWindow(record.id, 0, [{ offset: 0, bytes: first }]);
  await store.appendVerifiedWindow(record.id, first.length, [{ offset: first.length, bytes: second }]);
  await store.finalizeTransfer(record.id, { fingerprint: hash, integrity: 'verified' });
  const cached = await store.readTransfer(record.id, { requireComplete: true });
  const text = decodeCachedText(cached.bytes);
  assert.equal(text, 'A中�\n');
  assert.deepEqual([...new TextEncoder().encode(text)], [0x41, 0xe4, 0xb8, 0xad, 0xef, 0xbf, 0xbd, 0x0a]);
  assert.deepEqual([...(await store.readTransfer(record.id, { requireComplete: true })).bytes], [...raw]);
  store.close();
});

test('local timestamp and text download filename use local time and safe characters', () => {
  const original = process.env.TZ;
  try {
    process.env.TZ = 'America/Los_Angeles';
    const date = new Date('2026-01-01T03:04:05Z');
    assert.equal(localTimestamp(date), '2025-12-31_19-04-05');
    assert.equal(textDownloadName('psram:bad/name.bin', 'id:42', date), 'psram_bad_name_2025-12-31_19-04-05_id_42.txt');
  } finally { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; }
});

test('viewer renders React text, never HTML', async () => {
  const source = await readFile(new URL('../src.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /dangerouslySetInnerHTML/);
});
