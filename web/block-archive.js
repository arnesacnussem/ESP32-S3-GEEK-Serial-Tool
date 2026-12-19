import { crc32 } from './crc32.js';
import { decodeZstdBlock } from './zstd-codec.js';

export const ARCHIVE_HEADER_SIZE = 52;
export const BLOCK_HEADER_SIZE = 32;
export const RAW_BLOCK_SIZE = 8192;
export const CODEC_RAW = 0;
export const CODEC_ZSTD = 1;
export const CODEC_GAP = 2;
export const ARCHIVE_HAS_GAPS = 1;

const read64 = (view, offset) => view.getBigUint64(offset, true);
const read32 = (view, offset) => view.getUint32(offset, true);

function sameBytes(bytes, offset, text) {
  return text.split('').every((char, index) => bytes[offset + index] === char.charCodeAt(0));
}

export function encodeArchiveHeader(header) {
  const bytes = new Uint8Array(ARCHIVE_HEADER_SIZE), view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('GZC1'), 0);
  view.setUint16(4, 1, true); view.setUint16(6, ARCHIVE_HEADER_SIZE, true);
  view.setBigUint64(8, BigInt(header.rawStart), true); view.setBigUint64(16, BigInt(header.rawEnd), true);
  view.setBigUint64(24, BigInt(header.rawDataBytes), true); view.setUint32(32, header.rawCrc32, true);
  view.setUint32(36, header.blockCount, true); view.setUint32(40, header.bodySize, true);
  view.setUint32(44, header.flags || 0, true); view.setUint32(48, crc32(bytes.subarray(0, 48)), true);
  return bytes;
}

export function encodeBlockHeader(block) {
  const bytes = new Uint8Array(BLOCK_HEADER_SIZE), view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('BLK1'), 0); view.setUint8(4, block.codec);
  view.setBigUint64(8, BigInt(block.rawOffset), true); view.setUint32(16, block.rawSize, true);
  view.setUint32(20, block.storedSize, true); view.setUint32(24, block.rawCrc32, true);
  view.setUint32(28, crc32(bytes.subarray(0, 28)), true);
  return bytes;
}

export function decodeArchiveHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== ARCHIVE_HEADER_SIZE)
    throw new Error('GZC 文件头长度错误');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!sameBytes(bytes, 0, 'GZC1') || view.getUint16(4, true) !== 1 ||
      view.getUint16(6, true) !== ARCHIVE_HEADER_SIZE || crc32(bytes.subarray(0, 48)) !== read32(view, 48))
    throw new Error('GZC 文件头版本或 CRC32 错误');
  const header = {
    rawStart: read64(view, 8), rawEnd: read64(view, 16), rawDataBytes: read64(view, 24),
    rawCrc32: read32(view, 32), blockCount: read32(view, 36), bodySize: read32(view, 40),
    flags: read32(view, 44),
  };
  if (header.rawEnd < header.rawStart || header.rawDataBytes > header.rawEnd - header.rawStart ||
      (header.flags & ~ARCHIVE_HAS_GAPS)) throw new Error('GZC 文件头范围或标志无效');
  return header;
}

export function decodeBlockHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== BLOCK_HEADER_SIZE)
    throw new Error('压缩块头长度错误');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!sameBytes(bytes, 0, 'BLK1') || bytes[5] || view.getUint16(6, true) !== 0 ||
      crc32(bytes.subarray(0, 28)) !== read32(view, 28)) throw new Error('压缩块头 CRC32 错误');
  const block = { codec: bytes[4], rawOffset: read64(view, 8), rawSize: read32(view, 16),
    storedSize: read32(view, 20), rawCrc32: read32(view, 24) };
  if (block.codec === CODEC_GAP) {
    if (!block.rawSize || block.storedSize || block.rawCrc32) throw new Error('丢失区间记录格式错误');
  } else if (block.codec === CODEC_RAW) {
    if (!block.rawSize || block.rawSize > RAW_BLOCK_SIZE || block.storedSize !== block.rawSize)
      throw new Error('原始块长度错误');
  } else if (block.codec === CODEC_ZSTD) {
    if (!block.rawSize || block.rawSize > RAW_BLOCK_SIZE || !block.storedSize || block.storedSize >= block.rawSize)
      throw new Error('Zstd 块长度错误');
  } else throw new Error(`未知块编码 ${block.codec}`);
  return block;
}

function crc32Combine(first, second, secondLength) {
  if (!secondLength) return first >>> 0;
  const times = (matrix, vector) => {
    let sum = 0, n = 0;
    while (vector) { if (vector & 1) sum ^= matrix[n]; vector >>>= 1; n++; }
    return sum >>> 0;
  };
  const square = matrix => matrix.map(row => times(matrix, row));
  let odd = new Uint32Array(32), even = new Uint32Array(32);
  odd[0] = 0xedb88320;
  let row = 1;
  for (let n = 1; n < 32; n++) { odd[n] = row; row <<= 1; }
  even = square(odd); odd = square(even);
  do {
    even = square(odd);
    if (secondLength % 2) first = times(even, first);
    secondLength = Math.floor(secondLength / 2);
    if (!secondLength) break;
    odd = square(even);
    if (secondLength % 2) first = times(odd, first);
    secondLength = Math.floor(secondLength / 2);
  } while (secondLength);
  return (first ^ second) >>> 0;
}

export class BlockArchiveDecoder {
  constructor({ streamOffset = 0, rawBase = 0n, expectedHeader = null,
    prefixBytes = new Uint8Array(), prefixBlocks = 0, gapCode = 'CAPTURE_GAP' }) {
    this.streamOffset = streamOffset;
    this.pendingOffset = streamOffset;
    this.pending = new Uint8Array();
    this.expectedHeader = expectedHeader;
    this.gapCode = gapCode;
    this.header = expectedHeader;
    this.needsHeader = streamOffset === 0;
    this.rawBase = BigInt(rawBase);
    this.rawCursor = this.needsHeader ? null : this.rawBase + BigInt(prefixBytes.length);
    this.rawDataBytes = BigInt(prefixBytes.length);
    this.rawCrc32 = prefixBytes.length ? crc32(prefixBytes) : 0;
    this.blockCount = prefixBlocks;
    this.lastCompleteTransportOffset = streamOffset;
    this.rawBytesThisSegment = 0;
    this.gap = false;
  }

  async feed(bytes, transportOffset) {
    if (!(bytes instanceof Uint8Array) || transportOffset !== this.streamOffset)
      throw new Error('压缩流偏移不连续');
    const joined = new Uint8Array(this.pending.length + bytes.length);
    joined.set(this.pending); joined.set(bytes, this.pending.length);
    this.pending = joined;
    this.streamOffset += bytes.length;
    const completed = [];

    if (this.needsHeader) {
      if (this.pending.length < ARCHIVE_HEADER_SIZE) return completed;
      this.header = decodeArchiveHeader(this.pending.subarray(0, ARCHIVE_HEADER_SIZE));
      if (this.header.flags & ARCHIVE_HAS_GAPS) {
        const error = new Error('捕获档案包含已记录的数据缺口，不能作为完整日志导出');
        error.code = this.gapCode; throw error;
      }
      if (this.expectedHeader && (this.header.rawStart !== this.expectedHeader.rawStart ||
          this.header.rawEnd !== this.expectedHeader.rawEnd || this.header.rawDataBytes !== this.expectedHeader.rawDataBytes ||
          this.header.rawCrc32 !== this.expectedHeader.rawCrc32 || this.header.blockCount !== this.expectedHeader.blockCount ||
          this.header.bodySize !== this.expectedHeader.bodySize))
        throw new Error('传输中的 GZC 头与已读取文件身份不一致');
      if (this.header.rawStart !== this.rawBase)
        throw new Error('捕获档案起始游标与请求身份不匹配');
      this.rawCursor = this.header.rawStart;
      this.pending = this.pending.slice(ARCHIVE_HEADER_SIZE);
      this.pendingOffset += ARCHIVE_HEADER_SIZE;
      this.needsHeader = false;
      this.lastCompleteTransportOffset = this.pendingOffset;
    }
    if (!this.header) throw new Error('续传缺少已验证的 GZC 档案头');

    while (this.pending.length >= BLOCK_HEADER_SIZE) {
      const headerBytes = this.pending.subarray(0, BLOCK_HEADER_SIZE);
      const block = decodeBlockHeader(headerBytes);
      if (block.codec === CODEC_GAP) {
        this.gap = true;
        const error = new Error(`捕获区间 ${block.rawOffset}..${block.rawOffset + BigInt(block.rawSize)} 明确标记为丢失`);
        error.code = this.gapCode; throw error;
      }
      if (block.rawOffset !== this.rawCursor)
        throw new Error(`捕获块游标不连续：期望 ${this.rawCursor}，收到 ${block.rawOffset}`);
      const recordSize = BLOCK_HEADER_SIZE + block.storedSize;
      if (this.pending.length < recordSize) break;
      const payload = this.pending.slice(BLOCK_HEADER_SIZE, recordSize);
      const raw = block.codec === CODEC_RAW ? payload : await decodeZstdBlock(payload, block.rawSize);
      if (crc32(raw) !== block.rawCrc32) throw new Error(`原始块 CRC32 校验失败，游标 ${block.rawOffset}`);
      const encodedStart = this.pendingOffset;
      const encodedEnd = encodedStart + recordSize;
      completed.push({ offset: Number(block.rawOffset - this.header.rawStart),
        rawOffset: block.rawOffset, bytes: raw, crc32: block.rawCrc32,
        encodedStart, encodedEnd, codec: block.codec });
      this.rawCrc32 = this.rawDataBytes ? crc32Combine(this.rawCrc32, block.rawCrc32, block.rawSize) : block.rawCrc32;
      this.rawDataBytes += BigInt(block.rawSize);
      this.rawBytesThisSegment += block.rawSize;
      this.rawCursor += BigInt(block.rawSize);
      this.blockCount++;
      this.pending = this.pending.slice(recordSize);
      this.pendingOffset = encodedEnd;
      this.lastCompleteTransportOffset = encodedEnd;
    }
    return completed;
  }

  finish(encodedSize) {
    if (!this.header || this.needsHeader || this.pending.length || this.streamOffset !== encodedSize ||
        encodedSize !== ARCHIVE_HEADER_SIZE + this.header.bodySize)
      throw new Error('GZC 档案存在截断或长度不匹配');
    if (this.rawCursor !== this.header.rawEnd || this.rawDataBytes !== this.header.rawDataBytes ||
        this.blockCount !== this.header.blockCount || this.rawCrc32 !== this.header.rawCrc32)
      throw new Error('GZC 原始长度、块数或总 CRC32 校验失败');
    return this.header;
  }
}
