import React, { useEffect, useRef, useState } from 'react';
import { FitAddon, Ghostty, Terminal } from 'ghostty-web';
import wasmUrl from 'ghostty-web/ghostty-vt.wasm?url';
import { createTerminalNewlines } from './terminal-newlines.js';

let ghosttyPromise;
function loadGhostty() {
  if (!ghosttyPromise) {
    ghosttyPromise = Ghostty.load(wasmUrl).catch(error => {
      ghosttyPromise = null;
      throw error;
    });
  }
  return ghosttyPromise;
}

export default function GhosttyTerminal({ inputEnabled, active = true, lineEnding = 'auto', onData, onReady, onError }) {
  const host = useRef(null), terminalRef = useRef(null), fitRef = useRef(null), callbacks = useRef({});
  const newlines = useRef(null);
  if (!newlines.current) newlines.current = createTerminalNewlines(lineEnding);
  const [state, setState] = useState('loading'), [failure, setFailure] = useState('');
  callbacks.current = { inputEnabled, onData, onReady, onError };

  useEffect(() => {
    let disposed = false, terminal, fit, inputSubscription;
    loadGhostty().then(ghostty => {
      if (disposed || !host.current) return;
      terminal = new Terminal({
        ghostty, fontSize: 14,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        cursorBlink: true, scrollback: 10000,
        theme: { background: '#09110f', foreground: '#dce9e4', cursor: '#a2edaa', selectionBackground: '#47655d' },
      });
      fit = new FitAddon();
      fitRef.current = fit;
      terminal.loadAddon(fit);
      terminal.open(host.current);
      fit.fit(); fit.observeResize();
      terminal.options.disableStdin = !callbacks.current.inputEnabled;
      inputSubscription = terminal.onData(data => {
        if (callbacks.current.inputEnabled) callbacks.current.onData?.(data);
      });
      terminalRef.current = terminal;
      setState('ready');
      callbacks.current.onReady?.({
        write: bytes => terminal.write(newlines.current.write(bytes)),
        reset: () => { newlines.current.reset(); terminal.reset(); },
        focus: () => terminal.focus(),
      });
    }).catch(error => {
      if (disposed) return;
      const message = `Ghostty WASM 初始化失败：${error.message}`;
      setFailure(message); setState('error'); callbacks.current.onError?.(error);
    });
    return () => {
      disposed = true;
      inputSubscription?.dispose(); fit?.dispose(); terminal?.dispose();
      terminalRef.current = null; fitRef.current = null;
      callbacks.current.onReady?.(null);
    };
  }, []);

  useEffect(() => { newlines.current.setMode(lineEnding); }, [lineEnding]);

  useEffect(() => {
    if (terminalRef.current) terminalRef.current.options.disableStdin = !inputEnabled;
  }, [inputEnabled]);

  useEffect(() => {
    if (active) fitRef.current?.fit();
  }, [active]);

  return <div className="ghostty-shell relative overflow-hidden rounded-xl border border-[#293b38] bg-[#09110f]" aria-label="Ghostty UART 终端">
    <div className="ghostty-terminal h-[min(60vh,420px)] min-h-[260px] p-2" ref={host} />
    {state === 'loading' && <div className="terminal-overlay absolute inset-0 flex items-center justify-center bg-[#09110f]/80 text-sm text-[#9baea9]" role="status">正在加载 Ghostty WebAssembly…</div>}
    {state === 'error' && <div className="terminal-overlay terminal-error absolute inset-0 flex items-center justify-center bg-[#2a1817]/95 p-4 text-center text-sm text-[#ffb8a9]" role="alert">{failure}</div>}
  </div>;
}
