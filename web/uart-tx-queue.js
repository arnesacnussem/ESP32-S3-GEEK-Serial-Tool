// Bounded foreground input queue for the authenticated BLE→UART TX path.
export function createUartTxQueue({ send, maxBytes = 256, chunkSize = 20, onStatus = () => {}, onError = () => {} }) {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 ||
      !Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 20 ||
      typeof send !== 'function') throw new TypeError('invalid UART TX queue configuration');

  const storage = new Uint8Array(maxBytes);
  let head = 0, size = 0, pumping = false, closed = false, generation = 0;

  function status() { onStatus({ queuedBytes: size, capacityBytes: maxBytes }); }

  async function drain() {
    if (pumping || closed) return;
    pumping = true;
    const currentGeneration = generation;
    try {
      while (!closed && generation === currentGeneration && size) {
        const count = Math.min(chunkSize, size);
        const chunk = new Uint8Array(count);
        for (let i = 0; i < count; i++) chunk[i] = storage[(head + i) % maxBytes];
        const accepted = await send(chunk);
        if (closed || generation !== currentGeneration) return;
        if (accepted !== count) throw new Error(`只确认入队 ${accepted ?? 0}/${count} 字节`);
        head = (head + count) % maxBytes;
        size -= count;
        status();
      }
    } catch (error) {
      if (!closed && generation === currentGeneration) {
        size = 0; head = 0; generation++;
        status();
        onError(error);
      }
    } finally {
      pumping = false;
      if (!closed && size) void drain();
    }
  }

  return {
    enqueue(bytes) {
      if (closed || !(bytes instanceof Uint8Array) || bytes.length === 0) return false;
      if (bytes.length > maxBytes - size) return false;
      for (const byte of bytes) storage[(head + size++) % maxBytes] = byte;
      status();
      void drain();
      return true;
    },
    close() {
      closed = true; generation++; size = 0; head = 0;
    },
    get queuedBytes() { return size; },
  };
}
