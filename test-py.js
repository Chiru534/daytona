const { WebSocket } = require('ws');
const https = require('https');
const fs = require('fs');
const key = fs.readFileSync('D:/daytona/daytona-hub/.env', 'utf8').match(/DAYTONA_API_KEY=(.+)/)[1];
const u = 'https://box.zaby.io/api/sandbox/f01b089a-4bc4-4ea8-ab1d-ab8d8d3ab9fa/ports/22222/signed-preview-url';
https.get(u, {headers:{Authorization:'Bearer '+key}}, (r) => {
  let d = ''; r.on('data', c => d += c); r.on('end', () => {
    const ws = new WebSocket('wss://22222-' + JSON.parse(d).token + '.box.zaby.io/ws');
    ws.on('message', (data) => {
      const buf = Buffer.from(data);
      let str = buf.toString('utf-8');
      const printable = str.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '?');
      console.log('MSG[' + buf.length + ']:', printable.substring(0, 400));
    });
    ws.on('open', () => {
      setTimeout(() => {
        console.log('=== Check Python ===');
        ws.send('which python3 python 2>/dev/null; python3 --version 2>&1\n');
      }, 500);
      setTimeout(() => {
        console.log('=== Test base64 relay ===');
        ws.send('stty raw -echo -isig 2>/dev/null; python3 -c "import sys,base64,socket,threading; s=socket.socket(); s.connect((\"127.0.0.1\",5900)); print(\"CONNECTED\"); sys.exit(0)" 2>&1\n');
      }, 3000);
    });
    setTimeout(() => { ws.close(); process.exit(0); }, 10000);
  });
});
