import React, { useState } from 'react';
import { ESPLoader, Transport } from 'esptool-js';
import { Usb } from 'lucide-react';
import { Button } from './components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from './components/ui/dialog';
import { Progress } from './components/ui/progress';
import { downloadImage, flashDevice } from './flash.js';
import manifest from './firmware.json';

export default function FirmwareDialog() {
  const [open, setOpen] = useState(false);
  const [factory, setFactory] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState({});
  const supported = window.isSecureContext && !!navigator.serial?.requestPort;
  const mode = factory ? 'factory' : 'update';

  async function install() {
    const report = (message, percent) => setStatus({ message, percent });
    setBusy(true);
    let transport;
    try {
      report('请选择 GEEK 的 USB 串口…');
      const port = await navigator.serial.requestPort();
      report('正在下载并校验固件…');
      const data = await downloadImage(manifest.tag, manifest[mode]);
      transport = new Transport(port);
      const loader = new ESPLoader({ transport, baudrate: 115200 });
      report(await flashDevice(loader, manifest, mode, data, report));
    } catch (error) {
      if (!transport && error.name === 'NotFoundError') setStatus({});
      else setStatus({ error: true, message: `刷写中止：${error.message}` });
    } finally {
      // A USB reset may already have disconnected the port.
      await transport?.disconnect().catch(() => {});
      setBusy(false);
      setConfirmed(false);
    }
  }

  return <Dialog open={open} onOpenChange={next => {
    if (busy) return;
    setOpen(next);
    setFactory(false);
    setConfirmed(false);
    setStatus({});
  }}>
    <DialogTrigger render={<Button variant="outline" className="mt-4 border-[#3a514c] bg-transparent text-[#a2edaa]" />}>
      <Usb aria-hidden="true" /> USB 刷写固件
    </DialogTrigger>
    <DialogContent showCloseButton={!busy} className="max-h-[90dvh] overflow-y-auto bg-[#14201e] text-[#edf3f0] sm:max-w-md">
      <DialogTitle>USB 刷写固件 · {manifest.tag.replace('firmware-', '')}</DialogTitle>
      <DialogDescription className="text-[#b6c9c3]">
        仅适用于 Waveshare ESP32-S3-GEEK（16 MB Flash）。请先保存日志，重启会丢失 PSRAM 中的数据。
      </DialogDescription>
      {supported ? <>
        <p>关闭占用串口的程序，按住 BOOT 插入 USB，松开后选择设备串口。刷写期间请勿拔出设备或关闭页面。</p>
        <fieldset disabled={busy} className="grid gap-2">
          <legend className="sr-only">刷写方式</legend>
          {[false, true].map(full => <label key={String(full)} className="flex cursor-pointer gap-3 rounded-lg border border-[#3a514c] p-3">
            <input type="radio" name="flash-mode" className="accent-[#a2edaa]" checked={full === factory}
              onChange={() => { setFactory(full); setConfirmed(false); setStatus({}); }} />
            <span>{full ? '首次安装 / 恢复' : '更新固件'}
              <span className={`mt-1 block text-xs ${full ? 'text-[#ffb8a9]' : 'text-[#b6c9c3]'}`}>
                {full ? '擦除全部 Flash，重新初始化日志分区。' : '仅更新已有应用，保留 Flash 日志、设置和配对。'}
              </span>
            </span>
          </label>)}
          {factory && <label className="flex items-center gap-2 text-[#ffb8a9]">
            <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
            我确认清空全部日志、设置和配对信息
          </label>}
        </fieldset>
        <div role="status" className={status.error ? 'break-words text-[#ffb8a9]' : 'text-[#a2edaa]'}>
          {status.message}
          {status.percent != null && <> {status.percent}%<Progress aria-label="固件写入进度" value={status.percent} className="mt-2" /></>}
        </div>
        <Button onClick={install} disabled={busy || (factory && !confirmed)}
          className={factory ? 'bg-[#ffb8a9] text-[#2a1817] hover:bg-[#ffd0c6]' : 'bg-[#a2edaa] text-[#0d1415] hover:bg-[#bff5c5]'}>
          {busy ? '刷写中…' : factory ? '选择串口并清空安装' : '选择串口并更新'}
        </Button>
      </> : <p>此浏览器不支持 Web Serial。请用电脑上的 Chrome 或 Edge 通过 HTTPS 打开控制台。</p>}
      <a href={`https://github.com/arnesacnussem/ESP32-S3-GEEK-Serial-Tool/releases/tag/${manifest.tag}`}
        target="_blank" rel="noopener noreferrer" className="text-center text-[#a2edaa] underline underline-offset-4">下载固件和校验文件</a>
    </DialogContent>
  </Dialog>;
}
