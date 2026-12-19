// Real React + mock BLE regression for the three progress surfaces, the mobile
// tab list box and the browser-side UART rate estimate. Requires agent-browser.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const { port } = socket.address();
await new Promise(resolve => socket.close(resolve));
const session = `progress-regression-${process.pid}`;
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { stdio: 'ignore' });
function browser(...args) {
  return execFileSync('agent-browser', ['--session', session, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000 });
}
const fail = message => { throw new Error(message); };
try {
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) {
    try { ready = (await fetch(`http://127.0.0.1:${port}/test/console-fixture.html`)).ok; } catch { /* Starting. */ }
    if (!ready) await delay(100);
  }
  if (!ready) fail('fixture server did not start');

  browser('set', 'viewport', '390', '844');
  browser('open', `http://127.0.0.1:${port}/test/console-fixture.html`);
  browser('wait', '[data-testid=connect-button]');
  browser('find', 'role', 'button', 'click', '--name', '连接设备');
  browser('wait', '--fn', "document.querySelector('[role=tab]') !== null");

  // All four tabs stay on one row at 390px: every trigger shares the same top,
  // stays inside the list box, and its label is not clipped by the trigger.
  browser('eval', `(()=>{const list=document.querySelector('[role=tablist]'),box=list.getBoundingClientRect();
    const tabs=[...list.querySelectorAll('[role=tab]')].map(t=>t.getBoundingClientRect());
    if(tabs.length!==4)throw Error('expected four tabs');
    if(tabs.some(r=>r.top<box.top-0.5||r.bottom>box.bottom+0.5))throw Error('tabs overflow the tab list box');
    if(new Set(tabs.map(r=>Math.round(r.top))).size!==1)throw Error('expected one tab row at 390px');
    if(tabs.some((r,i)=>i&&r.left<tabs[i-1].right-0.5))throw Error('tab triggers overlap');
    const trigger=[...list.querySelectorAll('[role=tab]')].find(t=>t.textContent.includes('日志与缓存'));
    if(trigger.scrollWidth>trigger.clientWidth+1)throw Error('tab label does not fit at 390px');})()`);

  // Overview: state and rate share a row, PSRAM occupancy renders the reference bar.
  browser('eval', `(()=>{const card=[...document.querySelectorAll('[data-slot=card]')].find(c=>c.textContent.includes('设备概览'));
    const labels=[...card.querySelectorAll('p')].filter(p=>/^(设备状态|串口速率)$/.test(p.textContent));
     if(labels.length!==2||new Set(labels.map(p=>Math.round(p.getBoundingClientRect().top))).size!==1)throw Error('status and baud are not on one row');
     if(![...card.querySelectorAll('button')].some(b=>b.textContent.includes('查看当前 PSRAM 缓存')))throw Error('PSRAM view button missing');
    const track=card.querySelector('[data-slot=progress-track]'),indicator=card.querySelector('[data-slot=progress-indicator]');
    if(!track||!indicator)throw Error('PSRAM occupancy bar missing');
     if(getComputedStyle(track).height!=='8px'||getComputedStyle(indicator).backgroundColor!=='rgb(191, 245, 197)')throw Error('occupancy bar style drifted');})()`);

  // Home-page PSRAM view uses an in-memory snapshot only: it opens the viewer
  // directly and must not create an IndexedDB record.
  browser('eval', 'window.__consoleFixture.controlDelayMs = 120');
  browser('find', 'role', 'button', 'click', '--name', '查看当前 PSRAM 缓存');
  browser('wait', '--fn', "document.querySelector('button[aria-busy=\"true\"]') !== null");
  browser('eval', `(()=>{const button=document.querySelector('button[aria-busy="true"]');if(!button?.textContent.includes('正在同步'))throw Error('home PSRAM button did not become progress control');})()`);
  browser('wait', '--fn', "document.querySelector('[role=dialog] .logViewerEditor') !== null");
  browser('eval', `(()=>{
    const dialog=document.querySelector('[role=dialog]');
    if(!dialog?.textContent.includes('PSRAM SNAPSHOT · NOT SAVED'))throw Error('ephemeral PSRAM viewer marker missing');
    if(document.querySelectorAll('.cacheRow').length)throw Error('ephemeral PSRAM view persisted a cache row');
    document.querySelector('[role=dialog] button').click();
  })()`);
  browser('eval', 'window.__consoleFixture.controlDelayMs = 0');

  // Browser-side UART rates appear once preview bytes are flowing.
  browser('find', 'role', 'tab', 'click', '--name', '在线终端');
  browser('find', 'role', 'button', 'click', '--name', '打开终端');
  browser('wait', '--fn', 'window.__consoleFixture.previewResets >= 1');
  browser('eval', 'window.__consoleFixture.appendPreview(Array.from({length:400},(_,i)=>65+(i%26)))');
  browser('wait', '--fn', `(()=>{const card=[...document.querySelectorAll('[data-slot=card]')].find(c=>c.textContent.includes('接收诊断'));
    return /B\\/s/.test(card?.textContent||'')})()`);

  // PSRAM sync progress renders inside the PSRAM capture card, not at the top.
  browser('find', 'role', 'tab', 'click', '--name', '日志与缓存');
  browser('eval', 'window.__consoleFixture.controlDelayMs = 120');
  browser('find', 'role', 'button', 'click', '--name', '同步当前缓冲');
  browser('wait', '--fn', "document.querySelector('[data-testid=transfer-progress].active') !== null");
  browser('eval', `(()=>{const bar=document.querySelector('[data-testid=transfer-progress]');
    const card=bar.closest('[data-slot=card]');
    if(!card||!card.textContent.includes('PSRAM 捕获'))throw Error('PSRAM progress is not inside its card');
    if(bar.parentElement.closest('[data-slot=card]')!==card)throw Error('PSRAM progress is still hoisted to the top');})()`);
  browser('wait', '--fn', "document.querySelector('[data-testid=transfer-progress].complete') !== null");

  // Flash download progress renders inside the Flash card with totals and a percentage.
  browser('eval', 'window.__consoleFixture.controlDelayMs = 0');
  browser('wait', '--fn', "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='读取列表' && !b.disabled)");
  browser('eval', "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='读取列表').click()");
  browser('wait', '--fn', "[...document.querySelectorAll('button')].some(b=>b.textContent.includes('读取并缓存') && !b.disabled)");
  browser('eval', "[...document.querySelectorAll('button')].find(b=>b.textContent.includes('读取并缓存')).click()");
  browser('wait', '--fn', "document.querySelector('[data-testid=flash-transfer-progress]') !== null");
  browser('eval', `(()=>{const bar=document.querySelector('[data-testid=flash-transfer-progress]');
    const card=bar.closest('[data-slot=card]');
    if(!card||!card.textContent.includes('Flash 日志'))throw Error('Flash progress is not inside the Flash card');
    if(!/\\/+[^|]*%/.test(bar.innerText.replace(/\\s+/g,' ')))throw Error('Flash progress has no total or percentage');})()`);
  browser('wait', '--fn', "document.querySelector('[data-testid=flash-transfer-progress].complete') !== null");

  browser('eval', "if(document.documentElement.scrollWidth>innerWidth)throw Error('mobile overflow')");
  console.log('progress browser regression passed: mobile tab box, inline PSRAM/Flash bars, UART rate estimate');
} finally {
  try { browser('close'); } catch { /* Browser may not have started. */ }
  server.kill();
}
