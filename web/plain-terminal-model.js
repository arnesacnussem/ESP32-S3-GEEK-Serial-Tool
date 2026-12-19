// Plain-text rendering for the alternate UART terminal. It intentionally keeps
// only what a simple log-like terminal needs: ANSI control strings are dropped,
// CR returns to column 0, LF starts a line, and the scrollback is bounded.

export function createPlainTerminalModel({ maxLines = 2000, maxLineLength = 20000 } = {}) {
  let decoder = new TextDecoder();
  let pending = '';
  let lines = [''];
  let cursor = 0;

  function trim() {
    if (lines.length > maxLines) lines.splice(0, lines.length - maxLines);
    const current = lines[lines.length - 1];
    if (current.length > maxLineLength) lines[lines.length - 1] = current.slice(0, maxLineLength);
  }

  function append(text) {
    const line = lines[lines.length - 1];
    if (line.length >= maxLineLength) { cursor += text.length; return; }
    lines[lines.length - 1] = line.slice(0, cursor) + text + line.slice(cursor + text.length);
    cursor += text.length;
  }

  function newline() {
    lines.push('');
    cursor = 0;
    trim();
  }

  function consume(text) {
    let index = 0;
    while (index < text.length) {
      const code = text.charCodeAt(index);
      if (code === 0x1b) {
        if (index + 1 >= text.length) { pending = text.slice(index); return; }
        const next = text[index + 1];
        if (next === '[') {
          let end = index + 2;
          while (end < text.length) {
            const value = text.charCodeAt(end);
            if (value >= 0x40 && value <= 0x7e) break;
            end++;
          }
          if (end >= text.length) { pending = text.slice(index); return; }
          index = end + 1;
          continue;
        }
        if (next === ']' || ['P', 'X', '^', '_'].includes(next)) {
          let end = index + 2;
          while (end < text.length) {
            if (text.charCodeAt(end) === 0x07) { end++; break; }
            if (text.charCodeAt(end) === 0x1b && text[end + 1] === '\\') { end += 2; break; }
            end++;
          }
          if (end >= text.length) { pending = text.slice(index); return; }
          index = end;
          continue;
        }
        // Simple escape: intermediates (0x20-0x2f), then one final byte.
        let end = index + 1;
        while (end < text.length && text.charCodeAt(end) >= 0x20 && text.charCodeAt(end) <= 0x2f) end++;
        if (end >= text.length) { pending = text.slice(index); return; }
        index = end + 1;
        continue;
      }
      if (code === 0x0a) { newline(); index++; continue; }
      if (code === 0x0d) { cursor = 0; index++; continue; }
      if (code === 0x08) {
        if (cursor > 0) {
          const line = lines[lines.length - 1];
          lines[lines.length - 1] = line.slice(0, cursor - 1) + line.slice(cursor);
          cursor--;
        }
        index++;
        continue;
      }
      if (code === 0x09) {
        const line = lines[lines.length - 1];
        const spaces = 8 - (line.length % 8);
        append(' '.repeat(spaces));
        index++;
        continue;
      }
      if (code < 0x20 || code === 0x7f) { index++; continue; }
      append(text[index]);
      index++;
    }
    pending = '';
    trim();
  }

  function feed(bytes) {
    if (!bytes || !bytes.length) return;
    const text = decoder.decode(bytes, { stream: true });
    if (!text && !pending) return;
    const combined = pending + text;
    pending = '';
    consume(combined);
  }

  function snapshot() { return lines.slice(); }
  function text() { return lines.join('\n'); }
  function reset() {
    decoder = new TextDecoder();
    pending = '';
    lines = [''];
    cursor = 0;
  }

  return { feed, snapshot, text, reset };
}
