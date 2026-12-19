import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPlainTerminalModel } from './plain-terminal-model.js';
import { createTerminalNewlines } from './terminal-newlines.js';
import { Button } from './components/ui/button';
import { Input } from './components/ui/input';

export default function PlainTerminal({ inputEnabled, lineEnding = 'auto', onData, onReady, onError }) {
  const model = useRef(null), newlines = useRef(null), callbacks = useRef({});
  const scroll = useRef(null), input = useRef(null);
  const [lines, setLines] = useState(() => ['']);
  const [value, setValue] = useState('');
  const autoScroll = useRef(true);
  if (!model.current) model.current = createPlainTerminalModel();
  if (!newlines.current) newlines.current = createTerminalNewlines(lineEnding);
  callbacks.current = { inputEnabled, onData, onReady, onError };

  useEffect(() => {
    let disposed = false;
    try {
      callbacks.current.onReady?.({
        write: bytes => {
          if (disposed || !bytes?.length) return;
          model.current.feed(newlines.current.write(bytes));
          setLines(model.current.snapshot());
        },
        reset: () => {
          if (disposed) return;
          newlines.current.reset();
          model.current.reset();
          setLines(model.current.snapshot());
        },
        focus: () => input.current?.focus(),
      });
    } catch (error) {
      callbacks.current.onError?.(error);
    }
    return () => {
      disposed = true;
      callbacks.current.onReady?.(null);
    };
  }, []);

  useEffect(() => { newlines.current.setMode(lineEnding); }, [lineEnding]);

  useLayoutEffect(() => {
    const node = scroll.current;
    if (node && autoScroll.current) node.scrollTop = node.scrollHeight;
  }, [lines]);

  function send() {
    if (!callbacks.current.inputEnabled || !value) return;
    callbacks.current.onData?.(`${value}\r`);
    setValue('');
    input.current?.focus();
  }

  return <div className="plain-terminal overflow-hidden rounded-xl border border-[#293b38] bg-[#09110f]">
    <div className="plainTerminalScroll h-[min(60vh,420px)] min-h-[260px] overflow-auto p-3 font-mono text-xs leading-5" ref={scroll} onScroll={event => {
      const node = event.currentTarget;
      autoScroll.current = node.scrollHeight - node.scrollTop - node.clientHeight < 32;
    }}>
      {lines.map((line, index) => <div className="plainTerminalLine flex gap-3" key={index}>
        <span className="plainTerminalNumber w-8 shrink-0 select-none text-right text-[#52655f]" aria-hidden="true">{String(index + 1).padStart(3, '0')}</span>
        <span className="plainTerminalText whitespace-pre-wrap break-all text-[#dce9e4]">{line || '\u00a0'}</span>
      </div>)}
    </div>
    <form className="plainTerminalInput flex gap-2 border-t border-[#293b38] p-2" onSubmit={event => { event.preventDefault(); send(); }}>
      <Input ref={input} value={value} onChange={event => setValue(event.target.value)}
        placeholder="发送至 UART；Enter 附带 CR" maxLength={1024} disabled={!inputEnabled}
        aria-label="普通终端发送内容" className="h-11 border-[#3a514c] bg-[#101a19] font-mono" />
      <Button type="submit" disabled={!inputEnabled || !value} className="h-11 bg-[#a2edaa] text-[#0d1415] hover:bg-[#bff5c5]">发送</Button>
    </form>
  </div>;
}
