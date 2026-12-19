function safeDetail(value, limit = 240) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function errorCode(error) {
  const code = error?.code;
  if (typeof code === 'number' && Number.isInteger(code)) {
    const hresult = code < 0 || code > 0xffff ? ` (0x${(code >>> 0).toString(16).padStart(8, '0')})` : '';
    return `${code}${hresult}`;
  }
  return typeof code === 'string' ? safeDetail(code, 48) : '';
}

export function describeGattDiscoveryError(uuid, label, error) {
  const name = safeDetail(error?.name || 'Error', 48);
  const message = safeDetail(error?.message || error, 240);
  const code = errorCode(error);
  const detail = [name, code && `code ${code}`, message].filter(Boolean).join(' · ');
  const cause = name === 'NotFoundError'
    ? '特征未被当前 GATT 查询返回；这本身不能区分服务端注册问题与客户端缓存/发现问题。'
    : '操作系统/GATT 查询未能取得该特征；这本身不能证明设备缺少该特征。';
  return {
    uuid,
    label,
    name,
    code,
    message,
    display: `${label}特征发现失败（${detail}）。${cause}可断开后重新连接；若仍失败，可在系统蓝牙设置中“忘记设备”后重新配对。`,
  };
}

// Used by connect() so characteristic discovery errors keep their original
// browser/OS details instead of being collapsed into a firmware-capability bit.
export async function discoverGattCharacteristic(service, uuid, label) {
  try {
    return { characteristic: await service.getCharacteristic(uuid), issue: null };
  } catch (error) {
    return { characteristic: null, issue: describeGattDiscoveryError(uuid, label, error) };
  }
}
