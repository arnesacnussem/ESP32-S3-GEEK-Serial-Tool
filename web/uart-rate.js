// Browser-side estimate of the device's UART throughput. The firmware is not
// asked for anything: RX counts preview bytes the page actually received and TX
// counts bytes the UART TX characteristic accepted. Both are lower bounds, since
// best-effort preview output and queue drops never reach the page.
export function createRateMeter({ windowMs = 3000, minSpanMs = 250, now = () => Date.now() } = {}) {
  if (!Number.isFinite(windowMs) || windowMs <= 0) throw new TypeError('invalid rate window');
  let events = [], firstAt = null;

  function prune(at) {
    const cutoff = at - windowMs;
    while (events.length && events[0].at < cutoff) events.shift();
  }

  function add(kind, bytes, at = now()) {
    if (kind !== 'rx' && kind !== 'tx') throw new TypeError('invalid rate channel');
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    if (firstAt === null) firstAt = at;
    prune(at);
    const last = events[events.length - 1];
    if (kind === 'rx' && last?.at === at) last.rx += bytes;
    else if (kind === 'tx' && last?.at === at) last.tx += bytes;
    else events.push({ at, rx: kind === 'rx' ? bytes : 0, tx: kind === 'tx' ? bytes : 0 });
  }

  function read(at = now()) {
    if (firstAt === null) return { rx: 0, tx: 0, measured: false };
    prune(at);
    let rx = 0, tx = 0;
    for (const event of events) { rx += event.rx; tx += event.tx; }
    const elapsed = Math.max(minSpanMs, Math.min(windowMs, at - firstAt));
    return { rx: rx * 1000 / elapsed, tx: tx * 1000 / elapsed, measured: true };
  }

  function reset() { events = []; firstAt = null; }

  return { addRx: (bytes, at) => add('rx', bytes, at), addTx: (bytes, at) => add('tx', bytes, at), read, reset };
}
