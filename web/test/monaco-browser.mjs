// The production single HTML, real React + IndexedDB, and test-only mock BLE.
// Requires a prior npm run build and the agent-browser CLI.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening'); const port = server.address().port;
  await new Promise(done => server.close(done)); return port;
}
const devPort = await freePort(), builtPort = await freePort();
const session = `monaco-test-${process.pid}`;
const dev = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(devPort), '--strictPort'], { stdio: 'ignore' });
const built = spawn('python3', ['-m', 'http.server', String(builtPort), '--bind', '127.0.0.1', '--directory', 'dist'], { stdio: 'ignore' });
function browser(...args) {
  return execFileSync('agent-browser', ['--session', session, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
}
async function ready(url) {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* Starting. */ }
    await delay(100);
  }
  throw new Error(`server not ready: ${url}`);
}
function openRecord(name) {
  browser('eval', `(()=>{window.__bench={start:performance.now(),done:false};const row=[...document.querySelectorAll('.cacheRow')].find(e=>e.innerText.includes(${JSON.stringify(name)}));if(!row)throw Error('missing record');row.querySelector('button').click();function tick(){if(document.querySelector('.logViewerEditor .view-line'))requestAnimationFrame(()=>{window.__bench.elapsed=performance.now()-window.__bench.start;window.__bench.done=true});else requestAnimationFrame(tick)}requestAnimationFrame(tick)})()`);
  browser('wait', '--fn', 'window.__bench?.done === true');
  return browser('eval', 'window.__bench.elapsed').trim();
}
try {
  await Promise.all([ready(`http://127.0.0.1:${devPort}/test/console-fixture.html`), ready(`http://127.0.0.1:${builtPort}/index.html`)]);
  const url = `http://127.0.0.1:${builtPort}/index.html`;
  const setup = `http://127.0.0.1:${devPort}/test/console-fixture.jsx?setupOnly=1`;
  browser('--init-script', resolve('test/mock-bluetooth-init.js'), 'open', url);
  browser('eval', `(async()=>{await import(${JSON.stringify(setup)});const line='2026-11-08 14:12:00.123 INFO BOOT device ready: temperature=24.1 voltage=3.3\\n';const normal=line.repeat(Math.ceil(3*1024*1024/line.length)).slice(0,3*1024*1024);await __consoleFixture.seedCache('normal.log',normal);await __consoleFixture.seedCache('long.log','X'.repeat(1024*1024-8)+'TAIL_END');await __consoleFixture.seedCache('offline.log','2026-11-09 12:34:56 INFO boot ready\\nERROR offline search\\nWARN cache\\n')})()`);
  browser('open', url);
  browser('eval', `import(${JSON.stringify(setup)}).then(()=>true)`);
  browser('eval', 'performance.clearResourceTimings();true');
  browser('set', 'offline', 'on');
  browser('find', 'role', 'button', 'click', '--name', '连接设备');
  browser('wait', '--fn', "document.querySelector('[role=tab]') !== null");
  browser('find', 'role', 'tab', 'click', '--name', '日志与缓存');
  const normal = openRecord('normal.log');
  browser('eval', "if(!document.querySelector('.logViewerEditor textarea.inputarea')?.readOnly)throw Error('editor is not DOM read-only');if(!document.querySelector('.line-numbers'))throw Error('line numbers absent')");
  browser('click', '.cacheViewerHeader button');
  const long = openRecord('long.log');
  browser('set', 'viewport', '390', '844');
  browser('eval', "(()=>{let r=document.querySelector('.logViewerEditor').getBoundingClientRect();if(r.left<0||r.right>innerWidth||document.documentElement.scrollWidth>innerWidth)throw Error('mobile overflow')})()");
  browser('uncheck', '.logViewerToolbar input');
  browser('wait', '--fn', "document.querySelector('.logViewerEditor')?.dataset.wordWrap === 'off'");
  browser('find', 'role', 'button', 'click', '--name', '搜索');
  browser('fill', '.find-widget textarea[aria-label=Find]', 'TAIL_END');
  browser('wait', '--fn', "document.querySelector('.find-widget .matchesCount')?.textContent.includes('1 of 1')");
  browser('wait', '--fn', "document.querySelector('.view-lines')?.textContent.includes('TAIL_END') === true");
  browser('press', 'Escape');
  browser('check', '.logViewerToolbar input');
  browser('wait', '--fn', "document.querySelector('.logViewerEditor')?.dataset.wordWrap === 'on'");
  browser('click', '.cacheViewerHeader button');
  openRecord('offline.log');
  browser('wait', '--fn', "document.querySelector('.view-lines')?.textContent.includes('ERROR') === true");
  browser('eval', "(()=>{let n=[...document.querySelectorAll('.view-lines span')];let t=x=>n.find(e=>e.textContent===x)?.className;if(!t('ERROR')||!t('INFO')||!t('boot')||t('ERROR')===t('INFO')||t('boot')===t('INFO'))throw Error('log tokens missing')})()");
  browser('find', 'role', 'button', 'click', '--name', '搜索');
  browser('fill', '.find-widget textarea[aria-label=Find]', 'offline');
  browser('wait', '--fn', "document.querySelector('.find-widget .matchesCount')?.textContent.includes('1 of 1')");
  browser('eval', "(()=>{const r=document.querySelector('.find-widget').getBoundingClientRect();if(r.left<0||r.right>innerWidth)throw Error('mobile search overflow')})()");
  browser('press', 'Escape');
  browser('wait', '--fn', "!!document.querySelector('.logViewerEditor') && !document.querySelector('.find-widget.visible')");
  browser('find', 'role', 'button', 'click', '--name', '搜索');
  browser('wait', '.find-widget.visible');
  browser('eval', "document.querySelector('.logViewerToolbar input').focus()");
  browser('press', 'Escape');
  browser('wait', '--fn', "!!document.querySelector('.logViewerEditor') && !document.querySelector('.find-widget.visible')");
  browser('eval', "document.querySelector('.logViewerToolbar input').focus()");
  browser('press', 'Escape');
  browser('wait', '--fn', "!document.querySelector('.logViewerEditor')");
  openRecord('offline.log');
  browser('click', '.cacheViewerHeader button');
  browser('wait', '--fn', "!document.querySelector('.logViewerEditor')");
  browser('eval', "(()=>{let w=MonacoEnvironment.getWorker();window.__worker=w;window.__workerState='waiting';w.onmessage=e=>window.__workerState=JSON.stringify(e.data);w.onerror=e=>window.__workerState='error '+e.message;w.postMessage({});w.postMessage({vsWorker:1,req:'1',channel:'default',method:'$initialize',args:[1],type:0})})()");
  browser('wait', '--fn', "window.__workerState !== 'waiting'");
  browser('eval', "(()=>{const s=JSON.parse(window.__workerState);if(s.seq!=='1'||s.err||navigator.onLine||performance.getEntriesByType('resource').length)throw Error('offline worker/resources failed')})()");
  console.log(`production offline Monaco passed; first paint including cache verification: 3 MiB normal ${normal} ms, 1 MiB single line ${long} ms`);
} finally {
  try { browser('close'); } catch { /* Browser may not have started. */ }
  dev.kill(); built.kill();
}
