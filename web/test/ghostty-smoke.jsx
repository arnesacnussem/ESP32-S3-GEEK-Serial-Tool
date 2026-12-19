import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import GhosttyTerminal from '../ghostty-terminal.jsx';
import '../style.css';
import '../feature-polish.css';

function GhosttySmoke() {
  const [status, setStatus] = useState('Loading official Ghostty Web WASM…');
  const [typed, setTyped] = useState('');
  const [terminal, setTerminal] = useState(null);
  return <main>
    <h1>Ghostty Web local smoke</h1>
    <p id="ghostty-status" role="status">{status}</p>
    <p id="ghostty-input" role="status">Terminal input bytes observed: {new TextEncoder().encode(typed).length}</p>
    <GhosttyTerminal inputEnabled onData={data => setTyped(current => current + data)} onReady={api => {
      setTerminal(api);
      if (!api) return;
      api.reset();
      api.write(new TextEncoder().encode('\x1b[32mGhostty WASM ready\x1b[0m\r\n'));
      setStatus('Ghostty WASM ready');
    }} onError={error => setStatus(`Ghostty load failed: ${error.message}`)} />
    <button disabled={!terminal} onClick={() => terminal?.write(new TextEncoder().encode('VT bytes: \x1b[1;36mOK\x1b[0m\r\n'))}>
      Write VT smoke bytes
    </button>
  </main>;
}

createRoot(document.getElementById('root')).render(<GhosttySmoke />);
