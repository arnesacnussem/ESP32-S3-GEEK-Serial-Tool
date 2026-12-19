// Real React, IndexedDB and mock BLE; requires the agent-browser CLI.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const { port } = socket.address();
await new Promise(resolve => socket.close(resolve));
const session = `terminal-regression-${process.pid}`;
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { stdio: 'ignore' });
function browser(...args) {
  return execFileSync('agent-browser', ['--session', session, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
}
try {
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) {
    try { ready = (await fetch(`http://127.0.0.1:${port}/test/console-fixture.html`)).ok; } catch { /* Starting. */ }
    if (!ready) await delay(100);
  }
  if (!ready) throw new Error('fixture server did not start');
  browser('open', `http://127.0.0.1:${port}/test/console-fixture.html`);
  browser('wait', '[data-testid=connect-button]');
  browser('find', 'role', 'button', 'click', '--name', '连接设备');
  browser('wait', '--fn', "document.querySelector('[role=tab]') !== null");
  browser('eval', 'window.__consoleFixture.appendPreview([79,76,68])');
  browser('find', 'role', 'tab', 'click', '--name', '在线终端');
  browser('find', 'role', 'button', 'click', '--name', '打开终端');
  browser('wait', '--fn', 'window.__consoleFixture.previewResets === 1');
  browser('eval', "if (window.__consoleFixture.previewQueue.length || window.__consoleFixture.previewDelivered.length) throw Error('old preview was consumed instead of reset')");
  browser('eval', 'window.__consoleFixture.appendPreview([78,69,87])');
  browser('wait', '--fn', 'window.__consoleFixture.previewDelivered.length === 3');
  browser('eval', "if (window.__consoleFixture.previewDelivered.join(',') !== '78,69,87') throw Error('incorrect first live bytes')");
  browser('find', 'role', 'button', 'click', '--name', '关闭终端');
  browser('eval', 'window.__consoleFixture.appendPreview([88,88])');
  browser('find', 'role', 'button', 'click', '--name', '打开终端');
  browser('wait', '--fn', 'window.__consoleFixture.previewResets === 2');
  browser('eval', 'window.__consoleFixture.appendPreview([89])');
  browser('wait', '--fn', 'window.__consoleFixture.previewDelivered.length === 4');
  browser('eval', "if (window.__consoleFixture.previewDelivered.join(',') !== '78,69,87,89') throw Error('reopen leaked old preview')");
  browser('eval', "if ([...document.querySelectorAll('button')].some(b => /暂停预览|开始实时记录/.test(b.textContent))) throw Error('removed controls remain')");
  browser('wait', '.ghostty-terminal canvas');
  browser('eval', "window.__ghosttyNode=document.querySelector('.ghostty-terminal canvas')");
  browser('set', 'viewport', '375', '812');
  browser('eval', "(()=>{const s=document.querySelector('#terminal-newline').getBoundingClientRect();if(document.documentElement.scrollWidth>innerWidth||s.left<0||s.right>innerWidth||s.height<44)throw Error('mobile newline control layout')})()");
  browser('screenshot', join(tmpdir(), `${session}-mobile.png`));
  browser('set', 'viewport', '1280', '800');
  browser('eval', "if(document.documentElement.scrollWidth>innerWidth)throw Error('desktop overflow')");
  browser('screenshot', join(tmpdir(), `${session}-desktop.png`));
  browser('set', 'media', 'dark', 'reduced-motion');
  browser('eval', "if(!matchMedia('(prefers-reduced-motion: reduce)').matches || parseFloat(getComputedStyle(document.querySelector('.consoleTabs button')).transitionDuration)>0.001)throw Error('reduced-motion emulation failed')");
  browser('eval', "window.__consoleFixture.terminalWrites=[];window.__consoleFixture.appendPreview([65,10,66,13]);window.__consoleFixture.appendPreview([10,53,53,37,13,54,48,37])");
  browser('wait', '--fn', 'window.__consoleFixture.terminalWrites.flat().length >= 13');
  browser('eval', "if(window.__consoleFixture.terminalWrites.flat().join(',')!=='65,13,10,66,13,10,53,53,37,13,54,48,37')throw Error('auto newline/progress conversion differs')");
  browser('eval', "(()=>{let b=window.__consoleFixture.terminal.buffer.active,lines=Array.from({length:b.length},(_,i)=>b.getLine(i)?.translateToString(true)||'');if(!lines.some(x=>x.includes('60%'))||lines.some(x=>x.includes('55%')))throw Error('CR did not overwrite progress in actual Ghostty buffer')})()");
  browser('select', '#terminal-newline', 'cr');
  browser('eval', "window.__consoleFixture.terminalWrites=[];window.__consoleFixture.appendPreview([88,13]);window.__consoleFixture.appendPreview([10,89,13])");
  browser('wait', '--fn', 'window.__consoleFixture.terminalWrites.flat().length >= 6');
  browser('eval', "if(window.__consoleFixture.terminalWrites.flat().join(',')!=='88,13,10,89,13,10')throw Error('CR mode split pair differs')");
  browser('select', '#terminal-newline', 'raw');
  browser('eval', "window.__consoleFixture.terminalWrites=[];window.__consoleFixture.appendPreview([65,10,66,13,10])");
  browser('wait', '--fn', 'window.__consoleFixture.terminalWrites.flat().length >= 5');
  browser('eval', "if(window.__consoleFixture.terminalWrites.flat().join(',')!=='65,10,66,13,10')throw Error('raw mode changed bytes')");
  browser('select', '#terminal-newline', 'crlf');
  browser('eval', "window.__consoleFixture.terminalWrites=[];window.__consoleFixture.appendPreview([80,13]);window.__consoleFixture.appendPreview([10,81])");
  browser('wait', '--fn', 'window.__consoleFixture.terminalWrites.flat().length >= 4');
  browser('eval', "if(window.__consoleFixture.terminalWrites.flat().join(',')!=='80,13,10,81')throw Error('CRLF split pair differs')");
  browser('select', '#terminal-newline', 'lf');
  browser('eval', "window.__consoleFixture.terminalWrites=[];window.__consoleFixture.appendPreview([76,10,77,13]);window.__consoleFixture.appendPreview([10])");
  browser('wait', '--fn', 'window.__consoleFixture.terminalWrites.flat().length >= 6');
  browser('eval', "if(window.__consoleFixture.terminalWrites.flat().join(',')!=='76,13,10,77,13,10')throw Error('LF mode differs')");
  browser('select', '#terminal-newline', 'auto');
  browser('eval', "window.__consoleFixture.terminalWrites=[];window.__consoleFixture.appendPreview([27,93,48,59,88,10]);window.__consoleFixture.appendPreview([89,7,90,10])");
  browser('wait', '--fn', 'window.__consoleFixture.terminalWrites.flat().length >= 11');
  browser('eval', "if(window.__consoleFixture.terminalWrites.flat().join(',')!=='27,93,48,59,88,10,89,7,90,13,10')throw Error('fragmented ANSI control string changed')");
  browser('focus', '.ghostty-terminal textarea');
  browser('press', 'Enter');
  browser('wait', '--fn', 'window.__consoleFixture.writes.length > 0');
  browser('eval', "if(window.__consoleFixture.writes.flat().join(',')!=='13')throw Error('terminal TX bytes changed')");

  browser('scrollintoview', '.segmented');
  browser('find', 'role', 'button', 'click', '--name', '普通终端');
  browser('wait', '.plain-terminal');
  browser('eval', "if(document.querySelector('.segmented button[aria-pressed=true]')?.textContent.trim() !== '普通终端') throw Error('plain mode not selected')");
  browser('eval', 'window.__consoleFixture.appendPreview([80,76,65,73,78,10,54,48,37,13,56,48,37])');
  browser('wait', '--fn', "document.querySelector('.plainTerminalScroll').textContent.includes('60%')");
  browser('eval', "if(document.querySelector('.plainTerminalScroll').textContent.includes('\\x1b')) throw Error('plain terminal rendered ANSI bytes')");
  browser('fill', '.plainTerminalInput input', 'hi');
  browser('press', 'Enter');
  browser('wait', '--fn', "window.__consoleFixture.writes.flat().slice(-3).join(',') === '104,105,13'");
  browser('screenshot', join(tmpdir(), `${session}-plain.png`));

  browser('scrollintoview', '.segmented');
  browser('find', 'role', 'button', 'click', '--name', 'Ghostty');
  browser('wait', '.ghostty-terminal canvas');
  browser('wait', '--fn', "document.querySelector('.segmented button[aria-pressed=true]')?.textContent.trim() === 'Ghostty'");
  browser('eval', "window.__ghosttyNode=document.querySelector('.ghostty-terminal canvas')");

  browser('find', 'role', 'tab', 'click', '--name', '日志与缓存');
  browser('find', 'role', 'button', 'click', '--name', '同步当前缓冲');
  browser('wait', '--fn', "document.querySelector('[data-testid=transfer-progress].complete') !== null");
  browser('eval', "[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '在线查看').click()");
  browser('wait', '.logViewerEditor .monaco-editor');
  browser('eval', "if(!window.__ghosttyNode.isConnected || window.__ghosttyNode!==document.querySelector('.ghostty-terminal canvas'))throw Error('Monaco unmounted Ghostty')");
  browser('wait', '--fn', "document.querySelector('.logViewerEditor .view-lines')?.textContent.includes('GEEK') === true");
  browser('find', 'role', 'button', 'click', '--name', '搜索');
  browser('wait', '.find-widget.visible');
  browser('click', '.cacheViewerHeader button');
  browser('eval', "window.__download=[];window.showSaveFilePicker=async o=>{window.__downloadName=o.suggestedName;return {createWritable:async()=>({write:async b=>window.__download.push(...b),close:async()=>{window.__downloadDone=true}})}}");
  browser('eval', "[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '下载').click()");
  browser('wait', '--fn', 'window.__downloadDone === true');
  browser('eval', "{const f=window.__consoleFixture,expected=new TextEncoder().encode(new TextDecoder().decode(f.raw.slice(0,f.ringLength())));if(!window.__downloadName.endsWith('.txt') || expected.length!==window.__download.length || expected.some((b,i)=>b!==window.__download[i])) throw Error('download is not decoded UTF-8 text')}");
  console.log('terminal and text browser regression passed');
} finally {
  try { browser('close'); } catch { /* Browser may not have started. */ }
  server.kill();
}
