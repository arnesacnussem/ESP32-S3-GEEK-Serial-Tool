// Decode the complete verified byte sequence at once, including UTF-8 sequences
// that crossed IndexedDB chunk boundaries. The cached bytes are never changed.
export function decodeCachedText(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('cached text expects raw Uint8Array bytes');
  return new TextDecoder('utf-8').decode(bytes);
}

export function localTimestamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

export function textDownloadName(name, id, date = new Date()) {
  const clean = String(name || 'capture').replace(/\.[^.]*$/, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || 'capture';
  return `${clean}_${localTimestamp(date)}_${String(id).slice(0, 8).replace(/[^a-zA-Z0-9_-]/g, '_')}.txt`;
}
