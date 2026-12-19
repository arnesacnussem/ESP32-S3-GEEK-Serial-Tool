import { decompress, init } from '@bokuweb/zstd-wasm';

const RAW_BLOCK_SIZE = 8192;
let initialized;

export function initializeZstd() {
  if (!initialized) initialized = init().catch(error => { initialized = null; throw error; });
  return initialized;
}

export async function decodeZstdBlock(frame, expectedSize) {
  if (!(frame instanceof Uint8Array) || !frame.length ||
      !Number.isInteger(expectedSize) || expectedSize < 1 || expectedSize > RAW_BLOCK_SIZE)
    throw new Error('Zstd 块尺寸无效');
  await initializeZstd();
  let raw;
  // The WASM binding may conservatively size unknown-content-size frames; keep
  // its output allocation bounded to two 8 KiB blocks while still leaving room.
  try { raw = decompress(frame, { defaultHeapSize: RAW_BLOCK_SIZE * 2 }); }
  catch (error) { throw new Error(`Zstd 解码失败：${error.message}`, { cause: error }); }
  if (!(raw instanceof Uint8Array) || raw.length !== expectedSize)
    throw new Error(`Zstd 解压长度不匹配：期望 ${expectedSize}，得到 ${raw?.length ?? '无数据'}`);
  return raw;
}

// Preview frames are self-contained Zstd frames with a pledged content size.
// Keep a strict upper bound because preview is best-effort and must not become
// an unbounded browser allocation.
export async function decodeZstdPreview(frame, maxSize = RAW_BLOCK_SIZE) {
  if (!(frame instanceof Uint8Array) || !frame.length || frame.length > maxSize)
    throw new Error('在线串口终端压缩帧尺寸无效');
  await initializeZstd();
  let raw;
  try { raw = decompress(frame, { defaultHeapSize: maxSize * 2 }); }
  catch (error) { throw new Error(`在线串口终端 Zstd 解码失败：${error.message}`, { cause: error }); }
  if (!(raw instanceof Uint8Array) || raw.length > maxSize)
    throw new Error('在线串口终端解压结果超出限制');
  return raw;
}
