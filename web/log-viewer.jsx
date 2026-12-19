import React, { useEffect, useRef, useState } from 'react';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js';
import 'monaco-editor/esm/vs/editor/contrib/find/browser/findController.js';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker&inline';
import { Button } from './components/ui/button';

// Vite embeds this worker in the single HTML rather than requesting a file/CDN.
self.MonacoEnvironment = { getWorker: () => new EditorWorker() };

monaco.languages.register({ id: 'capture-log' });
monaco.languages.setMonarchTokensProvider('capture-log', {
  ignoreCase: true,
  tokenizer: { root: [
    [/\b(?:ERROR|FATAL)\b/, 'log-error'],
    [/\b(?:WARN|WARNING)\b/, 'log-warn'],
    [/\bINFO\b/, 'log-info'],
    [/\bDEBUG\b/, 'log-debug'],
    [/\b\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?/, 'log-time'],
    [/\b(?:BOOT|BOOTING|STARTUP|INITIALIZING|INITIALIZED|READY)\b/, 'log-boot'],
  ] },
});
monaco.editor.defineTheme('capture-dark', {
  base: 'vs-dark', inherit: true,
  rules: [
    { token: 'log-error', foreground: 'FF9F91', fontStyle: 'bold' },
    { token: 'log-warn', foreground: 'EACA77' },
    { token: 'log-info', foreground: 'A2EDAA' },
    { token: 'log-debug', foreground: '97AEC2' },
    { token: 'log-time', foreground: '8DB8AE' },
    { token: 'log-boot', foreground: '98C9E8' },
  ],
  colors: { 'editor.background': '#0b1211', 'editorLineNumber.foreground': '#718780' },
});

export default function LogViewer({ text }) {
  const host = useRef(null), editor = useRef(null);
  const [wrap, setWrap] = useState(true);
  useEffect(() => {
    const model = monaco.editor.createModel(text, 'capture-log');
    const instance = monaco.editor.create(host.current, {
      model, theme: 'capture-dark', readOnly: true, domReadOnly: true, automaticLayout: true,
      lineNumbers: 'on', wordWrap: 'on', minimap: { enabled: false },
      scrollBeyondLastLine: false, renderLineHighlight: 'none', folding: false,
      fontSize: 13, maxTokenizationLineLength: 20000, stopRenderingLineAfter: -1, largeFileOptimizations: true,
      ariaLabel: '只读日志文本',
    });
    editor.current = instance;
    return () => { editor.current = null; instance.dispose(); model.dispose(); };
  }, [text]);
  useEffect(() => { editor.current?.updateOptions({ wordWrap: wrap ? 'on' : 'off' }); }, [wrap]);
  return <>
    <div className="logViewerToolbar mb-2 flex flex-wrap items-center justify-between gap-2">
      <Button variant="outline" size="sm" className="border-[#3a514c] bg-transparent" onClick={() => editor.current?.getAction('actions.find')?.run()}>搜索</Button>
      <label className="flex items-center gap-2 text-xs text-[#9baea9]"><input type="checkbox" checked={wrap} onChange={event => setWrap(event.target.checked)} /> 自动换行</label>
    </div>
    <div ref={host} className="logViewerEditor h-[min(60vh,420px)] overflow-hidden rounded-xl border border-[#293b38]" aria-label="日志查看器" data-word-wrap={wrap ? 'on' : 'off'} />
  </>;
}
