import { crc32, sha256Hex } from './download.js';

const DB_NAME = 'geek-capture-local';
const DB_VERSION = 1;
export const MAX_CACHED_RECORD_BYTES = 32 * 1024 * 1024;

function idbError(error, fallback) {
  if (error?.name === 'QuotaExceededError') return new Error('本地存储空间不足；本次未标记为完整缓存');
  return error instanceof Error ? error : new Error(fallback);
}

function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new TypeError('artifact data must be Uint8Array or ArrayBuffer');
}

export function openArtifactStore({ indexedDBApi = globalThis.indexedDB,
  idbKeyRange = globalThis.IDBKeyRange, name = DB_NAME } = {}) {
  if (!indexedDBApi) return Promise.reject(new Error('此浏览器不支持 IndexedDB，不能持久化日志'));
  if (!idbKeyRange) return Promise.reject(new Error('此浏览器不支持 IndexedDB 范围查询'));
  return new Promise((resolve, reject) => {
    let request;
    try { request = indexedDBApi.open(name, DB_VERSION); }
    catch (error) { reject(idbError(error, '无法打开本地缓存')); return; }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('records')) {
        const records = db.createObjectStore('records', { keyPath: 'id' });
        records.createIndex('byDevice', 'deviceKey', { unique: false });
        records.createIndex('bySource', ['deviceKey', 'source', 'remoteId'], { unique: false });
      }
      if (!db.objectStoreNames.contains('chunks')) {
        const chunks = db.createObjectStore('chunks', { keyPath: ['recordId', 'offset'] });
        chunks.createIndex('byRecord', 'recordId', { unique: false });
      }
    };
    request.onerror = () => reject(idbError(request.error, '无法打开本地缓存'));
    request.onblocked = () => reject(new Error('本地缓存正在被其他页面占用，请关闭重复的设备控制台标签页'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(createStore(db, idbKeyRange));
    };
  });
}

function createStore(db, idbKeyRange) {
  function transact(stores, mode, setup) {
    return new Promise((resolve, reject) => {
      let tx, result, settled = false;
      const fail = error => {
        if (settled) return;
        settled = true;
        try { tx?.abort(); } catch { /* already inactive */ }
        reject(idbError(error, '本地缓存操作失败'));
      };
      try { tx = db.transaction(stores, mode); }
      catch (error) { fail(error); return; }
      tx.oncomplete = () => {
        if (settled) return;
        settled = true; resolve(result);
      };
      tx.onerror = () => fail(tx.error);
      tx.onabort = () => fail(tx.error || new Error('本地缓存事务已中止'));
      try { setup(tx, value => { result = value; }, fail); }
      catch (error) { fail(error); }
    });
  }

  function createTransfer(metadata) {
    const now = Date.now();
    const id = metadata.id || globalThis.crypto?.randomUUID?.() ||
      `${now.toString(36)}-${Math.random().toString(36).slice(2)}`;
    const record = {
      ...metadata,
      id,
      status: 'partial',
      startOffset: metadata.startOffset ?? 0,
      nextOffset: 0,
      expectedSize: metadata.expectedSize ?? null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    return transact(['records'], 'readwrite', (tx, setResult) => {
      tx.objectStore('records').add(record);
      setResult(record);
    });
  }

  function findPartial({ deviceKey, source, remoteId, identity, expectedSize = null }) {
    return transact(['records'], 'readonly', (tx, setResult) => {
      const range = idbKeyRange.only([deviceKey, source, remoteId]);
      const request = tx.objectStore('records').index('bySource').getAll(range);
      request.onsuccess = () => {
        const candidates = request.result.filter(record => record.status === 'partial' &&
          record.identity === identity &&
          (expectedSize === null || record.expectedSize === expectedSize));
        candidates.sort((a, b) => b.nextOffset - a.nextOffset || b.updatedAt - a.updatedAt);
        setResult(candidates[0] || null);
      };
      request.onerror = () => setResult(null);
    });
  }

  function appendVerifiedWindow(recordId, expectedOffset, chunks, {
    transportOffset = undefined, blockCount = undefined,
  } = {}) {
    if (!Array.isArray(chunks) || !chunks.length) return Promise.resolve(null);
    return transact(['records', 'chunks'], 'readwrite', (tx, setResult, fail) => {
      const records = tx.objectStore('records');
      const request = records.get(recordId);
      request.onerror = () => fail(request.error);
      request.onsuccess = () => {
        try {
          const record = request.result;
          if (!record || record.status !== 'partial') throw new Error('续传记录不存在或已完成');
          if (record.nextOffset !== expectedOffset) throw new Error('续传游标不连续，已拒绝拼接');
          let cursor = expectedOffset;
          const chunkStore = tx.objectStore('chunks');
          for (const chunk of chunks) {
            const bytes = asBytes(chunk.bytes);
            if (!bytes.length || chunk.offset !== cursor) throw new Error('收到非连续数据块，未保存');
            const data = bytes.slice();
            const checksum = crc32(data);
            if (chunk.crc32 !== undefined && chunk.crc32 !== checksum) throw new Error('本地分块 CRC32 不匹配');
            cursor += data.length;
            if (cursor > MAX_CACHED_RECORD_BYTES) {
              const error = new Error('单条本地缓存超过 32 MiB 上限');
              error.code = 'CACHE_SEGMENT_LIMIT'; throw error;
            }
            if (record.expectedSize !== null && cursor > record.expectedSize) throw new Error('数据超出文件长度');
            chunkStore.put({ recordId, offset: chunk.offset, length: data.length,
              crc32: checksum, data: data.buffer });
          }
          record.nextOffset = cursor;
          if (transportOffset !== undefined) {
            if (!Number.isSafeInteger(transportOffset) || transportOffset < (record.transportOffset || 0))
              throw new Error('Flash 编码续传游标无效');
            record.transportOffset = transportOffset;
          }
          if (blockCount !== undefined) {
            if (!Number.isSafeInteger(blockCount) || blockCount !== (record.blockCount || 0) + chunks.length)
              throw new Error('压缩块计数无效');
            record.blockCount = blockCount;
          }
          record.updatedAt = Date.now();
          records.put(record);
          setResult(record);
        } catch (error) { fail(error); }
      };
    });
  }

  async function readTransfer(recordId, { requireComplete = false } = {}) {
    const result = await transact(['records', 'chunks'], 'readonly', (tx, setResult, fail) => {
      const recordRequest = tx.objectStore('records').get(recordId);
      const chunkRequest = tx.objectStore('chunks').index('byRecord')
        .getAll(idbKeyRange.only(recordId));
      let record, chunkList, ready = 0;
      const finish = () => {
        if (++ready !== 2) return;
        try {
          if (!record) throw new Error('本地记录不存在');
          if (requireComplete && record.status !== 'complete') throw new Error('不完整记录不可导出');
          if (record.nextOffset > MAX_CACHED_RECORD_BYTES) throw new Error('本地记录超过读取上限');
          const bytes = new Uint8Array(record.nextOffset);
          let cursor = 0;
          for (const chunk of chunkList) {
            if (chunk.offset !== cursor) throw new Error('本地缓存存在缺块，不能续传或导出');
            const data = new Uint8Array(chunk.data);
            if (data.length !== chunk.length || crc32(data) !== chunk.crc32)
              throw new Error('本地缓存 CRC32 校验失败');
            bytes.set(data, cursor); cursor += data.length;
          }
          if (cursor !== record.nextOffset) throw new Error('本地缓存游标不连续');
          if (record.status === 'complete' && record.expectedSize !== cursor)
            throw new Error('完整缓存长度与记录不符');
          setResult({ record, bytes });
        } catch (error) { fail(error); }
      };
      recordRequest.onsuccess = () => { record = recordRequest.result; finish(); };
      recordRequest.onerror = () => fail(recordRequest.error);
      chunkRequest.onsuccess = () => { chunkList = chunkRequest.result; finish(); };
      chunkRequest.onerror = () => fail(chunkRequest.error);
    });
    if (result.record.status === 'complete' &&
        (!result.record.contentSha256 || await sha256Hex(result.bytes) !== result.record.contentSha256))
      throw new Error('本地完整记录 SHA-256 校验失败');
    return result;
  }

  function finalizeTransfer(recordId, { expectedSize, fingerprint, contentSha256 = fingerprint, integrity }) {
    return transact(['records'], 'readwrite', (tx, setResult, fail) => {
      const store = tx.objectStore('records'), request = store.get(recordId);
      request.onerror = () => fail(request.error);
      request.onsuccess = () => {
        try {
          const record = request.result;
          if (!record || record.status !== 'partial') throw new Error('无法完成缓存记录');
          const finalSize = expectedSize ?? record.expectedSize;
          if (!Number.isSafeInteger(finalSize) || finalSize < 0 || record.nextOffset !== finalSize)
            throw new Error('传输尚未完整到达已知结束偏移');
          if (record.source === 'flash' && fingerprint !== record.identity)
            throw new Error('Flash 文件身份变化，拒绝将数据标记为完整');
          if (integrity !== 'verified') throw new Error('传输尚未完成 CRC/身份校验');
          if (typeof contentSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(contentSha256))
            throw new Error('缺少已验证的内容 SHA-256，不能标记为完整');
          record.expectedSize = finalSize;
          record.status = 'complete';
          record.integrity = integrity;
          record.contentSha256 = contentSha256.toLowerCase();
          record.completedAt = record.updatedAt = Date.now();
          store.put(record); setResult(record);
        } catch (error) { fail(error); }
      };
    });
  }

  function listRecords(deviceKey = null) {
    return transact(['records'], 'readonly', (tx, setResult, fail) => {
      const store = tx.objectStore('records');
      const request = deviceKey === null ? store.getAll() :
        store.index('byDevice').getAll(idbKeyRange.only(deviceKey));
      request.onsuccess = () => setResult(request.result.sort((a, b) => b.updatedAt - a.updatedAt));
      request.onerror = () => fail(request.error);
    });
  }

  function markUnresumable(recordId, status, reason) {
    if (status !== 'gap' && status !== 'stale') return Promise.reject(new TypeError('invalid transfer state'));
    return transact(['records'], 'readwrite', (tx, setResult, fail) => {
      const store = tx.objectStore('records'), request = store.get(recordId);
      request.onerror = () => fail(request.error);
      request.onsuccess = () => {
        const record = request.result;
        if (!record || record.status !== 'partial') { fail(new Error('本地续传记录状态已变化')); return; }
        record.status = status; record.reason = reason; record.updatedAt = Date.now();
        store.put(record); setResult(record);
      };
    });
  }

  function deleteRecord(recordId) {
    return transact(['records', 'chunks'], 'readwrite', (tx, setResult, fail) => {
      tx.objectStore('records').delete(recordId);
      const request = tx.objectStore('chunks').index('byRecord')
        .openCursor(idbKeyRange.only(recordId));
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) { cursor.delete(); cursor.continue(); }
        else setResult(true);
      };
      request.onerror = () => fail(request.error);
    });
  }

  return { createTransfer, findPartial, appendVerifiedWindow, readTransfer,
    finalizeTransfer, listRecords, markUnresumable, deleteRecord, close: () => db.close() };
}
