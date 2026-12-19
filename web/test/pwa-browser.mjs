// PWA and single-file verification against the production build.
// Requires a prior npm run build and the agent-browser CLI.
import { spawn, execFileSync } from 'node:child_process';
import { cp, mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening'); const { port } = server.address();
  await new Promise(done => server.close(done)); return port;
}
const pwaPort = await freePort(), alonePort = await freePort();
const session = `pwa-test-${process.pid}`;
const pwa = spawn('python3', ['-m', 'http.server', String(pwaPort), '--bind', '127.0.0.1', '--directory', 'dist'], { stdio: 'ignore' });
const aloneDir = await mkdtemp(join(tmpdir(), 'geek-single-'));
await cp(resolve('dist/index.html'), join(aloneDir, 'index.html'));
const alone = spawn('python3', ['-m', 'http.server', String(alonePort), '--bind', '127.0.0.1', '--directory', aloneDir], { stdio: 'ignore' });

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
try {
  await Promise.all([ready(`http://127.0.0.1:${pwaPort}/index.html`), ready(`http://127.0.0.1:${alonePort}/index.html`)]);
  const url = `http://127.0.0.1:${pwaPort}/index.html`;
  browser('--init-script', resolve('test/mock-bluetooth-init.js'), 'open', url);
  browser('wait', '--fn', "document.querySelector('[data-testid=connect-button]') !== null");
  browser('eval', `(async()=>{
    const link=document.querySelector('link[rel=manifest]'); if(!link)throw Error('no manifest link');
    const res=await fetch(link.href); if(!res.ok)throw Error('manifest fetch '+res.status); const m=await res.json();
    if(!m.name||!m.short_name||!m.start_url||m.display!=='standalone')throw Error('bad manifest fields');
    if(!m.icons.some(i=>i.purpose==='maskable'))throw Error('no maskable icon');
    for(const i of m.icons){const r=await fetch(new URL(i.src,link.href));if(!r.ok)throw Error('icon '+i.src+' '+r.status);}
    if(!document.querySelector('link[rel=apple-touch-icon]'))throw Error('no apple-touch-icon');
    if(!document.querySelector('link[rel=icon][href^="data:image/svg+xml"]'))throw Error('inline favicon missing');
    return m.name;
  })()`);
  browser('wait', '--fn', 'navigator.serviceWorker && navigator.serviceWorker.controller !== null');
  browser('eval', `(async()=>{
    const reg=await navigator.serviceWorker.getRegistration(); if(!reg?.active)throw Error('worker not active');
    const prefix='geek-console-'+reg.scope+':';
    const keys=(await caches.keys()).filter(key=>key.startsWith(prefix));
    if(keys.length!==1||!/^[0-9a-f]{12}$/.test(keys[0].slice(prefix.length)))throw Error('cache not build-versioned: '+keys.join(','));
    const shell=await caches.open(keys[0]); for(const path of ['./index.html','./manifest.webmanifest','./favicon.ico','./icons/icon-192.png'])if(!await shell.match(path))throw Error('shell misses '+path);
    return keys[0];
  })()`);
  browser('set', 'offline', 'on'); browser('open', url);
  browser('wait', '--fn', "document.querySelector('[data-testid=connect-button]') !== null");
  browser('eval', `(()=>{if(!document.body.innerText.includes('设备控制台'))throw Error('offline shell did not render');return 'offline ok'})()`);
  browser('set', 'offline', 'off'); browser('close');
  browser('--init-script', resolve('test/mock-bluetooth-init.js'), 'open', `http://127.0.0.1:${alonePort}/index.html`);
  browser('wait', '--fn', "document.querySelector('[data-testid=connect-button]') !== null");
  browser('eval', `(()=>{if(!document.body.innerText.includes('设备控制台'))throw Error('single file did not render');return 'single file ok'})()`);
  console.log('pwa browser regression passed: manifest, icons, versioned worker cache, offline shell, lone single file');
} finally {
  try { browser('set', 'offline', 'off'); } catch { /* Browser may be closed. */ }
  try { browser('close'); } catch { /* Browser may not have started. */ }
  pwa.kill(); alone.kill();
}
