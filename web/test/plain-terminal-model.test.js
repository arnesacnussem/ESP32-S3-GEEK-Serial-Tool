import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlainTerminalModel } from '../plain-terminal-model.js';

const bytes = text => new TextEncoder().encode(text);
const textOf = model => model.snapshot().join('\n');

test('ANSI CSI, OSC and simple escapes never reach the plain text view', () => {
  const model = createPlainTerminalModel();
  model.feed(bytes('\x1b[31mred\x1b[0m \x1b]0;title\x07ok\x1b(B'));
  model.feed(bytes('\x1b[2Jdone'));
  assert.equal(textOf(model), 'red okdone');
});

test('CR returns to column zero and overwrites, LF appends a line', () => {
  const model = createPlainTerminalModel();
  model.feed(bytes('progress 10%'));
  model.feed(bytes('\rprogress 60%\n'));
  assert.equal(model.snapshot()[0], 'progress 60%');
  model.feed(bytes('next'));
  assert.deepEqual(model.snapshot(), ['progress 60%', 'next']);
});

test('backspace removes the previous character, tab advances to the next 8 columns', () => {
  const model = createPlainTerminalModel();
  model.feed(bytes('ab\bX'));
  assert.equal(model.snapshot()[0], 'aX');
  model.feed(bytes('\n\tZ'));
  assert.equal(model.snapshot()[1], '        Z');
});

test('multi-byte UTF-8 split across reads is decoded as one character', () => {
  const model = createPlainTerminalModel();
  const encoded = bytes('中文');
  model.feed(encoded.slice(0, 1));
  model.feed(encoded.slice(1, 2));
  model.feed(encoded.slice(2));
  assert.equal(model.snapshot()[0], '中文');
});

test('escape sequences split across reads stay in the pending buffer', () => {
  const model = createPlainTerminalModel();
  model.feed(bytes('a\x1b[38;'));
  model.feed(bytes('5;196mb'));
  assert.equal(model.snapshot()[0], 'ab');
});

test('scrollback is bounded and reset clears text and decoder state', () => {
  const model = createPlainTerminalModel({ maxLines: 3 });
  model.feed(bytes('1\n2\n3\n4'));
  assert.deepEqual(model.snapshot(), ['2', '3', '4']);
  model.reset();
  assert.deepEqual(model.snapshot(), ['']);
  model.feed(bytes('重新开始'));
  assert.equal(model.snapshot()[0], '重新开始');
});
