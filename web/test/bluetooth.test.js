import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { requestCaptureDevice } from '../bluetooth.js';

test('filters nearby devices by the capture service', async () => {
  const service = '2c7618f0-5c62-48fb-97de-472dbe126801';
  const device = { name: 'GEEK-Capture' };
  let options;
  const bluetooth = { async requestDevice(value) { options = value; return device; } };

  assert.equal(await requestCaptureDevice(bluetooth, service), device);
  assert.deepEqual(options, { filters: [{ services: [service] }] });
});

test('the app requests devices using the capture service filter', async () => {
  const source = await readFile(new URL('../src.jsx', import.meta.url), 'utf8');
  assert.match(source, /navigator\.bluetooth\.requestDevice\(\{\s*filters:\s*\[\{\s*services:\s*\[SERVICE\]\s*\}\]\s*\}\)/);
});

test('the page icon is an inlined SVG so the single-file build keeps it', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const match = html.match(/<link rel="icon" type="image\/svg\+xml" href="(data:image\/svg\+xml,[^"]+)">/);
  assert.ok(match, 'index.html must declare an inline SVG favicon');
  const svg = decodeURIComponent(match[1].slice('data:image/svg+xml,'.length));
  // Same rounded green tile and USB glyph as the console header.
  assert.match(svg, /<rect width="36" height="36" rx="12" fill="#a2edaa"\/>/);
  assert.match(svg, /stroke="#0d1415"/);
  assert.equal((svg.match(/<path/g) || []).length, 5);
  assert.equal((svg.match(/<circle/g) || []).length, 2);
  assert.match(html, /<link rel="icon" href="favicon\.ico" sizes="any">/);
});
