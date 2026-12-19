export function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let amount = value / 1024, index = 0;
  while (amount >= 1024 && index < units.length - 1) { amount /= 1024; index++; }
  return `${amount.toFixed(1)} ${units[index]}`;
}

export function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const value = Math.ceil(seconds);
  if (value < 60) return `${value} 秒`;
  const minutes = Math.ceil(value / 60);
  if (minutes < 60) return `${minutes} 分`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

// Meter offsets are absolute within the file/ring segment. A resumed prefix is
// shown in completion but excluded from this attempt's speed calculation.
export class TransferMeter {
  constructor(now = () => performance.now()) { this.now = now; this.reset(); }

  reset(total = null, startOffset = 0) {
    this.total = Number.isSafeInteger(total) && total >= 0 ? total : null;
    this.startOffset = Math.max(0, startOffset);
    this.startedAt = this.now();
    this.lastAt = this.startedAt;
    this.lastTransferred = 0;
    this.instantaneousRate = 0;
    this.completed = this.startOffset;
  }

  update(completed, total = this.total) {
    const now = this.now();
    const currentTotal = Number.isSafeInteger(total) && total >= 0 ? total : null;
    const current = Number.isFinite(completed) && completed >= 0 ? completed : this.completed;
    const transferred = Math.max(0, current - this.startOffset);
    const elapsed = Math.max(0, (now - this.startedAt) / 1000);
    const sampleSeconds = (now - this.lastAt) / 1000;
    if (sampleSeconds > 0 && transferred > this.lastTransferred) {
      const sampleRate = (transferred - this.lastTransferred) / sampleSeconds;
      this.instantaneousRate = this.instantaneousRate
        ? this.instantaneousRate * 0.7 + sampleRate * 0.3
        : sampleRate;
    }
    this.completed = current;
    this.total = currentTotal;
    this.lastAt = now;
    this.lastTransferred = transferred;
    const averageRate = elapsed > 0 ? transferred / elapsed : 0;
    const remaining = currentTotal === null ? null : Math.max(0, currentTotal - current);
    return {
      completed: current,
      total: currentTotal,
      transferred,
      percent: currentTotal > 0 ? Math.min(100, current * 100 / currentTotal) : null,
      instantaneousRate: this.instantaneousRate,
      averageRate,
      etaSeconds: remaining !== null && averageRate > 0 ? remaining / averageRate : null,
    };
  }
}
// Dismissing a finished result never cancels an active transfer.
export function dismissTransferResult(transfer) {
  return transfer?.state === 'active' ? transfer : null;
}
