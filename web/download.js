// BLE block-archive protocol v4: bounded notifications, cumulative offset ACKs.
import { crc32 } from './crc32.js';
export { crc32 } from './crc32.js';
import { ARCHIVE_HEADER_SIZE, BlockArchiveDecoder, decodeArchiveHeader, ARCHIVE_HAS_GAPS } from './block-archive.js';

const VERSION = 4, HEADER_SIZE = 16, MAX_RESPONSE_SIZE = 512;
const MAX_CHUNK = MAX_RESPONSE_SIZE - HEADER_SIZE, MAX_WINDOW = 4, MAX_NOTIFY_QUEUE = 8;
const OP_INFO = 0, OP_LIST = 1, OP_STREAM = 2, OP_ACK = 3;
const ACK_START = 1, ACK_RETRY = 2, ACK_FINISH = 4, ACK_CANCEL = 8;
const RESULT_PENDING = 0, RESULT_OK = 1, RESULT_BUSY = 5, RESULT_END = 2, RESULT_READY = 7;
const RESULT_FILE_INFO = 8, RESULT_DELETED = 9;
const INFO_FINGERPRINT = 1, INFO_DELETE = 2, INFO_ARCHIVE_META = 4;
const STREAM_REQUIRE_IDENTITY = 1, STREAM_PSRAM_SYNC = 2;
const MAX_RETRIES = 3, NOTIFICATION_TIMEOUT_MS = 1500;
const errors = { 3: '请求参数无效', 4: '设备未授权，请检查配对并重新连接',
  5: '设备忙，请稍后重试', 6: '设备读取日志失败', 10: '指定日志不存在',
  11: '日志身份发生变化，旧续传数据不能拼接；请从头重新读取', 12: 'PSRAM 同步出现覆盖缺口，需要重新开始一个数据段',
  13: 'PSRAM 快照因数据变化失效；请检查保留范围后重试' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const notificationSubscriptions = new WeakMap();

function hex(bytes) { return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join(''); }

export async function sha256Hex(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('SHA-256 input must be Uint8Array');
  if (!globalThis.crypto?.subtle) throw new Error('此安全上下文不支持 SHA-256，无法验证文件身份');
  return hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)));
}

export function logFileName(id) {
  return `log_${String(id).padStart(2, '0')}.gzc`;
}
export function rawLogFileName(id) { return `log_${String(id).padStart(2, '0')}.txt`; }

function encodeRequest(op, file, offset = 0, maxPayload = 0, window = 0, flags = 0) {
  const buffer = new ArrayBuffer(12), view = new DataView(buffer);
  view.setUint8(0, VERSION); view.setUint8(1, op); view.setUint16(2, file, true);
  view.setUint32(4, offset, true); view.setUint16(8, maxPayload, true);
  view.setUint8(10, window); view.setUint8(11, flags);
  return view;
}

function decodeFrame(view) {
  if (!(view instanceof DataView) || view.byteLength < HEADER_SIZE ||
      view.byteLength > MAX_RESPONSE_SIZE || view.getUint8(0) !== VERSION)
    throw new Error('设备通知格式或协议版本错误');
  const selector = view.getUint16(2, true), op = selector >>> 14;
  if (op !== OP_INFO && (op < OP_LIST || op > OP_ACK)) throw new Error('设备通知操作码错误');
  return {
    op, file: selector & 0x3fff, result: view.getUint8(1),
    offset: view.getUint32(4, true), size: view.getUint32(8, true),
    crc: view.getUint32(12, true),
    data: new Uint8Array(view.buffer, view.byteOffset + HEADER_SIZE, view.byteLength - HEADER_SIZE).slice()
  };
}

async function ensureNotifications(response) {
  let pending = notificationSubscriptions.get(response);
  if (!pending) {
    pending = Promise.resolve().then(() => response.startNotifications());
    notificationSubscriptions.set(response, pending);
    pending.catch(() => {
      if (notificationSubscriptions.get(response) === pending) notificationSubscriptions.delete(response);
    });
  }
  return pending;
}

function createInbox(response, checkConnection) {
  const queued = [], waiters = [];
  let fault = null, closed = false;
  function fail(error) {
    if (fault) return;
    fault = error;
    while (waiters.length) {
      const waiter = waiters.shift(); clearTimeout(waiter.timer); waiter.reject(error);
    }
  }
  const onValue = event => {
    if (closed || fault) return;
    let frame;
    try { frame = decodeFrame(event.target.value); }
    catch (error) { fail(error); return; }
    if (waiters.length) {
      const waiter = waiters.shift(); clearTimeout(waiter.timer); waiter.resolve(frame);
    } else if (queued.length < MAX_NOTIFY_QUEUE) queued.push(frame);
    else fail(new Error('通知队列已满，已停止下载以避免丢块'));
  };
  response.addEventListener('characteristicvaluechanged', onValue);
  return {
    next(timeoutMs) {
      checkConnection();
      if (fault) return Promise.reject(fault);
      if (queued.length) return Promise.resolve(queued.shift());
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject, timer: null };
        waiter.timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          try { checkConnection(); } catch (error) { reject(error); return; }
          reject(new Error('设备通知超时'));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    close() {
      if (closed) return;
      closed = true;
      response.removeEventListener('characteristicvaluechanged', onValue);
      fail(new Error('通知监听已关闭'));
    },
    cancel(error = new Error('传输已停止')) { fail(error); }
  };
}

function resultError(frame) {
  const error = new Error(errors[frame.result] || `设备返回未知状态 ${frame.result}`);
  if (frame.result === 11) error.code = 'FILE_IDENTITY_CHANGED';
  else if (frame.result === 12) error.code = 'PSRAM_GAP';
  else if (frame.result === 13) error.code = 'PSRAM_SNAPSHOT_CHANGED';
  else if (frame.result === 5) error.code = 'DEVICE_BUSY';
  return error;
}

export function createClient(control, response, isActive = () => true, delay = sleep, options = {}) {
  const timeoutMs = options.notificationTimeoutMs ?? NOTIFICATION_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? MAX_RETRIES;
  const gatt = options.gate ?? (action => action());
  const checkConnection = () => { if (!isActive()) throw new Error('蓝牙连接已断开'); };
  const write = async request => {
    checkConnection();
    await gatt(() => control.writeValueWithResponse(request));
    checkConnection();
  };
  const sendAck = (file, offset, flags = 0) =>
    write(encodeRequest(OP_ACK, file, offset, 0, 0, flags));

  async function nextMatching(inbox, predicate, timeout = timeoutMs) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('设备通知超时');
      const frame = await inbox.next(remaining);
      if (predicate(frame)) return frame;
    }
  }

  async function receiveStream({ requestFile, requestOffset, streamFile = requestFile,
    streamOffset = requestOffset, flags, decoder, expectedEncodedSize = null,
    prefix = new Uint8Array(), progressBase = 0, progressTotal = null, signal,
    parseReady, onProgress = () => {}, onWindow = async () => {} }) {
    checkConnection(); await gatt(() => ensureNotifications(response));
    const inbox = createInbox(response, checkConnection);
    let streamStarted = false, finished = false, offset = streamOffset;
    let windowCount = 0, retries = 0, retryPending = false, staleNotifications = 0;
    let acceptedChunk = 0, acceptedWindow = 0, streamSize = 0, decodedThisSession = 0;
    let windowChunks = [];
    const abort = () => inbox.cancel(new Error('传输已停止；仅保留已校验的完整块，可按游标续传'));
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    const checkTransfer = () => {
      checkConnection();
      if (signal?.aborted) throw new Error('传输已停止；仅保留已校验的完整块，可按游标续传');
    };
    const ack = async (at, ackFlags = 0) => { checkTransfer(); await sendAck(streamFile, at, ackFlags); checkTransfer(); };
    const persistWindow = async total => {
      if (!windowChunks.length) return;
      const chunks = windowChunks;
      windowChunks = [];
      const endOffset = chunks[chunks.length - 1].offset + chunks[chunks.length - 1].bytes.length;
      await onWindow({ offset: chunks[0].offset, chunks, endOffset,
        transportOffset: decoder.lastCompleteTransportOffset, total });
      checkTransfer();
    };
    try {
      let ready = null;
      for (let attempt = 0; attempt <= maxRetries; ++attempt) {
        checkTransfer();
        await write(encodeRequest(OP_STREAM, requestFile, requestOffset, MAX_CHUNK, MAX_WINDOW, flags));
        streamStarted = true;
        try {
          ready = await nextMatching(inbox, frame => frame.op === OP_STREAM &&
            frame.file === requestFile && frame.offset === requestOffset);
          if (ready.result === RESULT_PENDING)
            ready = await nextMatching(inbox, frame => frame.op === OP_STREAM &&
              frame.file === requestFile && frame.offset === requestOffset);
          if (ready.result === RESULT_BUSY && attempt < maxRetries) {
            await delay(35 * (attempt + 1)); continue;
          }
          break;
        } catch (error) {
          if (!error.message.includes('通知超时') || attempt === maxRetries) throw error;
          await delay(25 * (attempt + 1));
        }
      }
      checkTransfer();
      if (ready.result !== RESULT_READY) throw resultError(ready);
      if (ready.offset !== requestOffset ||
          (expectedEncodedSize !== null && ready.size !== expectedEncodedSize) || ready.size < streamOffset)
        throw new Error('READY 偏移或编码数据长度不匹配');
      const config = await parseReady(ready);
      acceptedChunk = config.chunkSize; acceptedWindow = config.window;
      if (!acceptedChunk || acceptedChunk > MAX_CHUNK || !acceptedWindow || acceptedWindow > MAX_WINDOW)
        throw new Error('设备协商的块大小或窗口无效');
      streamSize = ready.size;
      if (!decoder) throw new Error('缺少 Zstd 块解码器');
      const totalProgress = config.progressTotal ?? progressTotal;
      onProgress(progressBase + prefix.length, totalProgress);
      await ack(streamOffset, ACK_START);

      while (!finished) {
        checkTransfer();
        let frame;
        try { frame = await inbox.next(timeoutMs); }
        catch (error) {
          await persistWindow(totalProgress);
          if (!error.message.includes('通知超时') || retries >= maxRetries) throw error;
          ++retries; retryPending = true; windowCount = 0;
          await delay(25 * retries);
          await ack(offset, ACK_RETRY);
          continue;
        }
        checkTransfer();
        if (frame.op !== OP_STREAM || frame.file !== streamFile) {
          if (++staleNotifications > MAX_NOTIFY_QUEUE) throw new Error('收到过多不匹配的旧通知');
          continue;
        }
        if (frame.result !== RESULT_OK && frame.result !== RESULT_END) throw resultError(frame);
        if (frame.size !== streamSize) throw new Error('传输期间编码数据长度发生变化');

        if (frame.result === RESULT_END) {
          if (frame.data.length || frame.crc || frame.offset !== streamSize) throw new Error('传输 EOF 响应异常');
          if (offset !== streamSize) {
            await persistWindow(totalProgress);
            if (retries >= maxRetries) throw new Error('EOF 前存在未收到的数据块');
            ++retries; retryPending = true; windowCount = 0;
            await ack(offset, ACK_RETRY);
            continue;
          }
          try { decoder.finish(streamSize); }
          catch (error) { error.code ||= 'ARCHIVE_CORRUPT'; throw error; }
          await persistWindow(totalProgress);
          await ack(offset, ACK_FINISH);
          finished = true;
          break;
        }

        if (!frame.data.length || frame.data.length > acceptedChunk || frame.data.length > streamSize - frame.offset)
          throw new Error('传输数据块长度异常');
        if (frame.offset < offset) continue;
        if (frame.offset > offset) {
          await persistWindow(totalProgress);
          if (!retryPending) {
            if (retries >= maxRetries) throw new Error('数据块持续乱序，已停止传输');
            ++retries; retryPending = true; windowCount = 0;
            await ack(offset, ACK_RETRY);
          }
          continue;
        }
        if (crc32(frame.data) !== frame.crc) {
          await persistWindow(totalProgress);
          if (retries >= maxRetries) throw new Error('传输分块 CRC32 校验失败，已重试');
          ++retries; retryPending = true; windowCount = 0;
          await ack(offset, ACK_RETRY);
          continue;
        }

        retryPending = false;
        let blocks;
        try { blocks = await decoder.feed(frame.data, frame.offset); }
        catch (error) {
          if (error.code !== 'CAPTURE_GAP' && error.code !== 'PSRAM_GAP') error.code ||= 'ARCHIVE_CORRUPT';
          throw error;
        }
        for (const block of blocks) {
          windowChunks.push({ offset: block.offset, bytes: block.bytes, crc32: block.crc32 });
          decodedThisSession += block.bytes.length;
        }
        offset += frame.data.length; ++windowCount;
        onProgress(progressBase + prefix.length + decodedThisSession, totalProgress);
        if (windowCount >= acceptedWindow || offset === streamSize) {
          await persistWindow(totalProgress);
          await ack(offset);
          windowCount = 0; retries = 0; retryPending = false;
        }
      }
      checkConnection();
      return { ready, metadata: config.metadata ?? null, encodedSize: streamSize,
        transferred: decodedThisSession, transportOffset: offset };
    } finally {
      signal?.removeEventListener('abort', abort);
      if (streamStarted && !finished && isActive()) {
        try { await sendAck(streamFile, offset, ACK_CANCEL); } catch { /* Disconnect/cancel is best-effort. */ }
      }
      inbox.close();
    }
  }

  async function listFiles() {
    checkConnection();
    await gatt(() => ensureNotifications(response));
    const inbox = createInbox(response, checkConnection);
    const files = [];
    let previous = 0;
    try {
      for (let page = 0; page < 10000; ++page) {
        let frame = null;
        for (let attempt = 0; attempt <= maxRetries; ++attempt) {
          await write(encodeRequest(OP_LIST, previous));
          try {
            frame = await nextMatching(inbox, item => item.op === OP_LIST &&
              item.file === previous && item.offset === 0);
            while (frame.result === RESULT_PENDING)
              frame = await nextMatching(inbox, item => item.op === OP_LIST &&
                item.file === previous && item.offset === 0);
            break;
          } catch (error) {
            if (!error.message.includes('通知超时') || attempt === maxRetries) throw error;
            await delay(25 * (attempt + 1));
          }
        }
        if (frame.result === RESULT_END) {
          if (frame.data.length || frame.size || frame.crc) throw new Error('文件列表结束响应异常');
          return files;
        }
        if (frame.result !== RESULT_OK) throw resultError(frame);
        if (frame.data.length !== 16) throw new Error('文件列表格式错误');
        if (crc32(frame.data) !== frame.crc) throw new Error('文件列表 CRC32 校验失败');
        const id = frame.data[0] | (frame.data[1] << 8);
        if (id <= previous || id > 9999) throw new Error('文件列表顺序错误或 ID 无效');
        const data = new DataView(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
        const rawSize = data.getUint32(2, true), rawDataBytes = data.getUint32(6, true);
        const blockCount = data.getUint32(10, true), flags = data.getUint16(14, true);
        files.push({ id, size: rawSize, encodedSize: frame.size, rawDataBytes,
          blockCount, flags, corrupt: !!(flags & 0x8000), name: logFileName(id),
          outputName: rawLogFileName(id) });
        previous = id;
      }
      throw new Error('文件列表超过协议上限');
    } finally { inbox.close(); }
  }

  async function fileInfo(fileId) {
    if (!Number.isInteger(fileId) || fileId < 1 || fileId > 9999) throw new Error('文件 ID 无效');
    checkConnection(); await gatt(() => ensureNotifications(response));
    const inbox = createInbox(response, checkConnection);
    try {
      async function readInfoBytes(flags, length) {
        const bytes = new Uint8Array(length);
        let encodedSize = null, offset = 0;
        while (offset < length) {
          let frame = null;
          for (let attempt = 0; attempt <= maxRetries; ++attempt) {
            await write(encodeRequest(OP_INFO, fileId, offset, 0, 0, flags));
            try {
              frame = await nextMatching(inbox, item => item.op === OP_INFO &&
                item.file === fileId && item.offset === offset);
              break;
            } catch (error) {
              if (!error.message.includes('通知超时') || attempt === maxRetries) throw error;
              await delay(25 * (attempt + 1));
            }
          }
          if (frame.result !== RESULT_FILE_INFO) throw resultError(frame);
          if (!frame.data.length || frame.data.length > length - offset || crc32(frame.data) !== frame.crc)
            throw new Error('设备文件身份分块格式或 CRC32 错误');
          if (encodedSize !== null && encodedSize !== frame.size) throw new Error('设备文件大小在身份读取期间变化');
          encodedSize = frame.size;
          bytes.set(frame.data, offset); offset += frame.data.length;
        }
        return { bytes, encodedSize };
      }
      const identity = await readInfoBytes(INFO_FINGERPRINT, 32);
      const archiveBytes = await readInfoBytes(INFO_ARCHIVE_META, ARCHIVE_HEADER_SIZE);
      if (identity.encodedSize !== archiveBytes.encodedSize) throw new Error('文件身份读取期间大小变化');
      const archive = decodeArchiveHeader(archiveBytes.bytes);
      if (ARCHIVE_HEADER_SIZE + archive.bodySize !== identity.encodedSize)
        throw new Error('GZC 容器长度与文件身份大小不一致');
      const rawSize = archive.rawEnd - archive.rawStart;
      if (rawSize > BigInt(Number.MAX_SAFE_INTEGER) || archive.rawDataBytes > BigInt(Number.MAX_SAFE_INTEGER))
        throw new Error('文件原始长度超出浏览器安全偏移范围');
      return { id: fileId, size: Number(rawSize), rawSize: Number(rawSize),
        rawDataBytes: Number(archive.rawDataBytes), encodedSize: identity.encodedSize,
        rawStart: archive.rawStart, rawEnd: archive.rawEnd, rawCrc32: archive.rawCrc32,
        blockCount: archive.blockCount, flags: archive.flags, archive,
        fingerprint: hex(identity.bytes), name: logFileName(fileId), outputName: rawLogFileName(fileId) };
    } finally { inbox.close(); }
  }

  async function deleteFile(fileId) {
    if (!Number.isInteger(fileId) || fileId < 1 || fileId > 9999) throw new Error('文件 ID 无效');
    checkConnection(); await gatt(() => ensureNotifications(response));
    const inbox = createInbox(response, checkConnection);
    try {
      await write(encodeRequest(OP_INFO, fileId, 0, 0, 0, INFO_DELETE));
      const frame = await nextMatching(inbox, item => item.op === OP_INFO && item.file === fileId && item.offset === 0);
      if (frame.result !== RESULT_DELETED) throw resultError(frame);
      if (frame.data.length || frame.size || frame.crc) throw new Error('删除确认响应异常');
      return true;
    } finally { inbox.close(); }
  }

  async function download(file, { startOffset = 0, transportOffset = 0, prefix = new Uint8Array(),
    prefixBlocks = 0, fingerprint, onProgress = () => {}, onWindow = async () => {}, signal } = {}) {
    if (!Number.isInteger(file?.id) || file.id < 1 || file.id > 9999 ||
        !Number.isSafeInteger(file?.rawSize ?? file?.size) || (file.rawSize ?? file.size) < 0 ||
        !Number.isSafeInteger(file?.encodedSize) || file.encodedSize < ARCHIVE_HEADER_SIZE || file.encodedSize > 0xffffffff)
      throw new Error('Flash 文件身份或 GZC 长度无效');
    if (file.corrupt) throw new Error('GZC 文件头损坏；未修改或删除设备文件');
    if (file.flags & ARCHIVE_HAS_GAPS) {
      const error = new Error('Flash 日志记录了数据缺口，不能作为完整原始日志导出');
      error.code = 'CAPTURE_GAP'; throw error;
    }
    if (!Number.isInteger(startOffset) || startOffset < 0 || startOffset > (file.rawSize ?? file.size) ||
        !(prefix instanceof Uint8Array) || prefix.length !== startOffset ||
        !Number.isInteger(transportOffset) || transportOffset < 0 || transportOffset > file.encodedSize ||
        (startOffset === 0 && transportOffset !== 0) || (startOffset > 0 && transportOffset < ARCHIVE_HEADER_SIZE))
      throw new Error('Flash 原始前缀/编码续传游标不匹配');
    if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/i.test(fingerprint))
      throw new Error('缺少已验证的设备文件身份，必须从头重新读取');
    const archive = file.archive || {
      rawStart: BigInt(file.rawStart ?? 0), rawEnd: BigInt((file.rawStart ?? 0) + (file.rawSize ?? file.size)),
      rawDataBytes: BigInt(file.rawDataBytes ?? (file.rawSize ?? file.size)),
      rawCrc32: file.rawCrc32, blockCount: file.blockCount, bodySize: file.encodedSize - ARCHIVE_HEADER_SIZE,
      flags: file.flags || 0,
    };
    const decoder = new BlockArchiveDecoder({ streamOffset: transportOffset,
      rawBase: archive.rawStart, expectedHeader: archive,
      prefixBytes: prefix, prefixBlocks });
    const stream = await receiveStream({
      requestFile: file.id, requestOffset: transportOffset, streamFile: file.id,
      streamOffset: transportOffset, flags: STREAM_REQUIRE_IDENTITY, decoder,
      expectedEncodedSize: file.encodedSize, prefix, progressTotal: file.rawSize ?? file.size,
      onProgress, onWindow, signal,
      parseReady(frame) {
        if (frame.data.length !== 3 || crc32(frame.data) !== frame.crc)
          throw new Error('下载 READY CRC32 或参数格式错误');
        return { chunkSize: frame.data[0] | (frame.data[1] << 8), window: frame.data[2],
          metadata: archive, progressTotal: file.rawSize ?? file.size };
      },
    });
    return { id: file.id, encodedSize: stream.encodedSize,
      rawSize: file.rawSize ?? file.size, transportOffset: stream.transportOffset };
  }

  async function syncSegment({ info, cursor, cacheOffset = 0, onProgress = () => {},
    onWindow = async () => {}, signal } = {}) {
    if (!info || typeof info.bootId !== 'bigint' || typeof info.generation !== 'bigint' ||
        typeof info.oldestOffset !== 'bigint' || typeof info.writeOffset !== 'bigint')
      throw new Error('缺少有效 PSRAM 同步身份');
    const absoluteCursor = BigInt(cursor);
    if (absoluteCursor < info.oldestOffset) {
      const error = new Error(`PSRAM 覆盖缺口：游标 ${absoluteCursor} 早于保留起点 ${info.oldestOffset}`);
      error.code = 'PSRAM_GAP'; throw error;
    }
    if (absoluteCursor > info.writeOffset) throw new Error('续传游标超出设备写入位置；拒绝拼接');
    if ((absoluteCursor >> 32n) > 0x3fffn)
      throw new Error('PSRAM 绝对游标超出当前传输协议范围；必须清空后重新开始捕获');
    if (info.storeFault) throw new Error('设备 PSRAM 编码存储发生错误；未发送不完整数据');
    const requestFile = Number(absoluteCursor >> 32n);
    const requestOffset = Number(absoluteCursor & 0xffffffffn);
    const decoder = new BlockArchiveDecoder({ streamOffset: 0, rawBase: absoluteCursor, gapCode: 'PSRAM_GAP' });
    const stream = await receiveStream({
      requestFile, requestOffset, streamFile: 0, streamOffset: 0,
      flags: STREAM_PSRAM_SYNC, decoder, prefix: new Uint8Array(),
      progressBase: cacheOffset, progressTotal: null, onProgress, onWindow, signal,
      async parseReady(frame) {
        if (frame.data.length !== 3 || crc32(frame.data) !== frame.crc)
          throw new Error('PSRAM 同步 READY CRC32 或格式错误');
        if (typeof options.readSyncInfo !== 'function') throw new Error('缺少受保护的 PSRAM 同步状态读取');
        const active = await options.readSyncInfo();
        if (active.bootId !== info.bootId || active.generation !== info.generation ||
            active.activeSnapshotGeneration !== info.generation) {
          const error = new Error('设备重启或 PSRAM 清空后身份已变化；必须开始新的数据段');
          error.code = 'PSRAM_IDENTITY_CHANGED'; throw error;
        }
        if (!active.syncSnapshotActive) throw new Error('设备未确认本次 PSRAM 快照身份');
        if (active.pausedRxBytes !== info.pausedRxBytes) {
          const error = new Error('UART 暂停期间有字节被丢弃，PSRAM 连续性无法证明');
          error.code = 'PSRAM_GAP'; throw error;
        }
        const baseOffset = active.activeSnapshotStart, endOffset = active.activeSnapshotEnd;
        if (baseOffset !== absoluteCursor) {
          const error = new Error(`PSRAM 快照起点 ${baseOffset} 与续传游标 ${absoluteCursor} 不一致`);
          error.code = 'PSRAM_RANGE_MOVED'; throw error;
        }
        if (active.oldestOffset > baseOffset || endOffset < absoluteCursor)
          throw Object.assign(new Error('PSRAM 快照范围被覆盖；不能续传'), { code: 'PSRAM_GAP' });
        return { chunkSize: frame.data[0] | (frame.data[1] << 8), window: frame.data[2],
          metadata: { bootId: active.bootId, generation: active.generation, baseOffset, endOffset },
          progressTotal: cacheOffset + Number(endOffset - absoluteCursor) };
      },
    });
    return { transferred: stream.transferred, bootId: stream.metadata.bootId,
      generation: stream.metadata.generation, baseOffset: stream.metadata.baseOffset,
      endOffset: stream.metadata.endOffset, cursor: absoluteCursor };
  }

  return { listFiles, fileInfo, deleteFile, download, syncSegment };
}
