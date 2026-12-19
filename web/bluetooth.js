export function requestCaptureDevice(bluetooth, service) {
  return bluetooth.requestDevice({ filters: [{ services: [service] }] });
}
