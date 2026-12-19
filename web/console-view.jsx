import React from 'react';
import { Toaster } from 'sonner';
import {
  AlertCircle, ArrowDownToLine, Check, CircleDot, ExternalLink, HardDrive, Link2, Loader2,
  Play, RefreshCw, Square, Trash2, Unplug, Usb,
} from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from './components/ui/alert';
import { Badge } from './components/ui/badge';
import { Button } from './components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from './components/ui/card';
import { Progress } from './components/ui/progress';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './components/ui/tabs';
import { BAUDS, baudResultMessage } from './uart-snapshot.js';
import { formatBytes, formatEta } from './transfer-progress.js';
import GhosttyTerminal from './ghostty-terminal.jsx';
import PlainTerminal from './plain-terminal.jsx';
import LogViewer from './log-viewer.jsx';
import FirmwareDialog from './firmware-dialog.jsx';

const CARD = 'border-[#293b38] bg-[#14201e]';
const MUTED = 'text-[#9baea9]';
const GREEN = 'bg-[#a2edaa] text-[#0d1415] hover:bg-[#bff5c5]';
const OUTLINE = 'border-[#3a514c] bg-transparent';
const DANGER = 'border-[#713f3b] bg-transparent text-[#ffb8a9] hover:bg-[#2a1817]';
const INPUT = 'border-[#293b38] bg-[#101a19] font-mono';

const kb = n => `${(n / 1024).toFixed(1)} KiB`;

function Metric({ label, value, mono }) {
  return <div className="min-w-0">
    <p className={`text-xs ${MUTED}`}>{label}</p>
    <p className={`mt-1 truncate text-base font-medium ${mono ? 'font-mono tabular-nums' : ''}`}>{value}</p>
  </div>;
}

const BAR = 'mt-2 [&_[data-slot=progress-track]]:h-2 [&_[data-slot=progress-track]]:bg-[#3a514c] [&_[data-slot=progress-indicator]]:bg-[#bff5c5]';
const percentText = value => value === 0 ? '0%' : value < 0.1 ? '<0.1%' : `${value < 10 ? value.toFixed(1) : Math.round(value)}%`;
const rateText = value => (value >= 1024 ? `${(value / 1024).toFixed(1)} KB/s` : `${Math.round(value)} B/s`);

// One bar for every byte-moving surface. Only the fields that are known are
// rendered: a null total never invents a percentage or an ETA.
function TransferBar({ transfer, testId = 'transfer-progress', onDismiss }) {
  if (!transfer) return null;
  const active = transfer.state === 'active';
  return <div className={`${transfer.state} rounded-lg border border-[#35554a] bg-[#10211c] p-3`} data-testid={testId} aria-live="polite">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-sm font-medium text-[#c8d9d0]">{transfer.label}</span>
      <span className="flex items-center gap-2">
        {active ? <Badge className="bg-[#213f32] text-[#a2edaa]">传输中</Badge> :
          <Badge variant="outline" className={transfer.state === 'complete' ? 'border-[#35554a] text-[#a2edaa]' : 'border-[#795d3c] text-[#ffd48a]'}>
            {transfer.state === 'complete' ? '已完成' : '未完成'}
          </Badge>}
        {!active && onDismiss && <Button variant="ghost" size="sm" className="text-[#9baea9] hover:text-[#edf3f0]" onClick={onDismiss}>关闭</Button>}
      </span>
    </div>
    <Progress value={transfer.percent ?? 0} aria-label={transfer.label} className={BAR} />
    <div className={`mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs ${MUTED}`}>
      <span className="font-mono text-[#c8d9d0]">{formatBytes(transfer.completed)}
        {transfer.total === null ? '' : ` / ${formatBytes(transfer.total)}`}</span>
      {transfer.percent === null ? <span>总量未知</span> : <span className="font-mono">{percentText(transfer.percent)}</span>}
      {active && transfer.instantaneousRate > 0 && <span>{formatBytes(transfer.instantaneousRate)}/s</span>}
      {active && transfer.percent !== null && transfer.percent < 100 && transfer.etaSeconds !== null && transfer.etaSeconds >= 1 &&
        <span>剩余约 {formatEta(transfer.etaSeconds)}</span>}
    </div>
    {transfer.message && <p className={`mt-1.5 text-xs ${MUTED}`}>{transfer.message}</p>}
  </div>;
}

// PSRAM ring occupancy: capacity, not a transfer, so no rate or ETA.
function OccupancyBar({ used, capacity }) {
  const percent = capacity > 0 ? Math.min(100, used * 100 / capacity) : 0;
  return <div>
    <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3">
      <span className={`text-xs ${MUTED}`}>PSRAM 编码载荷</span>
      <span className="font-mono text-base font-medium tabular-nums text-[#a2edaa]">{kb(used)} / {kb(capacity)} · {percentText(percent)}</span>
    </div>
    <Progress value={percent} aria-label="PSRAM 编码载荷占用" className={BAR} />
  </div>;
}

function canResumePsramRecord(record, info, deviceKey) {
  if (!info || !record || record.deviceKey !== deviceKey || record.status !== 'partial' ||
      record.source !== 'psram' ||
      record.bootId !== info.bootId.toString() || record.generation !== info.generation.toString() ||
      record.pausedRxBytes !== info.pausedRxBytes.toString()) return false;
  try {
    const cursor = BigInt(record.startOffset) + BigInt(record.nextOffset);
    return cursor >= info.oldestOffset && cursor <= info.writeOffset;
  } catch { return false; }
}

function LoadingCard() {
  return <Card className={CARD}>
    <CardContent className="flex min-h-40 items-center justify-center gap-2 text-sm text-[#9baea9]">
      <Loader2 className="size-4 animate-spin" />正在读取设备状态…
    </CardContent>
  </Card>;
}

export default function ConsoleView({ app }) {
  const {
    connected, pending, supported, error, operation,
    deviceName, deviceKey, data, baud, setBaud, baudStatus, uartRate,
    activeView, setActiveView, transfer, setTransfer, dismissTransferResult,
    refetchCandidate, setRefetchCandidate, download,
    cacheViewer, closeCachedViewer, cacheViewerCloseButton, cacheReady, cacheError,
    localRecords, cacheReadErrors, openCachedViewer, exportCached, deleteCached,
    files, progress, captureSyncInfo, gattDiscoveryIssues, syncActive, syncMessage,
    hasSyncInfo, hasSettings,
    connect, disconnect, applyBaud,
    startPsramSync, stopPsramSync, clearPsram, listFiles, deleteFlashFile,
    viewPsram,
    terminalOpen, terminalKind, setTerminalKind, openTerminal, stopTerminal,
    lineEnding, setLineEnding, previewActive, live, terminalTx, terminalWarning,
    terminalInput, onTerminalReady, hasPreviewCharacteristic,
    confirmAction, setConfirmAction, confirmButton, confirmActionNow,
  } = app;

  const tabs = [
    ['status', '状态'], ['terminal', '在线终端'], ['logs', '日志与缓存'], ['settings', '设备设置'],
  ];
  return <main className="min-h-screen bg-[#0d1415] text-[#edf3f0]">
    <Toaster theme="dark" position="bottom-right" richColors closeButton mobileOffset={16} />
    <div className="mx-auto max-w-[1120px] px-4 py-6 sm:px-6 lg:py-10">
      <header className="mb-6">
        <div className="mb-3 flex items-center gap-3">
          <div className="flex size-9 items-center justify-center rounded-xl bg-[#a2edaa] text-[#0d1415]"><Usb className="size-5" /></div>
          <span className="font-mono text-sm tracking-[0.2em] text-[#a2edaa]">GEEK CAPTURE</span>
          <a href="https://github.com/arnesacnussem/ESP32-S3-GEEK-Serial-Tool"
            target="_blank" rel="noopener noreferrer"
            className="ml-auto inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md text-sm text-[#a2edaa] underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-[#a2edaa]">
            GitHub 仓库 <ExternalLink className="size-4" aria-hidden="true" />
          </a>
        </div>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">设备控制台</h1>
        <p className={`mt-2 text-sm ${MUTED}`}>串口捕获、可靠同步与设备诊断</p>
      </header>

      <Card className={`mb-4 ${CARD} [--card-spacing:--spacing(3)]`} data-testid="connection-card" aria-live="polite">
        <CardContent className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className={`size-3 shrink-0 rounded-full ${connected ? 'bg-[#a2edaa] shadow-[0_0_12px_#a2edaa]' : pending ? 'bg-[#f2cf78]' : 'bg-[#697975]'}`} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate font-medium">{connected ? (deviceName || 'GEEK-Capture') : pending ? '正在连接…' : '设备未连接'}</h2>
                {connected && <Badge className="bg-[#213f32] text-[#a2edaa]">在线</Badge>}
              </div>
              <p className={`mt-0.5 truncate text-sm ${MUTED}`}>{connected ? `蓝牙已连接${data?.baud ? ` · UART ${data.baud} baud` : ''}` :
                pending ? '请在系统蓝牙窗口完成配对确认' : '连接后可查看状态与日志'}</p>
            </div>
          </div>
          {connected ? <Button size="sm" onClick={disconnect} className={`${GREEN} shrink-0`}><Unplug data-icon="inline-start" />断开</Button> :
            <Button size="sm" data-testid="connect-button" onClick={connect} disabled={!supported || pending} className={`${GREEN} shrink-0`}>
              <Link2 data-icon="inline-start" />{pending ? '连接中…' : '连接设备'}
            </Button>}
        </CardContent>
      </Card>

      {!supported && <Alert className="mb-5 border-[#4c5a3f] bg-[#1a2418] text-[#d8e6c8]">
        <AlertCircle className="size-4" />
        <AlertTitle>当前环境无法通过蓝牙连接设备</AlertTitle>
        <AlertDescription>需要支持 Web Bluetooth 的浏览器与 HTTPS 页面。</AlertDescription>
      </Alert>}
      {error && <Alert className="mb-5 border-[#713f3b] bg-[#2a1817] text-[#ffb8a9]">
        <AlertCircle className="size-4" />
        <AlertTitle>需要处理</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>}
      {operation && connected && <p className={`mb-4 text-sm ${MUTED}`} role="status">{operation}</p>}

      {transfer?.kind === 'download' && <div className="mb-5">
        <TransferBar transfer={transfer} testId="export-progress" onDismiss={() => setTransfer(dismissTransferResult)} />
      </div>}

      {refetchCandidate && <Alert className="mb-5 border-[#795d3c] bg-[#2c241b] text-[#ffd48a]">
        <AlertCircle className="size-4" />
        <AlertTitle>无法验证续传身份</AlertTitle>
        <AlertDescription>{refetchCandidate.reason}
          <span className="mt-3 flex flex-wrap gap-2">
            <Button variant="outline" size="sm" className={OUTLINE} disabled={pending || !connected} onClick={() => download(refetchCandidate.file, true)}>从头重新读取</Button>
            <Button variant="ghost" size="sm" onClick={() => setRefetchCandidate(null)}>暂不处理</Button>
          </span>
        </AlertDescription>
      </Alert>}

      {cacheViewer && <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#030807]/85 p-3 sm:p-6" onMouseDown={event => {
        if (event.target === event.currentTarget) closeCachedViewer();
      }}>
        <section className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-auto rounded-2xl border border-[#293b38] bg-[#1b211f] p-4 sm:p-5" role="dialog" aria-modal="true" aria-labelledby="cache-viewer-title">
          <header className="cacheViewerHeader flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-medium tracking-[0.14em] text-[#8ebbad]">{cacheViewer.record.ephemeral ? 'PSRAM SNAPSHOT · NOT SAVED' : 'LOCAL VERIFIED COPY'}</p>
              <h2 id="cache-viewer-title" className="mt-1 text-base font-semibold">{cacheViewer.record.name || '缓存日志'}</h2>
            </div>
            <Button ref={cacheViewerCloseButton} variant="outline" size="sm" className={OUTLINE} onClick={closeCachedViewer}>关闭</Button>
          </header>
          {cacheViewer.phase === 'loading' && <p className={`cacheViewerStatus py-6 text-sm ${MUTED}`} role="status">正在从 IndexedDB 读取并复核所有分块 CRC32 与完整记录 SHA-256…</p>}
          {cacheViewer.phase === 'error' && <Alert className="cacheViewerStatus mt-4 border-[#713f3b] bg-[#2a1817] text-[#ffb8a9]" role="alert">
            <AlertCircle className="size-4" /><AlertTitle>缓存复核失败</AlertTitle>
            <AlertDescription>{cacheViewer.error}</AlertDescription>
          </Alert>}
          {cacheViewer.phase === 'ready' && <>
            <div className={`mt-3 flex flex-wrap justify-between gap-2 text-xs ${MUTED}`}>
              <span>已复核 CRC32 与 SHA-256</span>
              <span>{formatBytes(cacheViewer.byteLength)} · {cacheViewer.record.source === 'flash' ? 'Flash 日志' : cacheViewer.record.source === 'preview' ? '历史在线串口终端记录' : 'PSRAM 捕获'}</span>
            </div>
            <LogViewer text={cacheViewer.text} />
          </>}
        </section>
      </div>}

      {confirmAction && <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#030807]/85 p-4">
        <section className="w-full max-w-md rounded-2xl border border-[#713f3b] bg-[#1b211f] p-5" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-warning">
          <p className="text-xs font-medium tracking-[0.14em] text-[#ffb8a9]">不可撤销操作</p>
          <h2 id="confirm-title" className="mt-1 text-base font-semibold">{confirmAction.title}</h2>
          <p id="confirm-warning" className={`mt-2 text-sm ${MUTED}`}>{confirmAction.warning}</p>
          <div className="mt-5 flex flex-wrap gap-2">
            <Button ref={confirmButton} disabled={pending} onClick={confirmActionNow} className="bg-[#ffb8a9] text-[#2a1817] hover:bg-[#ffd0c6]">{confirmAction.confirmText}</Button>
            <Button variant="outline" disabled={pending} onClick={() => setConfirmAction(null)} className={OUTLINE}>取消</Button>
          </div>
        </section>
      </div>}

      {!connected ? <section data-testid="welcome-state">
        <Card className={CARD}>
          <CardContent className="flex min-h-64 flex-col items-center justify-center p-6 text-center">
            <div className="mb-4 flex size-12 items-center justify-center rounded-xl bg-[#213f32] text-lg font-semibold text-[#a2edaa]" aria-hidden="true">G</div>
            <h2 className="text-base font-semibold">{pending ? '正在建立安全连接' : '从连接设备开始'}</h2>
            {!pending && <FirmwareDialog />}
            {pending && <p className={`mt-2 max-w-sm text-sm ${MUTED}`}>请在设备上核对配对数字并确认。</p>}
          </CardContent>
        </Card>
      </section> : <Tabs value={activeView} onValueChange={setActiveView} className="gap-6">
        <TabsList className="consoleTabs mb-0 grid h-auto w-full grid-cols-4 gap-1 bg-[#14201e] p-1 group-data-horizontal/tabs:h-auto">
          {tabs.map(([id, label]) => <TabsTrigger key={id} value={id} id={`tab-${id}`}
            className="px-0.5 text-[13px] leading-tight sm:px-1.5 sm:text-sm">{label}</TabsTrigger>)}
        </TabsList>

        <TabsContent value="status" id="view-status" keepMounted className="mt-0">
          {data ? <><div className="grid gap-4 min-[840px]:grid-cols-2">
            <Card className={`${CARD} min-[840px]:col-span-2`}>
              <CardHeader>
                <CardTitle>设备概览</CardTitle><CardDescription>当前捕获与存储容量</CardDescription>
              </CardHeader>
              <CardContent className="grid grid-cols-2 gap-x-4 gap-y-5 sm:grid-cols-3">
                <Metric label="设备状态" value={data.mode} />
                <Metric label="串口速率" value={`${data.baud.toLocaleString()} baud`} mono />
                <div className="col-span-2 sm:col-span-1">
                  <OccupancyBar used={data.used} capacity={data.capacity} />
                </div>
                <div className="col-span-2 sm:col-span-3">
                  <Button disabled={pending || syncActive || !hasSyncInfo} onClick={viewPsram}
                    aria-busy={syncActive} className={`${GREEN} relative min-w-64 overflow-hidden`}>
                    {syncActive && transfer?.kind === 'psram' && <span aria-hidden="true"
                      className="absolute inset-y-0 left-0 bg-[#7bd487]/35 transition-[width] duration-300"
                      style={{ width: `${Math.max(0, Math.min(100, transfer.percent ?? 0))}%` }} />}
                    <span className="relative inline-flex items-center gap-2">
                      <HardDrive className="size-4" />
                      {syncActive && transfer?.kind === 'psram' ? `正在同步 ${transfer.percent === null ? '…' : percentText(transfer.percent)}` : '查看当前 PSRAM 缓存'}
                    </span>
                  </Button>
                  <p className={`mt-2 text-xs ${MUTED}`}>同步并校验后直接在线查看，不写入本地缓存，也不下载文件。</p>
                </div>
              </CardContent>
            </Card>

            {captureSyncInfo && <Card className={CARD} aria-label="压缩与捕获">
              <CardHeader>
                <CardTitle>压缩与捕获</CardTitle>
                <CardDescription>可靠同步游标与压缩器状态</CardDescription>
                <CardAction>
                  <Badge variant={captureSyncInfo.compressionBusy ? undefined : 'outline'}
                    className={captureSyncInfo.compressionBusy ? 'bg-[#213f32] text-[#a2edaa]' : 'border-[#3a514c] text-[#9baea9]'}>
                    {captureSyncInfo.compressionBusy ? '压缩中' : '空闲'}
                  </Badge>
                </CardAction>
              </CardHeader>
              <CardContent className="grid grid-cols-2 gap-4 text-sm">
                <Metric label="已存原始字节" value={formatBytes(Number(captureSyncInfo.rawDataBytes))} mono />
                <Metric label="接收游标 / 待编码" value={`${captureSyncInfo.rawReceivedOffset.toString()} / ${formatBytes(Number(captureSyncInfo.pendingRawBytes))}`} mono />
                <Metric label="Zstd 块 / 原样回退" value={`${captureSyncInfo.compressedBlocks} / ${captureSyncInfo.rawFallbackBacklog + captureSyncInfo.rawFallbackSize + captureSyncInfo.rawFallbackError}`} mono />
                <Metric label="后台压缩" value={captureSyncInfo.compressionBusy ? '进行中' : '空闲'} />
                <Metric label="压缩器 PSRAM 峰值" value={formatBytes(captureSyncInfo.zstdHeapPeak)} mono />
                <Metric label="压缩任务栈余量" value={captureSyncInfo.workerStackFreeBytes ? formatBytes(captureSyncInfo.workerStackFreeBytes) : '尚未测得'} />
                {(captureSyncInfo.gapCount || captureSyncInfo.storeDropBytes || captureSyncInfo.storeFault) &&
                  <Alert className="col-span-2 border-[#713f3b] bg-[#2a1817] text-[#ffb8a9]" role="alert">
                    <AlertCircle className="size-4" /><AlertTitle>捕获存在明确缺口</AlertTitle>
                    <AlertDescription>{captureSyncInfo.storeFault ? 'PSRAM 编码存储发生错误；后续数据未被标记为完整。' :
                      `存储失败 ${captureSyncInfo.storeDropBytes.toLocaleString()} B，保留 ${captureSyncInfo.gapCount} 个缺口记录。含缺口的数据不可作为完整日志导出。`}</AlertDescription>
                  </Alert>}
              </CardContent>
            </Card>}

            <Card className={CARD}>
              <CardHeader>
                <CardTitle>接收诊断</CardTitle>
              </CardHeader>
              <CardContent className="grid grid-cols-2 gap-4 text-sm">
                <Metric label="UART 接收（网页估算）" value={uartRate.measured ? rateText(uartRate.rx) : '—'} mono />
                <Metric label="UART 发送（网页估算）" value={uartRate.measured ? rateText(uartRate.tx) : '—'} mono />
                <Metric label="FIFO 溢出事件" value={data.fifo} mono />
                <Metric label="驱动缓冲满" value={data.driver} mono />
                <Metric label="PSRAM 覆盖字节" value={data.overwritten.toLocaleString()} mono />
                <Metric label="内部 RAM 空闲" value={kb(data.internal)} mono />
                <Metric label="PSRAM 空闲" value={kb(data.psram)} mono />
              </CardContent>
            </Card>
          </div>
          </> : <LoadingCard />}
        </TabsContent>

        <TabsContent value="terminal" id="view-terminal" keepMounted className="mt-0">
          <Card className={CARD}>
            <CardHeader className="flex-row flex-wrap items-start justify-between">
              <div><CardTitle>在线串口终端</CardTitle><CardDescription>实时预览</CardDescription></div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="segmented inline-flex items-center gap-1 rounded-lg border border-[#293b38] bg-[#101a19] p-1" role="group" aria-label="终端实现">
                  <Button type="button" size="sm" variant={terminalKind === 'ghostty' ? 'default' : 'ghost'} aria-pressed={terminalKind === 'ghostty'}
                    className={terminalKind === 'ghostty' ? GREEN : 'text-[#9baea9] hover:text-[#edf3f0]'} onClick={() => setTerminalKind('ghostty')}>Ghostty</Button>
                  <Button type="button" size="sm" variant={terminalKind === 'plain' ? 'default' : 'ghost'} aria-pressed={terminalKind === 'plain'}
                    className={terminalKind === 'plain' ? GREEN : 'text-[#9baea9] hover:text-[#edf3f0]'} onClick={() => setTerminalKind('plain')}>普通终端</Button>
                </div>
                {terminalOpen ? <Button size="sm" variant="outline" className={OUTLINE} onClick={stopTerminal}><Square data-icon="inline-start" />关闭终端</Button> :
                  <Button size="sm" onClick={openTerminal} className={GREEN}><Play data-icon="inline-start" />打开终端</Button>}
              </div>
            </CardHeader>
            <CardContent>
              <div className="mb-3 flex flex-wrap gap-2" aria-live="polite">
                <Badge variant="outline" className={previewActive ? 'border-transparent bg-[#213f32] text-[#a2edaa]' : 'border-[#3a514c] text-[#9baea9]'}>{previewActive ? '正在接收' : '终端未接收'}</Badge>
                <Badge variant="outline" className="border-[#3a514c] text-[#9baea9]">会话 {live?.session ?? '—'}</Badge>
                <Badge variant="outline" className="border-[#3a514c] text-[#9baea9]">丢弃 {live?.dropped ?? 0} B</Badge>
                <Badge variant="outline" className="border-[#3a514c] text-[#9baea9]">缺口 {live?.gaps ?? 0} 次</Badge>
              </div>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <label htmlFor="terminal-newline" className={`text-sm ${MUTED}`}>接收显示换行</label>
                <select id="terminal-newline" value={lineEnding} onChange={event => setLineEnding(event.target.value)}
                  className="h-11 min-w-[8.5rem] rounded-lg border border-[#3a514c] bg-[#101a19] px-2 text-sm text-[#edf3f0]">
                  <option value="auto">自动识别</option><option value="crlf">CRLF</option>
                  <option value="lf">LF</option><option value="cr">CR</option><option value="raw">原样</option>
                </select>
              </div>
              {terminalOpen && terminalKind === 'ghostty' && <GhosttyTerminal active={activeView === 'terminal'} inputEnabled={connected && !pending} lineEnding={lineEnding}
                onData={terminalInput} onReady={onTerminalReady} onError={e => app.setTerminalWarning(e.message)} />}
              {terminalOpen && terminalKind === 'plain' && <PlainTerminal active={activeView === 'terminal'} inputEnabled={connected && !pending} lineEnding={lineEnding}
                onData={terminalInput} onReady={onTerminalReady} onError={e => app.setTerminalWarning(e.message)} />}
              {connected && hasPreviewCharacteristic && <p className={`mt-3 text-xs ${MUTED}`} aria-live="polite">
                {live ? `会话 ${live.session} · 丢弃 ${live.dropped} B · 缺口 ${live.gaps} 次 · TX 队列 ${terminalTx.queuedBytes}/${terminalTx.capacityBytes} B` :
                  `TX 队列 ${terminalTx.queuedBytes}/${terminalTx.capacityBytes} B`}
              </p>}
              {terminalWarning && <Alert className="mt-3 border-[#713f3b] bg-[#2a1817] text-[#ffb8a9]" role="status">
                <AlertCircle className="size-4" /><AlertDescription>{terminalWarning}</AlertDescription>
              </Alert>}
              {!terminalOpen && <p className={`mt-3 text-sm ${MUTED}`}>打开终端后开始接收。</p>}
              {terminalOpen && !hasPreviewCharacteristic && <Alert className="mt-3 border-[#795d3c] bg-[#2c241b] text-[#ffd48a]">
                <AlertCircle className="size-4" /><AlertDescription>固件未提供在线串口终端接收特征；终端输入仍可发送。</AlertDescription>
              </Alert>}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="logs" id="view-logs" keepMounted className="mt-0">
          <div className="grid gap-4 min-[840px]:grid-cols-2">
            <Card className={CARD}>
              <CardHeader>
                <div className="flex items-start justify-between gap-3">
                  <div><CardTitle>PSRAM 捕获</CardTitle><CardDescription>校验后同步到本地，不清除设备数据。</CardDescription></div>
                  <HardDrive className="size-5 shrink-0 text-[#a2edaa]" />
                </div>
              </CardHeader>
              <CardContent>
                {captureSyncInfo && <div className="rounded-lg border border-[#293b38] bg-[#101a19] p-3 text-xs">
                  <strong className="text-sm font-medium text-[#a2edaa]">PSRAM 缓冲</strong>
                  <p className={`mt-1 ${MUTED}`}>原始 {formatBytes(Number(captureSyncInfo.writeOffset - captureSyncInfo.oldestOffset))} · 编码占用 {formatBytes(captureSyncInfo.encodedPayloadUsed)}/{formatBytes(captureSyncInfo.encodedCapacity)}</p>
                  <p className={`mt-1 ${MUTED}`}>代次 {captureSyncInfo.generation.toString()} · 游标 {captureSyncInfo.oldestOffset.toString()}–{captureSyncInfo.writeOffset.toString()}</p>
                </div>}
                {!hasSyncInfo && <Alert className="mt-3 border-[#795d3c] bg-[#2c241b] text-[#ffd48a]" role="alert">
                  <AlertCircle className="size-4" /><AlertDescription>{gattDiscoveryIssues.syncInfo?.display || 'PSRAM 游标特征不可用；请断开后重新连接。'}</AlertDescription>
                </Alert>}
                <div className="mt-4 flex flex-wrap gap-2">
                  <Button disabled={pending || syncActive || !hasSyncInfo} onClick={() => startPsramSync()} className={GREEN}><ArrowDownToLine data-icon="inline-start" />同步当前缓冲</Button>
                  {syncActive && <Button variant="outline" onClick={stopPsramSync} className={OUTLINE}>取消同步</Button>}
                  <Button variant="outline" disabled={pending || !hasSettings} onClick={clearPsram} className={DANGER}><Trash2 data-icon="inline-start" />清空设备 PSRAM…</Button>
                </div>
                {transfer?.kind === 'psram' && <div className="mt-4">
                  <TransferBar transfer={transfer} onDismiss={() => setTransfer(dismissTransferResult)} />
                </div>}
                {syncMessage && transfer?.message !== syncMessage && <p className={`mt-3 text-sm ${MUTED}`} role="status">{syncMessage}</p>}
              </CardContent>
            </Card>

            <Card className={CARD}>
              <CardHeader>
                <CardTitle>Flash 日志</CardTitle>
                <CardDescription>{files.length ? `${files.length} 个设备文件` : ''}</CardDescription>
                <CardAction>
                  <Button variant="outline" size="sm" disabled={pending} onClick={listFiles} className={OUTLINE}>
                    <RefreshCw data-icon="inline-start" />{files.length ? '刷新列表' : '读取列表'}
                  </Button>
                </CardAction>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                {progress && !transfer && <p className={`text-sm ${MUTED}`} role="status">{progress}</p>}
                {transfer?.kind === 'flash' && <TransferBar transfer={transfer} testId="flash-transfer-progress"
                  onDismiss={() => setTransfer(dismissTransferResult)} />}
                {files.length ? files.map(file => {
                  const cachedFile = localRecords.find(record => record.deviceKey === deviceKey && record.source === 'flash' && record.remoteId === file.id && record.expectedSize === file.size && record.status === 'complete');
                  const partial = localRecords.some(record => record.deviceKey === deviceKey && record.source === 'flash' && record.remoteId === file.id && record.status === 'partial');
                  const archiveWarning = file.corrupt ? 'GZC 容器头损坏' : file.flags & 1 ? '捕获含数据缺口，不可完整导出' : '';
                  return <article className="fileRow rounded-lg border border-[#293b38] p-3" key={file.id}>
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate font-mono text-sm">{file.name || `capture-${file.id}.gzc`}</p>
                        <p className={`mt-1 text-xs ${MUTED}`}>原始 {formatBytes(file.size)} · 存储 {formatBytes(file.encodedSize)} · Flash · ID {file.id}{archiveWarning ? ` · ${archiveWarning}` : ''}</p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {cachedFile ? <Button variant="outline" size="sm" disabled={pending} onClick={() => openCachedViewer(cachedFile)} className={OUTLINE}>在线查看</Button> :
                          <Button size="sm" disabled={pending || !cacheReady || !!archiveWarning} onClick={() => download(file)}
                            className="bg-[#253d34] text-[#a2edaa] hover:bg-[#315042]">{partial ? '校验并续传' : '读取并缓存'}</Button>}
                        <Button variant="outline" size="sm" disabled={pending} onClick={() => deleteFlashFile(file)} className={DANGER}><Trash2 data-icon="inline-start" />删除</Button>
                      </div>
                    </div>
                  </article>;
                }) : <p className={`py-8 text-center text-sm ${MUTED}`}>{progress || '尚未读取 Flash 日志列表。'}</p>}
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="settings" id="view-settings" keepMounted className="mt-0">
          {data ? <div className="grid gap-4 min-[1180px]:grid-cols-[1fr_1.2fr]">
            <Card className={CARD}>
              <CardHeader><CardTitle>UART 波特率</CardTitle><CardDescription>设备空闲后切换</CardDescription></CardHeader>
              <CardContent>
                <form onSubmit={event => { event.preventDefault(); applyBaud(); }} className="flex flex-wrap gap-2">
                  <select id="baud" value={baud ?? String(baudStatus?.current ?? data.baud ?? 115200)} onChange={event => setBaud(event.target.value)}
                    disabled={pending || !hasSettings} className="h-11 min-w-40 rounded-lg border border-[#293b38] bg-[#101a19] px-2.5 text-sm text-[#edf3f0] sm:h-8">
                    {BAUDS.map(value => <option key={value} value={value}>{value.toLocaleString()}</option>)}
                  </select>
                  <Button type="submit" disabled={pending || !hasSettings} className={`${GREEN} h-11 px-4 sm:h-8 sm:px-2.5`}>应用</Button>
                </form>
                {baudStatus && <p className="mt-4 flex items-center gap-2 text-sm text-[#a2edaa]"><Check className="size-4" />运行中：{baudStatus.current.toLocaleString()} · NVS：{baudStatus.known ? baudStatus.persisted.toLocaleString() : '未知'} · {baudResultMessage(baudStatus.result)}</p>}
              </CardContent>
            </Card>
            <Card className={CARD}>
              <CardHeader>
                <CardTitle>接收诊断</CardTitle>
              </CardHeader>
              <CardContent className="grid grid-cols-2 gap-4 text-sm">
                <Metric label="UART 接收（网页估算）" value={uartRate.measured ? rateText(uartRate.rx) : '—'} mono />
                <Metric label="UART 发送（网页估算）" value={uartRate.measured ? rateText(uartRate.tx) : '—'} mono />
                <Metric label="FIFO 溢出" value={data.fifo} mono />
                <Metric label="驱动缓冲满" value={data.driver} mono />
                <Metric label="PSRAM 覆盖" value={`${data.overwritten.toLocaleString()} B`} mono />
                <Metric label="内部 RAM 空闲" value={kb(data.internal)} mono />
                <Metric label="PSRAM 空闲" value={kb(data.psram)} mono />
              </CardContent>
            </Card>
          </div> : <LoadingCard />}
        </TabsContent>
      </Tabs>}

      <Card className={`mt-4 cacheSection ${CARD}`} aria-label="本地缓存" hidden={connected && activeView !== 'logs'}>
        <CardHeader>
          <CardTitle>本地缓存 <span className={`ml-1 text-sm font-normal ${MUTED}`}>{cacheReady ? `${localRecords.length} 条记录` : '本地存储'}</span></CardTitle>
          <CardAction><CircleDot className="size-5 text-[#52655f]" /></CardAction>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          {cacheError && <Alert className="border-[#713f3b] bg-[#2a1817] text-[#ffb8a9] sm:col-span-2" role="alert">
            <AlertCircle className="size-4" /><AlertDescription>{cacheError}</AlertDescription>
          </Alert>}
          {!cacheReady && !cacheError && <p className={`py-8 text-center text-sm ${MUTED} sm:col-span-2`}>正在打开本地缓存…</p>}
          {cacheReady && !localRecords.length && <p className={`py-8 text-center text-sm ${MUTED} sm:col-span-2`}>还没有本地记录。读取 Flash 日志或同步 PSRAM 后会显示在这里。</p>}
          {localRecords.map(record => {
            const size = record.status === 'complete' ? record.expectedSize : record.nextOffset;
            const sameDevice = connected && record.deviceKey === deviceKey;
            const resumableFile = sameDevice && record.source === 'flash' && files.find(file => file.id === record.remoteId && file.size === record.expectedSize);
            const resumablePsram = sameDevice && canResumePsramRecord(record, captureSyncInfo, deviceKey);
            let psramIssue = '';
            if (sameDevice && record.source === 'psram' && record.status === 'partial' && captureSyncInfo) {
              if (record.bootId !== captureSyncInfo.bootId.toString() || record.generation !== captureSyncInfo.generation.toString()) psramIssue = '设备重启或清空后身份变化';
              else if (record.pausedRxBytes !== captureSyncInfo.pausedRxBytes.toString()) psramIssue = '接收暂停期间出现数据缺口';
              else if (BigInt(record.startOffset) + BigInt(record.nextOffset) < captureSyncInfo.oldestOffset) psramIssue = 'PSRAM 已覆盖未读位置';
            }
            const state = cacheReadErrors[record.id] ? '缓存复核失败' : record.status === 'complete' ? (record.source === 'preview' ? '在线串口终端记录已结束' : '已校验') : record.status === 'gap' ? '存在缺口' :
              record.status === 'stale' ? '身份已变化' : psramIssue || '未完成';
            return <article className="cacheRow rounded-lg border border-[#293b38] p-4" key={record.id}>
              <div className="flex flex-wrap items-center gap-2">
                <p className="truncate font-mono text-sm">{record.name || `${record.source} capture`}</p>
                <Badge variant={record.status === 'complete' ? undefined : 'outline'}
                  className={record.status === 'complete' ? 'bg-[#213f32] text-[#a2edaa]' : 'border-[#795d3c] text-[#ffd48a]'}>{state}</Badge>
              </div>
              <p className={`mt-2 text-xs ${MUTED}`}>{formatBytes(size)} · {record.deviceName || 'GEEK'}{record.reason ? ` · ${record.reason}` : ''}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                {record.status === 'complete' ? <>
                   <Button variant="outline" size="sm" className={OUTLINE} disabled={pending} onClick={() => openCachedViewer(record)}>{cacheReadErrors[record.id] ? '重新校验并查看' : '在线查看'}</Button>
                  <Button variant="outline" size="sm" className={OUTLINE} disabled={pending || !!cacheReadErrors[record.id]} onClick={() => exportCached(record)}>下载</Button>
                </> : resumableFile ? <Button size="sm" className={GREEN} disabled={pending || !cacheReady} onClick={() => download(resumableFile)}>校验并续传</Button> :
                  resumablePsram ? <Button size="sm" className={GREEN} disabled={pending || syncActive} onClick={() => startPsramSync(record)}>续传此段</Button> : null}
                <Button variant="outline" size="sm" disabled={pending} onClick={() => deleteCached(record)} className={DANGER}><Trash2 data-icon="inline-start" />删除</Button>
              </div>
            </article>;
          })}
        </CardContent>
      </Card>

    </div>
  </main>;
}
