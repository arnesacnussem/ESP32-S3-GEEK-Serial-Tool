// The bootloader's flash checksum command uses MD5. Download integrity uses SHA-256.
export async function downloadImage(tag, image) {
  const response = await fetch(`./firmware/${tag}/${image.name}`);
  if (!response.ok) throw new Error(`固件下载失败（HTTP ${response.status}），请使用在线控制台。`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  if (bytes.length !== image.size || hex !== image.sha256) throw new Error('固件文件校验失败，已停止刷写。');
  return bytes;
}

export async function flashDevice(loader, manifest, mode, data, report) {
  const factory = mode === 'factory';
  const address = factory ? 0 : 0x10000;
  if (!factory && mode !== 'update') throw new Error('未知的刷写模式');
  if (data.length !== manifest[mode].size || (factory ? data.length !== 0x1000000 : data.length > 0x300000)) {
    throw new Error('固件大小与分区不匹配。');
  }
  report('正在识别芯片和 Flash…');
  await loader.main();
  if (loader.chip.CHIP_NAME !== 'ESP32-S3' || !loader.IS_STUB || await loader.detectFlashSize() !== '16MB') {
    throw new Error('需要 ESP32-S3 和 16 MB Flash，请检查设备及下载模式。');
  }
  if (!factory && await loader.flashMd5sum(0x8000, 0xc00) !== manifest.partitionMd5) {
    throw new Error('分区表不匹配，已停止更新。新设备请选「首次安装」。');
  }

  let end = data.length;
  if (factory) {
    // The erased tail of the empty LittleFS image is already FF after chip erase.
    // Skip it on the wire, but verify the complete 16 MiB below.
    while (end > 0 && data[end - 1] === 0xff) end--;
    end = Math.ceil(end / 4096) * 4096;
    report('正在擦除全部 Flash…');
    await loader.eraseFlash();
  }
  report('准备写入固件…');
  await loader.writeFlash({
    fileArray: [{ address, data: data.subarray(0, end) }],
    flashSize: 'keep', flashMode: 'keep', flashFreq: 'keep', eraseAll: false, compress: true,
    reportProgress: (_, written, total) => report('正在写入固件', Math.floor(100 * written / total)),
  });
  report('正在校验设备上的固件…');
  if (await loader.flashMd5sum(address, data.length) !== manifest[mode].md5) {
    throw new Error('写入校验失败，请重新进入下载模式后重试。');
  }
  try {
    await loader.after('hard_reset');
    return '刷写和校验完成。若设备未启动，请重新插拔 USB。';
  } catch {
    return '刷写和校验完成。自动重启失败，请重新插拔 USB。';
  }
}
