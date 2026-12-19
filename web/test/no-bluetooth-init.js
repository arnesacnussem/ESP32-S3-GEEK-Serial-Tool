// Test-only: simulate a browser without Web Bluetooth.
Object.defineProperty(navigator, 'bluetooth', { configurable: true, value: undefined });
