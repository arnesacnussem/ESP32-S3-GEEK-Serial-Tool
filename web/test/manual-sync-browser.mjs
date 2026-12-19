// Real React and IndexedDB with mock BLE; no device is accessed.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const socket = createServer().listen(0, '127.0.0.1'); await once(socket, 'listening');
const { port } = socket.address(); await new Promise(resolve => socket.close(resolve));
const session = `manual-sync-${process.pid}`;
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { stdio: 'ignore' });
function browser(...args) { return execFileSync('agent-browser', ['--session', session, ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 }); }
try {
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    try { ready = (await fetch(`http://127.0.0.1:${port}/test/console-fixture.html`)).ok; } catch { /* Starting. */ }
    if (!ready) await delay(100);
  }
  if (!ready) throw new Error('fixture server did not start');
  const url = `http://127.0.0.1:${port}/test/console-fixture.html`;
  browser('open', url);
  browser('wait', '--fn', '!!window.__consoleFixture');
  browser('eval', `(async()=>{const s=await (await import('/artifact-store.js')).openArtifactStore();
    const f=window.__consoleFixture,r=await s.createTransfer({deviceKey:'controlled-fixture-device',deviceName:'GEEK-Capture',
      source:'psram',remoteId:0,identity:'psram:1:0:0',bootId:'1',generation:String(f.generation),pausedRxBytes:'0',
      startOffset:'0',name:'resume-test.bin',expectedSize:null});
    await s.appendVerifiedWindow(r.id,0,[{offset:0,bytes:f.raw.slice(0,8192)}]);s.close()})()`);
  browser('open', url);
  browser('wait', '[data-testid=connect-button]');
  browser('find', 'role', 'button', 'click', '--name', '连接设备');
  browser('wait', '--fn', "document.querySelector('[role=tab]') !== null");
  browser('find', 'role', 'tab', 'click', '--name', '日志与缓存');
  browser('wait', '--fn', "[...document.querySelectorAll('.cacheRow')].some(r=>r.textContent.includes('resume-test.bin')&&[...r.querySelectorAll('button')].some(b=>b.textContent.includes('续传此段')))");
  browser('eval', "window.__expected=window.__consoleFixture.raw.slice();window.__consoleFixture.dropPsramReadyOnce=true;window.__consoleFixture.appendAfterSnapshot=Uint8Array.of(91,92,93)");
  browser('eval', "[...document.querySelectorAll('.cacheRow')].find(r=>r.textContent.includes('resume-test.bin')).querySelector('button').click()");
  browser('wait', '--fn', "[...document.querySelectorAll('.cacheRow')].some(r=>r.textContent.includes('resume-test.bin')&&r.textContent.includes('已校验'))");
  browser('eval', `(async()=>{const f=window.__consoleFixture;if(f.manualSeals!==1||f.staged!==3)throw Error('retry sealed again or post-snapshot stage lost');
    if(f.controlRequests.filter(r=>r.op===2&&r.flags===2).length<2)throw Error('READY retry not exercised');
    const s=await (await import('/artifact-store.js')).openArtifactStore(),r=(await s.listRecords()).find(x=>x.name==='resume-test.bin');
    const b=(await s.readTransfer(r.id,{requireComplete:true})).bytes;s.close();
    if(b.length!==window.__expected.length||b.some((v,i)=>v!==window.__expected[i]))throw Error('resumed bytes differ')})()`);
  browser('eval', "window.__before=[...document.querySelectorAll('.cacheRow')].length;window.__consoleFixture.raw=Uint8Array.of(7,8,9,10,11);window.__consoleFixture.staged=5");
  browser('eval', "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='同步当前缓冲').click()");
  browser('wait', '--fn', "window.__consoleFixture.manualSeals===2 && document.querySelectorAll('.cacheRow').length===window.__before+1");
  browser('eval', `(async()=>{const s=await (await import('/artifact-store.js')).openArtifactStore(),rs=await s.listRecords();
    const r=rs.find(x=>x.name!=='resume-test.bin'),b=(await s.readTransfer(r.id,{requireComplete:true})).bytes;s.close();
    if([...b].join(',')!=='7,8,9,10,11')throw Error('tail-only bytes differ')})()`);
  browser('eval', "window.__before=document.querySelectorAll('.cacheRow').length;window.__consoleFixture.raw=new Uint8Array();window.__consoleFixture.staged=0");
  browser('eval', "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='同步当前缓冲').click()");
  browser('wait', '--fn', "window.__consoleFixture.manualSeals===3 && document.body.innerText.includes('本次快照为空')");
  browser('eval', "if(document.querySelectorAll('.cacheRow').length!==window.__before)throw Error('empty snapshot created a record')");
  browser('eval', "window.__before=document.querySelectorAll('.cacheRow').length;window.__consoleFixture.raw=Uint8Array.from({length:8329},(_,i)=>i%251);window.__expected=window.__consoleFixture.raw.slice();window.__consoleFixture.staged=137");
  browser('eval', "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='同步当前缓冲').click()");
  browser('wait', '--fn', "window.__consoleFixture.manualSeals===4 && document.querySelectorAll('.cacheRow').length===window.__before+1");
  browser('eval', `(async()=>{const s=await (await import('/artifact-store.js')).openArtifactStore(),rs=await s.listRecords();
    const r=rs.find(x=>x.status==='complete'&&x.expectedSize===8329&&x.name!=='resume-test.bin');
    const b=(await s.readTransfer(r.id,{requireComplete:true})).bytes;s.close();
    if(b.length!==__expected.length||b.some((v,i)=>v!==__expected[i]))throw Error('full block plus tail differs')})()`);
  browser('eval', "window.__consoleFixture.raw=Uint8Array.of(11,12,13,14);window.__consoleFixture.staged=4;window.__consoleFixture.syncFaultOnStart='changed'");
  browser('eval', "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='同步当前缓冲').click()");
  browser('wait', '--fn', "window.__consoleFixture.manualSeals===5 && document.body.innerText.includes('快照已失效') && [...document.querySelectorAll('.cacheRow')].some(r=>r.textContent.includes('续传此段'))");
  browser('eval', "window.__consoleFixture.appendStage(Uint8Array.of(15,16));[...document.querySelectorAll('.cacheRow')].find(r=>r.textContent.includes('续传此段')).querySelector('button').click()");
  browser('wait', '--fn', "window.__consoleFixture.manualSeals===6 && ![...document.querySelectorAll('.cacheRow')].some(r=>r.textContent.includes('续传此段'))");
  browser('eval', `(async()=>{const s=await (await import('/artifact-store.js')).openArtifactStore(),rs=await s.listRecords();
    const r=rs.find(x=>x.status==='complete'&&x.expectedSize===6),b=(await s.readTransfer(r.id,{requireComplete:true})).bytes;s.close();
    if([...b].join(',')!=='11,12,13,14,15,16')throw Error('retry after snapshot invalidation differs')})()`);
  browser('eval', "window.__consoleFixture.raw=Uint8Array.of(1,2,3);window.__consoleFixture.staged=3;window.__consoleFixture.syncFaultOnStart='clear'");
  browser('eval', "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='同步当前缓冲').click()");
  browser('wait', '--fn', "window.__consoleFixture.manualSeals===7 && [...document.querySelectorAll('.cacheRow')].some(r=>r.textContent.includes('身份已变化'))");
  browser('eval', "window.__consoleFixture.raw=Uint8Array.of(4,5,6);window.__consoleFixture.staged=3;window.__consoleFixture.syncFaultOnStart='overwrite'");
  browser('eval', "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='同步当前缓冲').click()");
  browser('wait', '--fn', "window.__consoleFixture.manualSeals===8 && [...document.querySelectorAll('.cacheRow')].some(r=>r.textContent.includes('存在缺口'))");
  browser('eval', "window.__consoleFixture.syncOldestOverride=null;window.__consoleFixture.authorized=false;window.__beforeSeals=window.__consoleFixture.manualSeals");
  browser('eval', "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='同步当前缓冲').click()");
  browser('wait', '--fn', "document.body.innerText.includes('设备未授权读取 PSRAM 同步状态')");
  browser('eval', "if(window.__consoleFixture.manualSeals!==window.__beforeSeals)throw Error('unauthorized request sealed stage')");
  console.log('manual sync browser regression passed: full+tail, resume, READY retry, concurrent input, recoverable invalidation, clear, overwrite and denied');
} catch (error) {
  try { console.error(browser('eval', "({seals:__consoleFixture.manualSeals,staged:__consoleFixture.staged,rows:document.querySelectorAll('.cacheRow').length,before:window.__before,text:document.body.innerText.slice(-1800)})")); } catch { /* Preserve original error. */ }
  throw error;
} finally { try { browser('close'); } catch { /* Browser may not have started. */ } server.kill(); }
