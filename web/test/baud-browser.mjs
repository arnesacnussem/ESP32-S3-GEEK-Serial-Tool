// Real React + mock Web Bluetooth regression; requires the agent-browser CLI.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const { port } = socket.address();
await new Promise(resolve => socket.close(resolve));
const session = `baud-regression-${process.pid}`;
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { stdio: 'ignore' });
function browser(...args) {
  return execFileSync('agent-browser', ['--session', session, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
}
async function ready() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/test/console-fixture.html`)).ok) return; } catch { /* Starting. */ }
    await delay(100);
  }
  throw new Error('fixture server did not start');
}
try {
  await ready();
  browser('open', `http://127.0.0.1:${port}/test/console-fixture.html`);
  browser('wait', '[data-testid=connect-button]');
  browser('find', 'role', 'button', 'click', '--name', '连接设备');
  browser('wait', '--fn', "document.querySelector('[role=tab]') !== null && window.__consoleFixture.baudReads > 0");
  browser('find', 'role', 'tab', 'click', '--name', '设备设置');
  browser('select', '#baud', '921600');
  browser('eval', 'window.__baudReadBaseline = window.__consoleFixture.baudReads');
  browser('wait', '--fn', 'window.__consoleFixture.baudReads >= window.__baudReadBaseline + 2');
  browser('eval', "if (document.querySelector('#baud').value !== '921600') throw new Error('poll reset baud draft to ' + document.querySelector('#baud').value)");
  browser('eval', 'window.__consoleFixture.holdNextBaudRead = true');
  browser('wait', '--fn', 'typeof window.__consoleFixture.releaseBaudRead === "function"');
  browser('select', '#baud', '230400');
  browser('eval', 'window.__consoleFixture.releaseBaudRead()');
  browser('wait', '--fn', 'window.__consoleFixture.releaseBaudRead === null');
  browser('eval', "if (document.querySelector('#baud').value !== '230400') throw new Error('in-flight read reset the new draft')");
  browser('select', '#baud', '921600');
  browser('find', 'role', 'tab', 'click', '--name', '状态');
  browser('eval', 'window.__baudReadBaseline = window.__consoleFixture.baudReads');
  browser('wait', '--fn', 'window.__consoleFixture.baudReads >= window.__baudReadBaseline + 2');
  browser('find', 'role', 'tab', 'click', '--name', '设备设置');
  browser('eval', "if (document.querySelector('#baud').value !== '921600') throw new Error('status poll reset baud draft to ' + document.querySelector('#baud').value)");
  browser('find', 'role', 'button', 'click', '--name', '应用');
  browser('wait', '--fn', 'window.__consoleFixture.baudWrites.length > 0');
  browser('eval', "if (window.__consoleFixture.baudWrites.at(-1) !== 921600) throw new Error('wrong baud sent to device')");
  browser('wait', '--fn', "![...document.querySelectorAll('button')].find(b => b.textContent.trim() === '应用')?.disabled");
  browser('eval', "if (document.querySelector('#baud').value !== '921600') throw new Error('successful apply did not show device baud')");

  browser('select', '#baud', '460800');
  browser('eval', 'window.__consoleFixture.baudResult = 4');
  browser('find', 'role', 'button', 'click', '--name', '应用');
  browser('wait', '--text', '设备忙，本次请求未被接受');
  browser('eval', 'window.__baudReadBaseline = window.__consoleFixture.baudReads');
  browser('wait', '--fn', 'window.__consoleFixture.baudReads >= window.__baudReadBaseline + 2');
  browser('eval', "if (document.querySelector('#baud').value !== '460800' || window.__consoleFixture.baud !== 921600) throw new Error('failed apply discarded draft or changed device')");

  // Hold an old connection's read, reconnect to a device readback with a
  // different rate, then release the stale result into the real GATT gate.
  browser('eval', 'window.__consoleFixture.baudResult = 2; window.__consoleFixture.holdNextBaudRead = true');
  browser('wait', '--fn', 'typeof window.__consoleFixture.releaseBaudRead === "function"');
  browser('find', 'role', 'button', 'click', '--name', '断开');
  browser('eval', 'window.__consoleFixture.baud = 57600');
  browser('find', 'role', 'button', 'click', '--name', '连接设备');
  browser('wait', '--fn', "document.querySelector('[role=tab]') !== null");
  browser('eval', 'window.__consoleFixture.releaseBaudRead()');
  browser('wait', '--fn', "document.querySelector('#baud') && !document.querySelector('#baud').disabled && document.querySelector('#baud').value === '57600'");
  browser('eval', "if (document.querySelector('#baud').value !== '57600') throw new Error('old connection read overwrote new device')");
  console.log('baud browser regression passed');
} finally {
  try { browser('close'); } catch { /* Browser may not have started. */ }
  server.kill();
}
