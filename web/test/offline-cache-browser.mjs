// Production single HTML + real IndexedDB; BLE is mocked or unavailable.
// Requires npm run build and agent-browser.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port; await new Promise(done => server.close(done)); return port;
}
const devPort = await freePort(), builtPort = await freePort();
const dev = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(devPort), '--strictPort'], { stdio: 'ignore' });
const built = spawn('python3', ['-m', 'http.server', String(builtPort), '--bind', '127.0.0.1', '--directory', 'dist'], { stdio: 'ignore' });
const sessions = [`cache-supported-${process.pid}`, `cache-no-api-${process.pid}`];
function browser(session, ...args) { return execFileSync('agent-browser', ['--session', session, ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 }); }
async function ready(url) {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* Starting. */ }
    await delay(100);
  }
  throw new Error(`server not ready: ${url}`);
}
const url = `http://127.0.0.1:${builtPort}/index.html`;
const storeUrl = `http://127.0.0.1:${devPort}/artifact-store.js`;
const downloadUrl = `http://127.0.0.1:${devPort}/download.js`;
const setupUrl = `http://127.0.0.1:${devPort}/test/console-fixture.jsx?setupOnly=1`;
function seed(session) {
  browser(session, 'eval', `(async()=>{
    const {openArtifactStore}=await import(${JSON.stringify(storeUrl)}),{sha256Hex}=await import(${JSON.stringify(downloadUrl)});
    const s=await openArtifactStore(),raw=Uint8Array.of(65,0xe4,0xb8,0xad,0xff,10),hash=await sha256Hex(raw);
    async function complete(name){const r=await s.createTransfer({deviceKey:'controlled-fixture-device',source:'flash',identity:hash,name,expectedSize:raw.length});
      await s.appendVerifiedWindow(r.id,0,[{offset:0,bytes:raw}]);await s.finalizeTransfer(r.id,{fingerprint:hash,integrity:'verified'});return r.id}
    await complete('offline-good.bin');const corrupt=await complete('offline-corrupt.bin');
    const p=await s.createTransfer({deviceKey:'controlled-fixture-device',source:'flash',remoteId:3,identity:'partial',name:'offline-partial.bin',expectedSize:10});
    await s.appendVerifiedWindow(p.id,0,[{offset:0,bytes:Uint8Array.of(1,2)}]);s.close();
    await new Promise((resolve,reject)=>{const r=indexedDB.open('geek-capture-local');r.onerror=()=>reject(r.error);r.onsuccess=()=>{
      const db=r.result,tx=db.transaction('chunks','readwrite'),store=tx.objectStore('chunks'),q=store.get([corrupt,0]);
      q.onsuccess=()=>{const chunk=q.result;new Uint8Array(chunk.data)[0]^=1;store.put(chunk)};
      tx.oncomplete=()=>{db.close();resolve()};tx.onerror=()=>reject(tx.error)}});
  })()`);
}
function verifyCache(session) {
  browser(session, 'wait', '--fn', "document.querySelectorAll('.cacheRow').length===3");
  browser(session, 'eval', `(()=>{const p=[...document.querySelectorAll('.cacheRow')].find(x=>x.textContent.includes('offline-partial.bin'));
    if(!p||!p.textContent.includes('未完成')||[...p.querySelectorAll('button')].some(b=>/在线查看|查看文本|下载|续传/.test(b.textContent)))throw Error('partial record exposed offline')})()`);
  browser(session, 'eval', "[...document.querySelectorAll('.cacheRow')].find(x=>x.textContent.includes('offline-good.bin')).querySelector('button').click()");
  browser(session, 'wait', '--fn', "document.querySelector('.logViewerEditor .view-lines')?.textContent.includes('A中')===true");
  browser(session, 'click', '.cacheViewerHeader button');
  browser(session, 'eval', "window.__download=[];window.__downloadDone=false;window.showSaveFilePicker=async o=>{window.__downloadName=o.suggestedName;return {createWritable:async()=>({write:async b=>window.__download.push(...b),close:async()=>{window.__downloadDone=true}})}}");
  browser(session, 'eval', "[...document.querySelectorAll('.cacheRow')].find(x=>x.textContent.includes('offline-good.bin')).querySelectorAll('button')[1].click()");
  browser(session, 'wait', '--fn', 'window.__downloadDone===true');
  browser(session, 'eval', "if(!window.__downloadName.endsWith('.txt')||window.__download.join(',')!=='65,228,184,173,239,191,189,10')throw Error('bad text download')");
}
try {
  await Promise.all([ready(`http://127.0.0.1:${devPort}/test/console-fixture.html`),ready(url)]);
  const [supported, noApi] = sessions;
  browser(supported, '--init-script', resolve('test/mock-bluetooth-init.js'), 'open', url);
  seed(supported); browser(supported, 'open', url);
  browser(supported, 'eval', `import(${JSON.stringify(setupUrl)}).then(()=>true)`);
  verifyCache(supported);
  browser(supported, 'find', 'role', 'button', 'click', '--name', '连接设备');
  browser(supported, 'wait', '--fn', "document.querySelector('[role=tab]')!==null");
  browser(supported, 'find', 'role', 'tab', 'click', '--name', '日志与缓存');
  browser(supported, 'find', 'role', 'button', 'click', '--name', '断开');
  browser(supported, 'wait', '--fn', "!document.querySelector('[role=tab]')");
  verifyCache(supported);
  browser(supported, 'eval', "[...document.querySelectorAll('.cacheRow')].find(x=>x.textContent.includes('offline-corrupt.bin')).querySelector('button').click()");
  browser(supported, 'wait', '--fn', "document.querySelector('.cacheViewerStatus')?.textContent.includes('缓存复核失败')===true && !document.querySelector('.logViewerEditor')");
  browser(supported, 'click', '.cacheViewerHeader button');
  browser(supported, 'eval', "(()=>{const r=[...document.querySelectorAll('.cacheRow')].find(x=>x.textContent.includes('offline-corrupt.bin'));if(!r.querySelectorAll('button')[1].disabled)throw Error('corrupt cache download enabled')})()");

  browser(noApi, '--init-script', resolve('test/no-bluetooth-init.js'), 'open', url);
  seed(noApi); browser(noApi, 'open', url);
  browser(noApi, 'eval', "if(navigator.bluetooth || !document.querySelector('[data-testid=connect-button]').disabled)throw Error('Bluetooth unavailable scenario not configured')");
  verifyCache(noApi);
  console.log('offline cache browser regression passed: initial disconnect, disconnect after connection, no Web Bluetooth, CRC failure and partial permissions');
} finally {
  for (const session of sessions) try { browser(session, 'close'); } catch { /* May not have started. */ }
  dev.kill(); built.kill();
}
