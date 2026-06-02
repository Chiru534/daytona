const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const app = express();

const DAYTONA_ROOT = (process.env.DAYTONA_URL || 'https://box.zaby.io').replace(/\/+$/, '');
const DAYTONA_API = DAYTONA_ROOT + '/api';
const DAYTONA_KEY = process.env.DAYTONA_API_KEY;
if (!DAYTONA_KEY) {
  console.error('FATAL: DAYTONA_API_KEY is not set. Copy .env.example to .env and fill it in.');
  process.exit(1);
}
const PROXY_DOMAIN = process.env.PROXY_DOMAIN || 'box.zaby.io';
const DEFAULT_SNAPSHOT = process.env.DEFAULT_SNAPSHOT || 'devops-agent';
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '1mb' }));

// Config
app.get('/api/config', (req, res) => {
  res.json({
    proxyTemplateUrl: `https://{{PORT}}-{{sandboxId}}.${PROXY_DOMAIN}`,
    defaultSnapshot: DEFAULT_SNAPSHOT,
    hasApiKey: !!(req.headers['x-api-key'] || DAYTONA_KEY)
  });
});

// Proxy /toolbox/* to Daytona Toolbox API (command execution)
app.all('/toolbox/*', async (req, res) => {
  const url = `${DAYTONA_ROOT}${req.originalUrl}`;
  const apiKey = req.headers['x-api-key'] || DAYTONA_KEY;
  try {
    const resp = await fetch(url, {
      method: req.method,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: req.method !== 'GET' && req.method !== 'HEAD' ? JSON.stringify(req.body) : undefined
    });
    const text = await resp.text();
    try { res.status(resp.status).json(JSON.parse(text)); }
    catch { res.status(resp.status).send(text); }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Signed preview URL for a sandbox port (bypasses Dex auth)
app.get('/api/signed-url/:sandboxId/:port', async (req, res) => {
  const { sandboxId, port } = req.params;
  const apiKey = req.headers['x-api-key'] || DAYTONA_KEY;
  try {
    const resp = await fetch(`${DAYTONA_API}/sandbox/${sandboxId}/ports/${port}/signed-preview-url`, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });
    const data = await resp.json();
    res.status(resp.status).json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Proxy /api/* to Daytona REST API
app.all('/api/*', async (req, res) => {
  if (req.path === '/api/config') return; // handled above
  const path = req.originalUrl.replace(/^\/api/, '');
  const url = `${DAYTONA_API}${path}`;
  const apiKey = req.headers['x-api-key'] || DAYTONA_KEY;
  try {
    const resp = await fetch(url, {
      method: req.method,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: req.method !== 'GET' && req.method !== 'HEAD' ? JSON.stringify(req.body) : undefined
    });
    const data = await resp.json();
    res.status(resp.status).json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.use(express.static('public'));
app.get('*', (req, res) => res.sendFile(__dirname + '/public/index.html'));

const server = http.createServer(app);

// WebSocket server for handling browser upgrades
const wss = new WebSocket.Server({ noServer: true });

// VNC proxy: browser (noVNC) ↔ hub ↔ sandbox port 5900 via terminal WS (port 22222 signed URL)
//
// Problem: The Daytona terminal WebSocket does UTF-8 conversion on binary data,
// replacing invalid bytes with U+FFFD (replacement character). This corrupts
// the RFB protocol's binary pixel data (e.g., 0x00 → 0xEF 0xBF 0xBD).
//
// Solution: Run a Python relay in the sandbox that base64-encodes the VNC stream
// before it goes through the terminal, and decodes client data before sending
// to x11vnc. The hub decodes the base64 before forwarding to noVNC.
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname !== '/vnc-proxy') { socket.destroy(); return; }
  const sandboxId = url.searchParams.get('sandboxId');
  const vncPort = url.searchParams.get('port') || '5900';
  if (!sandboxId) { socket.destroy(); return; }

  (async () => {
    try {
      // Get signed token for port 22222 (terminal)
      const resp = await fetch(`${DAYTONA_API}/sandbox/${sandboxId}/ports/22222/signed-preview-url`, {
        headers: { 'Authorization': `Bearer ${DAYTONA_KEY}` }
      });
      const data = await resp.json();
      if (!data.token) throw new Error('No terminal token');

      const termUrl = `wss://22222-${data.token}.box.zaby.io/ws`;
      const term = new WebSocket(termUrl);

      term.on('open', () => {
        // Accept the browser WebSocket upgrade
        wss.handleUpgrade(req, socket, head, (client) => {
          console.log(`VNC: connecting sandbox=${sandboxId} vncPort=${vncPort}`);

          // Step 1: suppress terminal echo
          term.send('stty raw -echo -isig 2>/dev/null\n');

          let sttySettled = false;
          let setupBuf = '';
          let settleTimer = null;

          const onTermMsg = (msg) => {
            const str = typeof msg === 'string' ? msg : msg.toString('utf-8');

            if (!sttySettled) {
              // Discard stty echo + prompt
              setupBuf += str;
              if (settleTimer) clearTimeout(settleTimer);
              settleTimer = setTimeout(() => {
                sttySettled = true;
                console.log(`VNC: stty settled (${setupBuf.length} bytes discarded)`);
                setupBuf = '';

                // Step 2: launch the Python base64 relay in the sandbox
                // This script connects to x11vnc TCP, base64-encodes all data
                // flowing from server→client, and decodes client→server data.
                const pyScript = [
                  'import sys, base64, socket, threading',
                  '',
                  `s = socket.socket(); s.connect(("127.0.0.1", ${vncPort}))`,
                  '',
                  'def R():',
                  '    while True:',
                  '        d = s.recv(65536)',
                  '        if not d:',
                  '            break',
                  '        sys.stdout.write(base64.b64encode(d).decode() + "\\n")',
                  '        sys.stdout.flush()',
                  '',
                  'def W():',
                  '    for l in sys.stdin:',
                  '        l = l.strip()',
                  '        if l:',
                  '            try:',
                  '                s.sendall(base64.b64decode(l))',
                  '            except Exception:',
                  '                pass',
                  '',
                  't = threading.Thread(target=R, daemon=True)',
                  't.start()',
                  'W()',
                ].join('\n');
                const pyB64 = Buffer.from(pyScript, 'utf8').toString('base64');
                term.send(`python3 -c "import base64;exec(base64.b64decode('${pyB64}').decode())"\n`);

                // Phase 3: decode base64 lines from terminal, forward binary to client
                let b64Buf = '';
                let nonB64Logged = 0;
                const onB64Msg = (m) => {
                  const s = typeof m === 'string' ? m : m.toString('utf-8');
                  b64Buf += s;
                  const lines = b64Buf.split('\n');
                  b64Buf = lines.pop() || '';
                  for (const line of lines) {
                    const trimmed = line.replace(/\r/g, '').replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, '').trim();
                    if (!trimmed || !/^[A-Za-z0-9+/=]+$/.test(trimmed)) {
                      if (trimmed && nonB64Logged < 5) {
                        console.log(`VNC relay non-base64: ${trimmed.slice(0, 200)}`);
                        nonB64Logged++;
                      }
                      continue;
                    }
                    try {
                      const decoded = Buffer.from(trimmed, 'base64');
                      if (decoded.length > 0 && client.readyState === WebSocket.OPEN) {
                        client.send(decoded);
                      }
                    } catch (e) {}
                  }
                };
                term.off('message', onTermMsg);
                term.on('message', onB64Msg);

              }, 500);
              return;
            }
          };
          term.on('message', onTermMsg);

          // Client → terminal: base64-encode the client's RFB data
          client.on('message', (msg) => {
            if (term.readyState === WebSocket.OPEN) {
              const buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);
              term.send(base64Encode(buf) + '\n');
            }
          });
          client.on('close', () => { try { term.close(); } catch(e) {} });
          term.on('close', () => { try { client.close(); } catch(e) {} });
          term.on('error', (err) => {
            console.error('VNC: term error:', err.message);
            try { client.close(); } catch(e) {} }
          );
        });
      });

      term.on('error', (err) => {
        console.error('Terminal WS error:', err.message);
        socket.destroy();
      });
    } catch (e) {
      console.error('VNC proxy error:', e.message);
      socket.destroy();
    }
  })();
});

function base64Encode(buf) {
  return buf.toString('base64');
}

if (require.main === module) {
  server.listen(PORT, () => console.log(`Daytona Hub running on http://localhost:${PORT}`));
}

module.exports = app;
