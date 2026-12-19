import test from 'node:test';
import assert from 'node:assert/strict';
import { createTerminalNewlines } from '../terminal-newlines.js';

const encoder = new TextEncoder(), decoder = new TextDecoder();
function run(mode, chunks) {
  const normalizer = createTerminalNewlines(mode), output = [];
  for (const chunk of chunks) output.push(...normalizer.write(typeof chunk === 'string' ? encoder.encode(chunk) : chunk));
  return Uint8Array.from(output);
}
function everySplit(mode, input, expected) {
  const bytes = encoder.encode(input);
  for (let at = 0; at <= bytes.length; at++) {
    assert.equal(decoder.decode(run(mode, [bytes.slice(0, at), bytes.slice(at)])), expected, `split ${at}`);
  }
}

test('auto recognises LF and CRLF across packets without breaking CR progress updates', () => {
  everySplit('auto', 'one\ntwo\r\n50%\r60%\r', 'one\r\ntwo\r\n50%\r60%\r');
  everySplit('lf', 'one\ntwo\r\n50%\r60%', 'one\r\ntwo\r\n50%\r60%');
});
test('manual CR mode turns CR and CRLF into one newline even across packets', () => {
  everySplit('cr', 'one\rtwo\r\nthree\nfour\r', 'one\r\ntwo\r\nthree\nfour\r\n');
});
test('manual CRLF and raw preserve input including isolated control characters', () => {
  for (const mode of ['crlf', 'raw']) everySplit(mode, 'one\ntwo\r\n50%\r60%', 'one\ntwo\r\n50%\r60%');
  const binary = Uint8Array.of(0xff, 0xe4, 0xb8, 0xad, 0x0a);
  assert.deepEqual(run('raw', [binary.slice(0, 2), binary.slice(2)]), binary);
});
test('ANSI CSI and OSC/DCS strings stay byte-exact even with embedded CR/LF and fragmented terminators', () => {
  const input = '\x1b[31mred\x1b[0m\n\x1b]0;title\nraw\r\x07\x1bPpayload\x07\r\n\x1b\\end\n';
  const expected = '\x1b[31mred\x1b[0m\r\n\x1b]0;title\nraw\r\x07\x1bPpayload\x07\r\n\x1b\\end\r\n';
  everySplit('auto', input, expected);
  const bytes = encoder.encode(input);
  assert.equal(decoder.decode(run('auto', [...bytes].map(byte => Uint8Array.of(byte)))), expected);
});
test('changing mode clears line-boundary state but preserves an in-flight ANSI string', () => {
  const stream = createTerminalNewlines('cr');
  assert.equal(decoder.decode(stream.write(encoder.encode('A\r'))), 'A\r\n');
  stream.setMode('auto');
  assert.equal(decoder.decode(stream.write(encoder.encode('\n\x1b]title'))), '\r\n\x1b]title');
  stream.setMode('cr');
  assert.equal(decoder.decode(stream.write(encoder.encode('\r\x07B\r'))), '\r\x07B\r\n');
  stream.reset();
  assert.equal(decoder.decode(stream.write(encoder.encode('\n'))), '\n');
});
