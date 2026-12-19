import { crc32 } from './download.js';

export const BAUDS = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
export function baudResultMessage(result) {
  return ({ 0: '空闲', 1: '切换或保存中', 2: '已应用并保存', 3: '请求参数无效', 4: '设备忙，本次请求未被接受；先前请求可能仍在进行', 5: '运行波特率已改变，但持久化未知', 6: '尚未应用的波特率请求已取消' })[result] ?? `未知状态 ${result}`;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createDeviceClient(chars, isActive = () => true, delay = sleep, gate = action => action()) {
  const check = () => { if (!isActive()) throw new Error('蓝牙连接已断开'); };
  const read = async c => { check(); const v = await gate(() => c.readValue()); check(); return v; };
  const write = async (c, value) => { check(); await gate(() => c.writeValueWithResponse(value)); check(); };

  async function readBaud() {
    const v = await read(chars.baud);
    if (v.byteLength !== 10 || v.getUint8(9) > 1) throw new Error('波特率响应格式错误，固件协议可能不兼容');
    return { result: v.getUint8(0), current: v.getUint32(1, true), persisted: v.getUint32(5, true), known: v.getUint8(9) === 1 };
  }

  async function readSavePauseCount() {
    const v = await read(chars.captureRisks);
    if (v.byteLength !== 4) throw new Error('保存暂停次数响应格式错误');
    return v.getUint32(0, true);
  }

  async function readSettings() {
    const v = await read(chars.settings);
    if (v.byteLength !== 18 || v.getUint8(0) !== 1 || v.getUint8(2) > 1 || v.getUint8(4) > 1)
      throw new Error('设备设置响应格式错误');
    return { result: v.getUint8(1), savePauseCount: v.getUint32(14, true) };
  }

  async function readSyncInfo() {
    const v = await read(chars.syncInfo);
    if (v.byteLength !== 152 || v.getUint8(0) !== 2 || v.getUint8(2) > 1 || v.getUint8(3) > 3 || v.getUint8(132) > 1)
      throw new Error('PSRAM 同步状态响应格式错误');
    if (crc32(new Uint8Array(v.buffer, v.byteOffset, 148)) !== v.getUint32(148, true))
      throw new Error('PSRAM 同步状态 CRC32 校验失败；请重读状态');
    const result = v.getUint8(1);
    if (result !== 0) throw new Error(result === 1 ? '设备忙，稍后重读 PSRAM 同步状态' :
      result === 2 ? '设备同步游标耗尽；不能安全续传' : '设备未授权读取 PSRAM 同步状态');
    return {
      captureEnabled: v.getUint8(2) === 1,
      bootId: v.getBigUint64(4, true), generation: v.getBigUint64(12, true),
      oldestOffset: v.getBigUint64(20, true), writeOffset: v.getBigUint64(28, true),
      encodedCapacity: v.getUint32(36, true), pausedRxBytes: v.getBigUint64(40, true),
      syncSnapshotActive: (v.getUint8(3) & 1) === 1, storeFault: (v.getUint8(3) & 2) === 2,
      activeSnapshotStart: v.getBigUint64(48, true), activeSnapshotEnd: v.getBigUint64(56, true),
      activeSnapshotGeneration: v.getBigUint64(64, true),
      encodedPayloadUsed: v.getUint32(72, true), rawDataBytes: v.getBigUint64(76, true),
      rawReceivedOffset: v.getBigUint64(84, true), pendingRawBytes: v.getBigUint64(92, true),
      storeDropBytes: v.getBigUint64(100, true), gapCount: v.getUint32(108, true),
      blockCount: v.getUint32(112, true), compressedBlocks: v.getUint32(116, true),
      rawFallbackBacklog: v.getUint32(120, true), rawFallbackSize: v.getUint32(124, true),
      rawFallbackError: v.getUint32(128, true), compressionBusy: v.getUint8(132) === 1,
      zstdHeapCurrent: v.getUint32(136, true),
      zstdHeapPeak: v.getUint32(140, true), workerStackFreeBytes: v.getUint32(144, true),
    };
  }

  async function setSetting(operation, value, verify) {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error('设置值无效');
    const command = new DataView(new ArrayBuffer(6));
    command.setUint8(0, 1); command.setUint8(1, operation); command.setUint32(2, value, true);
    await write(chars.settings, command);
    const status = await readSettings();
    if (status.result !== 0) throw new Error(status.result === 4 ? '设备忙：设置未应用' : `设备拒绝设置 (${status.result})`);
    if (!verify(status)) throw new Error('设置写入已返回，但读回状态不匹配');
    return status;
  }

  async function setBaud(baud, onStatus = () => {}) {
    if (!BAUDS.includes(baud)) throw new Error('不支持的波特率');
    const cmd = new DataView(new ArrayBuffer(4)); cmd.setUint32(0, baud, true);
    await write(chars.baud, cmd);
    for (let i = 0; i < 300; i++) {
      const status = await readBaud(); onStatus(status);
      const { result, current, persisted, known } = status;
      if (result === 2 && current === baud && known && persisted === baud) return status;
      if (result === 3) throw new Error('设备拒绝了波特率');
      if (result === 4 || result === 6) throw new Error(baudResultMessage(result));
      if (result === 5) throw new Error(`运行波特率已改变为 ${current}，但持久化未知；重启后的波特率无法确定`);
      if (result !== 1) throw new Error('波特率响应异常，请重新连接');
      await delay(100);
    }
    throw new Error('等待波特率应用超时；设备可能仍在捕获，之后请刷新状态确认');
  }

  async function send(bytes) {
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('请输入要发送的内容');
    let sent = 0;
    try {
      while (sent < bytes.length) {
        const chunk = bytes.slice(sent, sent + 20);
        await write(chars.tx, chunk);
        const v = await read(chars.txStatus);
        if (v.byteLength !== 2) throw new Error('发送状态格式错误');
        const result = v.getUint8(0);
        if (result !== 2) throw new Error(result === 4 ? '设备忙或发送队列已满' : result === 3 ? '设备拒绝了发送数据' : '发送状态异常');
        sent += chunk.length;
      }
    } catch (e) { throw new Error(`已确认入队 ${sent} / ${bytes.length} 字节；当前分块的状态可能未知：${e.message}`); }
    return sent;
  }

  async function clearSnapshot() {
    const before = await readSyncInfo();
    await setSetting(3, 0, status => status.result === 0);
    const after = await readSyncInfo();
    if (after.generation === before.generation)
      throw new Error('设备未确认新的 PSRAM generation；缓存保留且不会标记清空成功');
    return true;
  }
  return { readBaud, readSavePauseCount, readSettings, readSyncInfo,
    setBaud, send, clearSnapshot };
}
