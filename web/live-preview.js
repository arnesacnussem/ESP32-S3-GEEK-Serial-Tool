import { decodeZstdPreview } from './zstd-codec.js';

// Serialize a whole foreground transaction against individual preview reads.
export function createGattGate() {
  let tail = Promise.resolve();
  return action => {
    const result = tail.then(action);
    tail = result.catch(() => {});
    return result;
  };
}

export function createPreviewDecoder(maxChars = 16384) {
  let decoder = new TextDecoder(), session = null, sequence = null, dropped = 0;
  let text = '', gaps = 0, changes = 0, truncated = false;
  return view => {
    const headerSize = 15, maxResponseSize = 512;
    if (view.byteLength < headerSize || view.byteLength > maxResponseSize) throw new Error('在线串口终端响应长度错误');
    const n = view.getUint16(1, true);
    if (n > maxResponseSize - headerSize || view.byteLength !== headerSize + n) throw new Error('在线串口终端载荷长度错误');
    const status = view.getUint8(0);
    if (status === 1) return null;
    if (status === 2) throw new Error('在线串口终端未授权或会话不可用，请检查配对');
    if (status !== 0 && status !== 3) throw new Error(`未知在线串口终端状态 ${status}`);
    const nextSession = view.getUint32(3, true), nextSequence = view.getUint32(7, true), nextDropped = view.getUint32(11, true);
    if (nextSession === 0) throw new Error('在线串口终端响应格式错误');
    if (session !== nextSession) {
      if (session !== null) changes++;
      session = nextSession; sequence = null; dropped = 0; text = ''; gaps = 0; truncated = false;
      decoder = new TextDecoder();
    }
    if (sequence !== null) {
      const expected = (sequence + (n ? 1 : 0)) >>> 0;
      if (nextSequence !== expected) { gaps++; decoder = new TextDecoder(); }
    }
    if (nextDropped < dropped) throw new Error('在线串口终端丢弃计数异常');
    sequence = nextSequence; dropped = nextDropped;
    const payload = new Uint8Array(view.buffer, view.byteOffset + headerSize, n).slice();
    if (status === 3) {
      return decodeZstdPreview(payload).then(raw => {
        text += decoder.decode(raw, { stream: true });
        if (text.length > maxChars) {
          text = text.slice(text.length - maxChars);
          if (text.length && text.charCodeAt(0) >= 0xdc00 && text.charCodeAt(0) <= 0xdfff) text = text.slice(1);
          truncated = true;
        }
        return { session, sequence, dropped, text, gaps, changes, truncated, compressed: true, rawBytes: raw.length, bytes: raw };
      });
    }
    text += decoder.decode(payload, { stream: true });
    if (text.length > maxChars) {
      text = text.slice(text.length - maxChars);
      if (text.length && text.charCodeAt(0) >= 0xdc00 && text.charCodeAt(0) <= 0xdfff) text = text.slice(1);
      truncated = true;
    }
    return { session, sequence, dropped, text, gaps, changes, truncated, compressed: false, bytes: payload };
  };
}

// stop() invalidates queued and in-flight reads; an already issued BLE read cannot
// be cancelled, but its result is discarded and it still holds the GATT gate.
export function createLivePreview({ characteristic, gate, onUpdate, onBytes, onError, resetOnStart = false, interval = 0, schedule = setTimeout, cancel = clearTimeout }) {
  let active = false, token = 0, timer = null;
  function stop() { active = false; token++; if (timer !== null) cancel(timer); timer = null; }
  function start() {
    if (active) return;
    active = true; const run = ++token; const decode = createPreviewDecoder();
    async function poll() {
      timer = null;
      try {
        const view = await gate(async () => {
          if (!active || token !== run) return null;
          return characteristic.readValue();
        });
        if (!active || token !== run) return;
        if (view) {
          const state = await decode(view);
          if (state) {
            onUpdate(state);
            if (onBytes && state.bytes?.length) onBytes(state.bytes.slice(), state);
          }
        }
        timer = schedule(poll, interval);
      } catch (e) {
        if (!active || token !== run) return;
        stop(); onError(e);
      }
    }
    if (resetOnStart) {
      gate(async () => {
        if (!active || token !== run) return;
        await characteristic.writeValueWithResponse(Uint8Array.of(1));
      }).then(() => { if (active && token === run) poll(); }).catch(e => {
        if (active && token === run) { stop(); onError(e); }
      });
    } else poll();
  }
  return { start, stop };
}
