export function captureReadback(settings, syncInfo) {
  const enabled = typeof settings?.uartCaptureEnabled === 'boolean' ? settings.uartCaptureEnabled : null;
  const mismatch = enabled !== null && typeof syncInfo?.captureEnabled === 'boolean' &&
    enabled !== syncInfo.captureEnabled;
  return {
    enabled,
    mismatch,
    label: enabled === null ? 'UART 状态未知' : enabled ? 'UART 接收中' : 'UART 已暂停',
  };
}

// At most one automatic read is queued; foreground GATT operations can pass
// between polls even when a device takes longer than the polling interval.
export function startStatusPolling({ gate, read, interval = 100, schedule = setInterval, cancel = clearInterval }) {
  let active = true, outstanding = false;
  const timer = schedule(() => {
    if (outstanding) return;
    outstanding = true;
    gate(() => active ? read() : undefined).catch(() => {}).finally(() => { outstanding = false; });
  }, interval);
  return () => { active = false; cancel(timer); };
}
