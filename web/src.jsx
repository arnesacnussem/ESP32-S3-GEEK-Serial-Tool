import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { toast } from 'sonner';
import './src/globals.css';
import { createClient, crc32, logFileName, rawLogFileName, sha256Hex } from './download.js';
import { createDeviceClient } from './uart-snapshot.js';
import { createGattGate, createLivePreview } from './live-preview.js';
import { createUartTxQueue } from './uart-tx-queue.js';
import ConsoleView from './console-view.jsx';
import { openArtifactStore } from './artifact-store.js';
import { dismissTransferResult, TransferMeter } from './transfer-progress.js';
import { startStatusPolling } from './device-view-state.js';
import { createRateMeter } from './uart-rate.js';
import { discoverGattCharacteristic } from './gatt-discovery.js';
import { decodeCachedText, localTimestamp, textDownloadName } from './cached-text.js';

const SERVICE = '2c7618f0-5c62-48fb-97de-472dbe126801';
const STATUS = '2c7618f1-5c62-48fb-97de-472dbe126801';
const CONTROL = '2c7618f2-5c62-48fb-97de-472dbe126801';
const RESPONSE = '2c7618f3-5c62-48fb-97de-472dbe126801';
const uuid = n => `2c7618f${n}-5c62-48fb-97de-472dbe126801`;
const modes = ['等待中', '捕获中', '保存中', 'USB 导出', '错误'];
const kb = n => `${(n / 1024).toFixed(1)} KiB`;

function parse(view) {
  if (view.byteLength !== 40 || view.getUint8(0) !== 1) throw new Error('设备状态协议版本不匹配');
  const n = p => view.getUint32(p, true);
  return { mode: modes[view.getUint8(1)] ?? '未知',
    baud: n(4), used: n(8), capacity: n(12), fifo: n(16), driver: n(20),
    overwritten: (BigInt(n(28)) << 32n) | BigInt(n(24)), internal: n(32), psram: n(36) };
}

function App() {
  const [connected, setConnected] = useState(false), [pending, setPending] = useState(false);
  const [activeView, setActiveView] = useState('status');
  const [data, setData] = useState(null), [error, setError] = useState('');
  const [gattDiscoveryIssues, setGattDiscoveryIssues] = useState({});
  const [files, setFiles] = useState([]), [progress, setProgress] = useState('');
  // null means no user draft: show the current device readback instead.
  const [baud, setBaud] = useState(null);
  const [operation, setOperation] = useState('');
  const [baudStatus, setBaudStatus] = useState(null);
  const [uartRate, setUartRate] = useState({ rx: 0, tx: 0, measured: false });
  const [previewActive, setPreviewActive] = useState(false), [live, setLive] = useState(null);
  const [lineEnding, setLineEnding] = useState('auto');
  const [terminalOpen, setTerminalOpen] = useState(false), [terminalTx, setTerminalTx] = useState({ queuedBytes: 0, capacityBytes: 256 });
  const [terminalKind, setTerminalKind] = useState('ghostty');
  const [terminalWarning, setTerminalWarning] = useState('');
  const [captureSyncInfo, setCaptureSyncInfo] = useState(null);
  const [transfer, setTransfer] = useState(null), [localRecords, setLocalRecords] = useState([]);
  const [cacheViewer, setCacheViewer] = useState(null), [cacheReadErrors, setCacheReadErrors] = useState({});
  const [cacheError, setCacheError] = useState(''), [cacheReady, setCacheReady] = useState(false);
  const [refetchCandidate, setRefetchCandidate] = useState(null), [confirmAction, setConfirmAction] = useState(null);
  const [syncActive, setSyncActive] = useState(false), [syncMessage, setSyncMessage] = useState('');
  const device = useRef(null), characteristic = useRef(null);
  const control = useRef(null), response = useRef(null), generation = useRef(0);
  const extras = useRef(null);
  const deviceClientRef = useRef(null);
  const terminalApi = useRef(null), terminalBuffer = useRef([]), terminalBufferBytes = useRef(0), txQueue = useRef(null);
  const previewSession = useRef(null), previewDropped = useRef(0), previewGaps = useRef(0);
  const artifactStore = useRef(null), transferMeter = useRef(null);
  const cacheViewerRequest = useRef(0), cacheViewerCloseButton = useRef(null);
  const syncAbort = useRef(null), mounted = useRef(true);
  const confirmButton = useRef(null);
  const gate = useRef(createGattGate()), downloadGate = useRef(createGattGate());
  const rateMeter = useRef(createRateMeter());
  const liveController = useRef(null), previewCharacteristic = useRef(null);
  useEffect(() => {
    if (error) toast.error(error, { id: 'operation-error', duration: 6000 });
  }, [error]);
  function showSnackbar(text) { setOperation(''); toast.success(text); }
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; syncAbort.current?.abort();
      liveController.current?.stop(); };
  }, []);
  useEffect(() => {
    if (!confirmAction && !cacheViewer) return;
    if (confirmAction) confirmButton.current?.focus();
    const onKeyDown = event => {
      if (event.key === 'Escape' && cacheViewer) {
        const closeSearch = document.querySelector('.logViewerEditor .find-widget.visible .codicon-widget-close');
        if (closeSearch) { event.preventDefault(); closeSearch.click(); return; }
        closeCachedViewer(); return;
      }
      if (event.key === 'Escape' && !pending && confirmAction) setConfirmAction(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmAction, pending, cacheViewer]);
  useEffect(() => {
    let active = true, store = null;
    openArtifactStore().then(opened => {
      if (!active) { opened.close(); return; }
      store = opened; artifactStore.current = opened; setCacheReady(true); setCacheError('');
      return opened.listRecords().then(setLocalRecords);
    }).catch(e => { if (active) { setCacheReady(false); setCacheError(e.message); } });
    return () => { active = false; store?.close(); artifactStore.current = null; };
  }, []);
  useEffect(() => {
    if (cacheViewer?.phase === 'loading') cacheViewerCloseButton.current?.focus();
  }, [cacheViewer?.phase]);
  const supported = typeof navigator !== 'undefined' && !!navigator.bluetooth && window.isSecureContext;
  function stopPreview(clear = false) {
    liveController.current?.stop(); liveController.current = null; setPreviewActive(false);
    if (clear) { setLive(null); previewSession.current = null; previewDropped.current = 0; previewGaps.current = 0; }
  }
  function resetTerminalSurface() {
    terminalBuffer.current = []; terminalBufferBytes.current = 0;
    terminalApi.current?.reset();
  }
  function pushTerminalBytes(bytes) {
    const chunk = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (!chunk.length) return;
    terminalBuffer.current.push(chunk); terminalBufferBytes.current += chunk.length;
    while (terminalBufferBytes.current > 262144 && terminalBuffer.current.length > 1)
      terminalBufferBytes.current -= terminalBuffer.current.shift().length;
    if (terminalBufferBytes.current > 262144 && terminalBuffer.current.length === 1) {
      const tail = terminalBuffer.current[0].slice(-262144);
      terminalBuffer.current[0] = tail; terminalBufferBytes.current = tail.length;
    }
    terminalApi.current?.write(chunk);
  }
  function startPreview(resetOnStart = false) {
    if (!previewCharacteristic.current || liveController.current) return;
    if (resetOnStart) { previewSession.current = null; previewDropped.current = 0; previewGaps.current = 0; resetTerminalSurface(); }
    setError(''); setLive(null); setPreviewActive(true);
    const controller = createLivePreview({ characteristic: previewCharacteristic.current, gate: gate.current, resetOnStart,
      onUpdate: state => {
        if (previewSession.current !== null && previewSession.current !== state.session) {
          resetTerminalSurface();
          pushTerminalBytes(new TextEncoder().encode('\r\n[在线串口终端会话变化，显示已重置]\r\n'));
        }
        if (state.dropped > previewDropped.current) {
          const lost = state.dropped - previewDropped.current;
          pushTerminalBytes(new TextEncoder().encode(`\r\n[在线串口终端丢弃 ${lost} 字节，输出可能有缺口]\r\n`));
        }
        if (state.gaps > previewGaps.current) {
          pushTerminalBytes(new TextEncoder().encode('\r\n[在线串口终端序号不连续，缺失字节数未知]\r\n'));
        }
        previewSession.current = state.session;
        previewDropped.current = state.dropped;
        previewGaps.current = state.gaps;
        setLive({ session: state.session, sequence: state.sequence, dropped: state.dropped,
          gaps: state.gaps, changes: state.changes, truncated: state.truncated });
      },
      onBytes: bytes => { rateMeter.current.addRx(bytes.length); pushTerminalBytes(bytes); },
      onError: e => { liveController.current = null; setPreviewActive(false); setError(`在线串口终端接收已停止：${e.message}。读取失败可能已消费数据，请检查配对后重试。`); } });
    liveController.current = controller; controller.start();
  }
  function openTerminal() {
    setTerminalWarning(''); resetTerminalSurface(); setTerminalOpen(true);
    if (connected) startPreview(true);
  }
  function onTerminalReady(api) {
    terminalApi.current = api;
    if (!api) return;
    for (const chunk of terminalBuffer.current) api.write(chunk);
    if (connected && terminalOpen && !liveController.current) startPreview(true);
  }
  function stopTerminal() {
    stopPreview();
    txQueue.current?.close(); txQueue.current = null;
    setTerminalTx({ queuedBytes: 0, capacityBytes: 256 });
    resetTerminalSurface(); setTerminalOpen(false); terminalApi.current = null;
  }
  function terminalInput(data) {
    if (!connected || pending || !deviceClientRef.current) {
      setTerminalWarning('蓝牙未连接；输入未发送。'); return;
    }
    if (data.length > 1024) {
      setTerminalWarning('单次粘贴超过限制；未排入发送队列。'); return;
    }
    const bytes = new TextEncoder().encode(data);
    if (!txQueue.current?.enqueue(bytes)) setTerminalWarning('UART 发送队列已满；本次输入未发送。');
    else setTerminalWarning('');
  }
  useEffect(() => {
    if (!connected || !terminalOpen) {
      txQueue.current?.close(); txQueue.current = null;
      setTerminalTx({ queuedBytes: 0, capacityBytes: 256 });
      return;
    }
    const queue = createUartTxQueue({
      maxBytes: 256,
      send: async bytes => {
        const accepted = await deviceClient().send(bytes);
        rateMeter.current.addTx(accepted);
        return accepted;
      },
      onStatus: setTerminalTx,
      onError: error => setTerminalWarning(`UART 发送未确认：${error.message}`),
    });
    txQueue.current = queue;
    return () => { queue.close(); if (txQueue.current === queue) txQueue.current = null; };
  }, [connected, terminalOpen]);
  async function reconcilePsramRecords(info) {
    const store = artifactStore.current, deviceKey = device.current?.id;
    if (!store || !deviceKey) return;
    let changed = false;
    for (const record of await store.listRecords(deviceKey)) {
      if (record.status !== 'partial' || record.source !== 'psram') continue;
      const stale = record.bootId !== info.bootId.toString() || record.generation !== info.generation.toString();
      const cursor = BigInt(record.startOffset) + BigInt(record.nextOffset);
      const ringGap = !stale && cursor < info.oldestOffset;
      const pauseGap = !stale && record.pausedRxBytes !== info.pausedRxBytes.toString();
      const gap = ringGap || pauseGap;
      if (stale || gap) {
        await store.markUnresumable(record.id, stale ? 'stale' : 'gap', stale ?
          '设备重启或 PSRAM clear generation changed' : ringGap ?
          `oldest cursor advanced to ${info.oldestOffset}` : 'UART pause-drop counter changed');
        changed = true;
      }
    }
    if (changed) setLocalRecords(await store.listRecords());
  }
  async function readDeviceOverview() {
    if (!characteristic.current) return;
    const currentGeneration = generation.current;
    const currentClient = deviceClientRef.current;
    const currentStatus = characteristic.current;
    const statusValue = await gate.current(() => currentStatus.readValue());
    if (generation.current !== currentGeneration || characteristic.current !== currentStatus) return;
    setData(parse(statusValue));
    if (currentClient && extras.current?.baud) {
      try {
        const status = await currentClient.readBaud();
        if (generation.current === currentGeneration && deviceClientRef.current === currentClient) setBaudStatus(status);
      } catch { /* The status characteristic still reports the running rate. */ }
    }
    if (deviceClientRef.current && extras.current?.syncInfo) {
      try { const info = await deviceClientRef.current.readSyncInfo(); setCaptureSyncInfo(info); await reconcilePsramRecords(info); }
      catch (e) { setCaptureSyncInfo(null); if (pending) throw e; }
    }
  }
  async function refresh() {
    if (!characteristic.current) return;
    setPending(true); setError('');
    try { await readDeviceOverview(); }
    catch (e) { setError(`读取失败：${e.message}`); }
    finally { setPending(false); }
  }
  useEffect(() => {
    if (!connected) return;
    let phase = 0;
    return startStatusPolling({ gate: action => action(), read: async () => {
      const currentPhase = phase++ % 4;
        if (!characteristic.current) return;
        const statusGeneration = generation.current, currentStatus = characteristic.current;
        const statusValue = await gate.current(() => currentStatus.readValue());
        if (generation.current !== statusGeneration || characteristic.current !== currentStatus) return;
        setData(parse(statusValue));
        if (currentPhase === 2 && extras.current?.baud) {
          const currentGeneration = generation.current, currentClient = deviceClient();
          const status = await currentClient.readBaud();
          if (generation.current === currentGeneration && deviceClientRef.current === currentClient) setBaudStatus(status);
        } else if (currentPhase === 3 && extras.current?.syncInfo) {
          setCaptureSyncInfo(await deviceClient().readSyncInfo());
        }
    } });
  }, [connected]);
  useEffect(() => {
    if (!connected) return;
    const timer = setInterval(() => setUartRate(rateMeter.current.read()), 500);
    return () => clearInterval(timer);
  }, [connected]);
  async function connect() {
    setBaud(null); setError(''); setGattDiscoveryIssues({}); setPending(true);
    try {
      const d = await navigator.bluetooth.requestDevice({ filters: [{ services: [SERVICE] }] });
      device.current = d;
      d.addEventListener('gattserverdisconnected', () => { if (device.current !== d) return; syncAbort.current?.abort(); stopPreview(true); resetTerminalSurface(); previewCharacteristic.current = null; generation.current++; characteristic.current = null; control.current = null; response.current = null; extras.current = null; deviceClientRef.current = null; setBaud(null); setBaudStatus(null); rateMeter.current.reset(); setUartRate({ rx: 0, tx: 0, measured: false }); setCaptureSyncInfo(null); setGattDiscoveryIssues({}); setConnected(false); setData(null); setFiles([]); setProgress('连接已断开。'); });
      const server = await d.gatt.connect();
      const service = await server.getPrimaryService(SERVICE);
      characteristic.current = await service.getCharacteristic(STATUS);
      control.current = await service.getCharacteristic(CONTROL);
      response.current = await service.getCharacteristic(RESPONSE);
      try {
        const baud = await service.getCharacteristic(uuid(4));
        const tx = await service.getCharacteristic(uuid(5));
        const txStatus = await service.getCharacteristic(uuid(6));
        const captureRisks = await service.getCharacteristic(uuid(9));
        extras.current = { baud, tx, txStatus, captureRisks };
        const current = generation.current;
        deviceClientRef.current = createDeviceClient(extras.current, () => generation.current === current && !!d.gatt?.connected,
          undefined, gate.current);
      } catch (e) {
        extras.current = null; deviceClientRef.current = null;
        setError('当前固件缺少 UART 设置或保存暂停计数特征；状态及 Flash 日志功能不可完整使用。');
      }
      if (extras.current) {
        const settingsDiscovery = await discoverGattCharacteristic(service, uuid('b'), '设备设置');
        const syncInfoDiscovery = await discoverGattCharacteristic(service, uuid('c'), 'PSRAM 游标');
        extras.current.settings = settingsDiscovery.characteristic;
        extras.current.syncInfo = syncInfoDiscovery.characteristic;
        setGattDiscoveryIssues({
          ...(settingsDiscovery.issue ? { settings: settingsDiscovery.issue } : {}),
          ...(syncInfoDiscovery.issue ? { syncInfo: syncInfoDiscovery.issue } : {}),
        });
      }
      try { previewCharacteristic.current = await service.getCharacteristic(uuid('a')); }
      catch { previewCharacteristic.current = null; }
      setConnected(true);
      await readDeviceOverview();
      if (terminalOpen) startPreview(true);
    } catch (e) {
      if (device.current?.gatt?.connected) device.current.gatt.disconnect();
      stopPreview(true); previewCharacteristic.current = null; characteristic.current = null; control.current = null; response.current = null; extras.current = null; deviceClientRef.current = null; setConnected(false); setData(null); setCaptureSyncInfo(null); setGattDiscoveryIssues({});
      setError(e.name === 'NotFoundError' ? '未选择设备或附近没有设备。' : `连接失败：${e.message}`);
    } finally { setPending(false); }
  }
  function disconnect() { syncAbort.current?.abort(); stopPreview(true); resetTerminalSurface(); previewCharacteristic.current = null; generation.current++; device.current?.gatt?.disconnect(); characteristic.current = null; control.current = null; response.current = null; extras.current = null; deviceClientRef.current = null; setBaud(null); setBaudStatus(null); rateMeter.current.reset(); setUartRate({ rx: 0, tx: 0, measured: false }); setCaptureSyncInfo(null); setGattDiscoveryIssues({}); setConnected(false); setData(null); setFiles([]); }
  function client() {
    if (!control.current || !response.current) throw new Error('蓝牙连接已断开');
    const current = generation.current;
    return createClient(control.current, response.current,
      () => generation.current === current && !!device.current?.gatt?.connected,
      undefined, { gate: gate.current, readSyncInfo: () => deviceClient().readSyncInfo() });
  }
  function deviceClient() {
    if (!deviceClientRef.current) throw new Error('固件不支持此操作或蓝牙连接已断开');
    return deviceClientRef.current;
  }
  async function withExclusiveGatt(action) {
    const resumePreview = !!liveController.current;
    if (resumePreview) stopPreview();
    try { return await action(); }
    finally { if (resumePreview && connected && terminalOpen) startPreview(); }
  }
  function beginTransfer(label, total, startOffset = 0, kind = 'download') {
    const meter = new TransferMeter(); meter.reset(total, startOffset); transferMeter.current = meter;
    setTransfer({ label, kind, ...meter.update(startOffset, total), state: 'active' });
  }
  function updateTransfer(offset, total) {
    const meter = transferMeter.current;
    if (!meter) return;
    const stats = meter.update(offset, total);
    setTransfer(current => ({ ...current, ...stats, state: 'active' }));
  }
  function finishTransfer(state, message = '') {
    const meter = transferMeter.current;
    const final = meter ? meter.update(meter.completed, meter.total) : null;
    if (final) setTransfer(current => ({ ...current, ...final, state, message }));
    else if (message) setProgress(message);
    transferMeter.current = null;
  }
  async function runOperation(action) {
    setPending(true); setError(''); setOperation('等待设备响应…');
    try { await withExclusiveGatt(() => action(deviceClient())); }
    catch (e) { setError(e.message); setOperation('操作未完成；可重新连接后重试。'); }
    finally { setPending(false); }
  }
  function saveBytes(bytes, name) {
    const url = URL.createObjectURL(new Blob([bytes], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  function exportName(record) {
    return textDownloadName(record.name || `${record.source}-capture`, record.id);
  }
  async function exportCached(record) {
    const store = artifactStore.current;
    if (!store || record.status !== 'complete') { setError('只有完整校验的本地记录可以导出。'); return; }
    const suggestedName = exportName(record);
    let handle = null;
    try {
      if (typeof window.showSaveFilePicker === 'function')
        handle = await window.showSaveFilePicker({ suggestedName });
    } catch (error) {
      if (error.name === 'AbortError') return;
      setError(`无法打开文件保存对话框：${error.message}`); return;
    }
    setPending(true); setError('');
    let writable = null, verifiedBytes = false;
    try {
      const cached = await store.readTransfer(record.id, { requireComplete: true });
      verifiedBytes = true;
      const textBytes = new TextEncoder().encode(decodeCachedText(cached.bytes));
      if (!handle) {
        saveBytes(textBytes, suggestedName);
        toast.info('已交给浏览器下载。');
        return;
      }
      writable = await handle.createWritable();
      beginTransfer(`下载 ${suggestedName}`, textBytes.length, 0, 'download');
      for (let offset = 0; offset < textBytes.length; offset += 64 * 1024) {
        const end = Math.min(offset + 64 * 1024, textBytes.length);
        await writable.write(textBytes.subarray(offset, end));
        updateTransfer(end, textBytes.length);
      }
      await writable.close(); writable = null;
      finishTransfer('complete', '已下载 UTF-8 文本；原始缓存未改变。');
    } catch (error) {
      try { await writable?.abort(); } catch { /* Preserve the original export error. */ }
      if (!verifiedBytes) setCacheReadErrors(current => ({ ...current, [record.id]: error.message }));
      finishTransfer('incomplete', error.message);
      setError(`导出失败：${error.message}`);
    } finally { setPending(false); }
  }
  function closeCachedViewer() {
    cacheViewerRequest.current++;
    setCacheViewer(null);
  }
  function openEphemeralViewer(bytes) {
    const text = decodeCachedText(bytes);
    setCacheViewer({ record: { name: `PSRAM · ${localTimestamp()}`, source: 'psram', ephemeral: true }, phase: 'ready', text, byteLength: bytes.length });
  }
  async function openCachedViewer(record) {
    if (record.status !== 'complete') { setError('只有完整校验的缓存可以查看。'); return; }
    const store = artifactStore.current;
    if (!store) { setError(cacheError || '本地 IndexedDB 不可用，无法查看缓存。'); return; }
    const requestId = ++cacheViewerRequest.current;
    setCacheViewer({ record, phase: 'loading' });
    try {
      const verified = await store.readTransfer(record.id, { requireComplete: true });
      if (requestId !== cacheViewerRequest.current) return;
      const text = decodeCachedText(verified.bytes);
      setCacheReadErrors(current => {
        if (!(record.id in current)) return current;
        const next = { ...current }; delete next[record.id]; return next;
      });
      setCacheViewer({ record: verified.record, phase: 'ready', text, byteLength: verified.bytes.length });
    } catch (error) {
      if (requestId !== cacheViewerRequest.current) return;
      const message = `缓存复核失败，未显示或修改缓存内容：${error.message}`;
      setCacheReadErrors(current => ({ ...current, [record.id]: message }));
      setCacheViewer({ record, phase: 'error', error: message });
    }
  }
  function requestConfirmation(action) { if (!pending) setConfirmAction(action); }
  async function confirmActionNow() {
    const action = confirmAction;
    setConfirmAction(null);
    if (action?.run) await action.run();
  }
  async function runClientOperation(action) {
    setPending(true); setError('');
    try { await downloadGate.current(() => action(client())); }
    catch (error) { setError(error.message); }
    finally { setPending(false); }
  }
  function deleteCached(record) {
    requestConfirmation({
      title: `删除本地缓存「${record.name || record.id}」？`,
      warning: '这只删除当前浏览器 IndexedDB 中这一条记录；不会操作设备、其他本地记录或 Flash 文件。',
      confirmText: '删除这条本地记录',
      run: async () => {
        try {
          await artifactStore.current?.deleteRecord(record.id);
          setLocalRecords(await artifactStore.current?.listRecords());
          setCacheReadErrors(current => { const next = { ...current }; delete next[record.id]; return next; });
          showSnackbar(`已删除本地缓存记录 ${record.name || record.id}；设备上的文件未改动。`);
        } catch (error) { setError(`删除本地缓存失败：${error.message}`); }
      },
    });
  }
  function deleteFlashFile(file) {
    requestConfirmation({
      title: `从设备 Flash 删除 ${file.name || logFileName(file.id)}？`,
      warning: `将只删除 ID ${file.id} 对应的这一个日志文件；不会格式化文件系统，不清理其他日志或本地缓存。此操作不可撤销。`,
      confirmText: `永久删除 ${file.name || logFileName(file.id)}`,
      run: () => runClientOperation(async c => {
        await c.deleteFile(file.id);
        setFiles(await c.listFiles());
        showSnackbar(`已删除设备上的 ${file.name || logFileName(file.id)}；本地缓存保持不变。`);
      }),
    });
  }
  function clearPsram() {
    requestConfirmation({
      title: '清空设备 PSRAM 日志缓冲？',
      warning: '这会不可撤销地清空当前 PSRAM 捕获和暂存尾块，并开始新的同步代次；在线同步会因代次变化停止。不会删除 Flash 日志或关闭 UART。',
      confirmText: '清空 PSRAM 缓冲',
      run: () => runOperation(async c => {
        await c.clearSnapshot();
        const info = await c.readSyncInfo(); setCaptureSyncInfo(info); await reconcilePsramRecords(info);
        if (characteristic.current) setData(parse(await gate.current(() => characteristic.current.readValue())));
        showSnackbar('PSRAM 缓冲已清空；Flash 日志与本地缓存未改动。');
      }),
    });
  }
  async function listFiles() {
    setPending(true); setError(''); setFiles([]);
    setProgress('如系统提示配对，请核对数字并在设备上长按 2 秒确认。');
    try {
      const found = await downloadGate.current(() => client().listFiles());
      setFiles(found); setProgress(''); toast.info(found.length ? `找到 ${found.length} 个已保存日志` : '暂无已保存日志');
    } catch (e) { setError(`无法读取列表：${e.message}`); setProgress(''); }
    finally { setPending(false); }
  }
  async function download(file, forceFresh = false) {
    const store = artifactStore.current, selectedDevice = device.current;
    if (!store || !selectedDevice?.id) { setError(cacheError || '本地 IndexedDB 不可用，无法创建可续传缓存。'); return; }
    let activeRecordId = null;
    setError(''); setProgress('正在读取设备文件身份…'); transferMeter.current = null;
    try {
      await downloadGate.current(async () => {
        const c = client();
        const info = await c.fileInfo(file.id);
        if (info.size !== file.size || info.encodedSize !== file.encodedSize)
          throw new Error('设备文件大小或 GZC 身份已变化；请重新读取文件列表');
        if (info.flags & 1) {
          const error = new Error('日志档案明确记录了数据缺口，不能当作完整原始日志导出');
          error.code = 'CAPTURE_GAP'; throw error;
        }
        let record = await store.findPartial({ deviceKey: selectedDevice.id, source: 'flash',
          remoteId: file.id, identity: info.fingerprint, expectedSize: info.size });
        let prefix = new Uint8Array(), startOffset = 0, transportOffset = 0, prefixBlocks = 0;
        const older = (await store.listRecords(selectedDevice.id)).filter(item =>
          item.source === 'flash' && item.remoteId === file.id && item.status === 'partial' &&
          item.identity !== info.fingerprint);
        if (record && !forceFresh) {
          try {
            const saved = await store.readTransfer(record.id);
            record = saved.record; prefix = saved.bytes; startOffset = record.nextOffset;
            transportOffset = record.transportOffset ?? 0; prefixBlocks = record.blockCount ?? 0;
          } catch (error) {
            setRefetchCandidate({ file: { ...file, size: info.size }, reason: error.message });
            setProgress('本地续传前缀校验失败；旧记录已保留。');
            return;
          }
          activeRecordId = record.id;
        } else if (older.length && !forceFresh) {
          setRefetchCandidate({ file: { ...file, size: info.size }, reason: '设备文件指纹与未完成缓存不匹配' });
          setProgress('文件身份已变化；旧片段不能拼接。');
          return;
        } else {
          if (forceFresh) {
            const staleRecords = new Map(older.map(item => [item.id, item]));
            if (record) staleRecords.set(record.id, record);
            for (const stale of staleRecords.values()) {
              if (stale.status === 'partial') await store.markUnresumable(stale.id, 'stale',
                '用户明确选择从设备头部重新读取；旧前缀不再参与续传');
            }
          }
          record = await store.createTransfer({ deviceKey: selectedDevice.id,
            deviceName: selectedDevice.name || 'GEEK-Capture', source: 'flash', remoteId: file.id,
            identity: info.fingerprint, name: info.outputName || rawLogFileName(file.id),
            expectedSize: info.size, encodedSize: info.encodedSize, transportOffset: 0, blockCount: 0,
            archiveRawStart: info.rawStart.toString(), archiveRawEnd: info.rawEnd.toString(),
            archiveRawCrc32: info.rawCrc32, archiveFlags: info.flags });
          activeRecordId = record.id;
        }
        setRefetchCandidate(null);
        beginTransfer(`读取 ${file.name || logFileName(file.id)}`, info.size, startOffset, 'flash');
        await c.download(info, {
          startOffset, transportOffset, prefix, prefixBlocks, fingerprint: info.fingerprint,
          onProgress: (offset, size) => updateTransfer(offset, size),
          onWindow: async window => {
            record = await store.appendVerifiedWindow(record.id, window.offset, window.chunks, {
              transportOffset: window.transportOffset, blockCount: (record.blockCount || 0) + window.chunks.length,
            });
          },
        });
        const cached = await store.readTransfer(record.id);
        if (crc32(cached.bytes) !== info.rawCrc32 || cached.bytes.length !== info.rawDataBytes)
          throw new Error('解压后的原始总长度或 CRC32 与 Flash 档案头不一致');
        const contentSha256 = await sha256Hex(cached.bytes);
        await store.finalizeTransfer(record.id, { expectedSize: info.size,
          fingerprint: info.fingerprint, contentSha256, integrity: 'verified' });
        setLocalRecords(await store.listRecords());
        finishTransfer('complete', '分块 CRC32 与文件 SHA-256 校验通过；已缓存，尚未导出。');
      });
    } catch (e) {
      if (activeRecordId && (e.code === 'CAPTURE_GAP' || e.code === 'ARCHIVE_CORRUPT' || e.code === 'FILE_IDENTITY_CHANGED'))
        await artifactStore.current?.markUnresumable(activeRecordId,
          e.code === 'CAPTURE_GAP' ? 'gap' : 'stale', e.message).catch(() => {});
      finishTransfer('incomplete', e.message);
      if (e.code === 'FILE_IDENTITY_CHANGED' || e.message.includes('SHA-256'))
        setRefetchCandidate({ file, reason: e.message });
      setError(`日志读取未完成：${e.message}`);
      setProgress('已校验的前缀保留为未完成缓存。');
    }
  }

  async function startPsramSync(existingRecord = null, { persist = true, onComplete = null } = {}) {
    const store = artifactStore.current, selectedDevice = device.current;
    if ((persist && !store) || !selectedDevice?.id || !extras.current?.syncInfo || !deviceClientRef.current) {
      setError('当前固件或浏览器未提供安全 PSRAM 同步能力。'); return;
    }
    if (syncAbort.current) return;
    const controller = new AbortController();
    syncAbort.current = controller;
    setSyncActive(true); setError(''); setSyncMessage('准备读取同步身份并提交当前暂存尾部…');
    setRefetchCandidate(null);
    let record = existingRecord;
    let startCursor = 0n;
    let ephemeralRecord = null;
    const ephemeralChunks = [];
    const storage = persist ? store : {
      createTransfer: async meta => (ephemeralRecord = { ...meta, id: 'ephemeral-psram-view', status: 'partial', nextOffset: 0 }),
      appendVerifiedWindow: async (_id, expectedOffset, chunks) => {
        if (!ephemeralRecord || ephemeralRecord.nextOffset !== expectedOffset) throw new Error('内存查看游标不连续');
        for (const chunk of chunks) {
          if (chunk.offset !== ephemeralRecord.nextOffset) throw new Error('内存查看数据块不连续');
          const bytes = chunk.bytes instanceof Uint8Array ? chunk.bytes.slice() : new Uint8Array(chunk.bytes).slice();
          ephemeralChunks.push(bytes); ephemeralRecord.nextOffset += bytes.length;
        }
        return ephemeralRecord;
      },
      readTransfer: async () => ({ record: ephemeralRecord, bytes: (() => {
        const bytes = new Uint8Array(ephemeralChunks.reduce((sum, chunk) => sum + chunk.length, 0));
        let offset = 0; for (const chunk of ephemeralChunks) { bytes.set(chunk, offset); offset += chunk.length; }
        return bytes;
      })() }),
      finalizeTransfer: async (_id, fields) => (ephemeralRecord = { ...ephemeralRecord, ...fields, status: 'complete' }),
      markUnresumable: async (_id, status, reason) => (ephemeralRecord = { ...ephemeralRecord, status, reason }),
      deleteRecord: async () => {},
      listRecords: async () => [],
    };
    const sameEpoch = (candidate, info) => candidate.bootId === info.bootId.toString() &&
      candidate.generation === info.generation.toString();
    const markProblem = async (status, reason) => {
      if (record?.status === 'partial') {
        try { record = await storage.markUnresumable(record.id, status, reason); } catch { /* Keep the prefix partial. */ }
      }
    };
    const appendSyncWindow = async (segmentBase, window) => {
      const expected = segmentBase + window.offset;
      const chunks = window.chunks.map(chunk => ({ ...chunk, offset: segmentBase + chunk.offset }));
      record = await storage.appendVerifiedWindow(record.id, expected, chunks);
    };
    try {
      await (async () => {
        const deviceApi = deviceClient(), streamApi = client();
        let info = await deviceApi.readSyncInfo();
        if (record) {
          if (record.deviceKey !== selectedDevice.id || record.source !== 'psram')
            throw new Error('本地记录类型或设备不匹配，拒绝续传');
          if (!sameEpoch(record, info)) {
            await markProblem('stale', '设备重启或 PSRAM 已清空，boot/generation 不匹配');
            throw new Error('设备重启或 PSRAM 已清空；旧记录不可续传，需明确开始新数据段');
          }
          if (record.pausedRxBytes !== info.pausedRxBytes.toString()) {
            await markProblem('gap', 'UART pause-drop counter changed since the cached prefix');
            throw new Error('UART 接收暂停期间有字节被丢弃；旧片段不能继续拼接');
          }
          try {
            const saved = await storage.readTransfer(record.id);
            record = saved.record;
          } catch (error) {
            await markProblem('stale', `local PSRAM prefix failed CRC validation: ${error.message}`);
            throw new Error(`本地 PSRAM 前缀校验失败；旧片段保留且不会续传，请读取新的同步段：${error.message}`);
          }
          startCursor = BigInt(record.startOffset);
        } else {
          startCursor = info.oldestOffset;
          const identity = `psram:${info.bootId.toString(16)}:${info.generation.toString(16)}:${startCursor}`;
          const stamp = localTimestamp();
          record = await storage.createTransfer({
            deviceKey: selectedDevice.id, deviceName: selectedDevice.name || 'GEEK-Capture',
            source: 'psram', remoteId: 0, identity,
            bootId: info.bootId.toString(), generation: info.generation.toString(),
            pausedRxBytes: info.pausedRxBytes.toString(),
            startOffset: startCursor.toString(), name: `psram_${stamp}.bin`,
            expectedSize: null,
          });
        }
        const resumedCursor = startCursor + BigInt(record.nextOffset);
        if (resumedCursor < info.oldestOffset) {
          await markProblem('gap', `PSRAM oldest cursor ${info.oldestOffset} advanced past ${resumedCursor}`);
          throw new Error(`PSRAM 覆盖缺口：未读游标 ${resumedCursor} 已早于保留起点 ${info.oldestOffset}；记录已停止续传`);
        }
        if (resumedCursor > info.writeOffset) throw new Error('本地续传游标超过设备写入位置；拒绝拼接');
        const initialTotal = info.writeOffset - resumedCursor;
        beginTransfer('PSRAM 快照同步', record.nextOffset + Number(initialTotal), record.nextOffset, 'psram');
        {
          if (controller.signal.aborted) throw new Error('同步已取消；仅保留未完成的连续前缀。');
          info = await deviceApi.readSyncInfo();
          setCaptureSyncInfo(info);
          if (info.bootId.toString() !== record.bootId || info.generation.toString() !== record.generation) {
            await markProblem('stale', '设备重启或 PSRAM 清空，sync identity changed');
            throw new Error('设备重启或 PSRAM 清空；停止同步并保留未完成片段');
          }
          if (info.pausedRxBytes.toString() !== record.pausedRxBytes) {
            await markProblem('gap', 'UART pause-drop counter changed during synchronization');
            throw new Error('UART 接收暂停期间有字节被丢弃；同步已停止并标记缺口');
          }
          const cursor = startCursor + BigInt(record.nextOffset);
          if (cursor < info.oldestOffset) {
            await markProblem('gap', `PSRAM oldest cursor ${info.oldestOffset} advanced past ${cursor}`);
            throw new Error(`PSRAM 覆盖缺口：未读游标 ${cursor} 已早于保留起点 ${info.oldestOffset}`);
          }
          if (cursor > info.writeOffset) throw new Error('PSRAM 同步游标超过设备写入位置');
          const cacheOffset = record.nextOffset;
          try {
            const segment = await downloadGate.current(() => streamApi.syncSegment({
              info, cursor, cacheOffset,
              signal: controller.signal,
              onProgress: (offset, total) => updateTransfer(offset, total),
              onWindow: window => appendSyncWindow(cacheOffset, window),
            }));
            const actualCursor = startCursor + BigInt(record.nextOffset);
            if (actualCursor !== segment.endOffset) throw new Error('IDB 连续游标与 PSRAM segment EOF 不一致');
            setSyncMessage(`连续同步 ${record.nextOffset} 字节；绝对游标 ${actualCursor}`);
          } catch (error) {
            if (controller.signal.aborted) throw error;
            if (error.code === 'PSRAM_GAP') {
              let latest = null;
              try { latest = await deviceApi.readSyncInfo(); } catch { /* Preserve the original gap. */ }
              if (latest && !sameEpoch(record, latest)) {
                error = Object.assign(new Error('设备重启或 PSRAM 已清空；旧同步段停止，不能拼接新代次。'),
                  { code: 'PSRAM_IDENTITY_CHANGED' });
              } else await markProblem('gap', error.message);
            }
            if (error.code === 'PSRAM_SNAPSHOT_CHANGED') {
              let latest = null;
              try { latest = await deviceApi.readSyncInfo(); } catch { /* Keep the prefix partial. */ }
              const nextCursor = startCursor + BigInt(record.nextOffset);
              if (latest && !sameEpoch(record, latest)) {
                error = Object.assign(new Error('设备重启或 PSRAM 已清空；旧同步段停止，不能拼接新代次。'),
                  { code: 'PSRAM_IDENTITY_CHANGED' });
              } else if (latest && nextCursor < latest.oldestOffset) {
                error = Object.assign(new Error(`PSRAM 覆盖缺口：未读游标 ${nextCursor} 已早于保留起点 ${latest.oldestOffset}`),
                  { code: 'PSRAM_GAP' });
                await markProblem('gap', error.message);
              }
            }
            if (error.code === 'PSRAM_IDENTITY_CHANGED') await markProblem('stale', error.message);
            throw error;
          }
        }
      })();

      if (controller.signal.aborted) throw new Error('同步已取消；仅保留未完成的连续前缀。');
      if (!existingRecord && record && record.nextOffset === 0 && device.current?.gatt?.connected) {
        await storage.deleteRecord(record.id); record = null;
        finishTransfer('complete', '本次快照为空；未创建缓存记录。');
        setSyncMessage('本次快照为空；未创建缓存记录。');
      }
      if (record && record.status === 'partial' && device.current?.gatt?.connected) {
        const latest = await withExclusiveGatt(() => deviceClient().readSyncInfo());
        if (latest.bootId.toString() !== record.bootId || latest.generation.toString() !== record.generation) {
          await markProblem('stale', 'device identity changed before finalization');
          throw new Error('设备身份在同步结束前变化；记录保留为不可续传状态');
        }
        if (latest.pausedRxBytes.toString() !== record.pausedRxBytes) {
          await markProblem('gap', 'UART pause-drop counter changed before finalization');
          throw new Error('UART 接收暂停期间有字节被丢弃；同步段未标记为完整');
        }
        const endCursor = startCursor + BigInt(record.nextOffset);
        setSyncMessage('正在校验本地连续数据段 SHA-256…');
        const cachedSegment = await storage.readTransfer(record.id);
        const contentSha256 = await sha256Hex(cachedSegment.bytes);
        record = await storage.finalizeTransfer(record.id, {
          expectedSize: record.nextOffset, fingerprint: contentSha256, integrity: 'verified',
        });
        if (persist) setLocalRecords(await store.listRecords());
        const moreBytes = latest.writeOffset > endCursor;
        const tail = latest.pendingRawBytes > 0n ? ` 快照后另有 ${latest.pendingRawBytes} 字节在设备暂存，可下次手动同步或保存。` : '';
        const sealedMessage = `连续 PSRAM 段已校验并缓存至 ${endCursor}；请求时的暂存尾部已提交。${moreBytes ? ' 快照后的新块未包含在本段。' : ''}${tail} 未清空设备缓冲。`;
        finishTransfer('complete', sealedMessage); setSyncMessage(sealedMessage);
        if (onComplete) await onComplete({ record, bytes: cachedSegment.bytes });
      }
    } catch (error) {
      if (record && error.code === 'PSRAM_GAP') await markProblem('gap', error.message);
      if (record && error.code === 'PSRAM_IDENTITY_CHANGED') await markProblem('stale', error.message);
      if (mounted.current) {
        finishTransfer('incomplete', error.message);
        setError(`PSRAM 同步未完成：${error.message}`);
        setSyncMessage(error.code === 'PSRAM_SNAPSHOT_CHANGED' ?
          '快照已失效；已校验的前缀保留为未完成，可在设备仍保留该游标时手动续传。' :
          '存在缺口、身份变化或未完成前缀；不可导出为完整记录。');
      }
    } finally {
      syncAbort.current = null;
      if (mounted.current) {
        setSyncActive(false);
        if (artifactStore.current) setLocalRecords(await artifactStore.current.listRecords().catch(() => []));
        if (terminalOpen && connected) startPreview();
      }
    }
  }

  function stopPsramSync() {
    syncAbort.current?.abort();
  }
  async function viewPsram() {
    await startPsramSync(null, {
      persist: false,
      onComplete: ({ bytes }) => {
        if (bytes.length) openEphemeralViewer(bytes);
        else setSyncMessage('当前 PSRAM 缓冲为空；没有可查看的数据。');
      },
    });
  }
  function applyBaud() {
    runOperation(async c => {
      const status = await c.setBaud(Number(baud ?? baudStatus?.current ?? data?.baud ?? 115200), next => {
        setBaudStatus(next);
        setData(current => current && { ...current, baud: next.current });
      });
      setBaud(null);
      showSnackbar(`波特率已应用并保存：${status.current.toLocaleString()}。`);
    });
  }

  return <ConsoleView app={{
    connected, pending, supported, error, operation,
    deviceName: device.current?.name, deviceKey: device.current?.id,
    data, baud, setBaud, baudStatus, uartRate,
    activeView, setActiveView,
    transfer, setTransfer, dismissTransferResult,
    refetchCandidate, setRefetchCandidate, download,
    cacheViewer, closeCachedViewer, cacheViewerCloseButton, cacheReady, cacheError,
    localRecords, cacheReadErrors, openCachedViewer, exportCached, deleteCached,
    files, progress, captureSyncInfo, gattDiscoveryIssues, syncActive, syncMessage,
    hasSyncInfo: !!extras.current?.syncInfo, hasSettings: !!extras.current,
    connect, disconnect, refresh, applyBaud,
    startPsramSync, viewPsram, stopPsramSync, clearPsram, listFiles, deleteFlashFile,
    terminalOpen, terminalKind, setTerminalKind, openTerminal, stopTerminal,
    lineEnding, setLineEnding, previewActive, live, terminalTx, terminalWarning, setTerminalWarning,
    terminalInput, onTerminalReady, hasPreviewCharacteristic: !!previewCharacteristic.current,
    confirmAction, setConfirmAction, confirmButton, confirmActionNow,
  }} />;
}
createRoot(document.getElementById('root')).render(<App/>);
