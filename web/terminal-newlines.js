// Display-only byte transformation. ANSI escape/control strings are passed
// through unchanged, including when they span notifications.
export function createTerminalNewlines(initialMode = 'auto') {
  let mode = initialMode, state = 'text', stringKind = 'string', afterCR = false, suppressLF = false;
  function setMode(next) { mode = next; afterCR = false; suppressLF = false; }
  function reset() { state = 'text'; afterCR = false; suppressLF = false; }
  function write(input) {
    const out = [];
    for (const byte of input) {
      if (state !== 'text') {
        out.push(byte);
        if (state === 'escape') {
          if (byte === 0x5b) state = 'csi';
          else if (byte === 0x5d) state = 'osc';
          else if ([0x50, 0x58, 0x5e, 0x5f].includes(byte)) state = 'string';
          else if (byte >= 0x30 && byte <= 0x7e) state = 'text';
        } else if (state === 'csi') {
          if (byte === 0x1b) state = 'escape';
          else if (byte >= 0x40 && byte <= 0x7e) state = 'text';
        } else if (state === 'string' || state === 'osc') {
          if (byte === 0x07 && state === 'osc') state = 'text';
          else if (byte === 0x1b) { stringKind = state; state = 'string-escape'; }
        } else if (state === 'string-escape') {
          state = byte === 0x5c || (byte === 0x07 && stringKind === 'osc') ? 'text' : byte === 0x1b ? 'string-escape' : stringKind;
        }
        continue;
      }
      if (byte === 0x1b) {
        afterCR = false; suppressLF = false; state = 'escape'; out.push(byte); continue;
      }
      if (mode === 'cr' && suppressLF && byte === 0x0a) { suppressLF = false; continue; }
      suppressLF = false;
      if ((mode === 'auto' || mode === 'lf') && byte === 0x0a && !afterCR) out.push(0x0d);
      out.push(byte);
      if (mode === 'cr' && byte === 0x0d) { out.push(0x0a); suppressLF = true; }
      afterCR = byte === 0x0d;
    }
    return Uint8Array.from(out);
  }
  return { write, setMode, reset };
}
