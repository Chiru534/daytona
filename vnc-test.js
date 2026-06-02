const WebSocket = require('ws');

const HUB = 'ws://localhost:3000/vnc-proxy?sandboxId=f01b089a-4bc4-4ea8-ab1d-ab8d8d3ab9fa&port=5900';
const ws = new WebSocket(HUB);
ws.binaryType = 'arraybuffer';

let state = 'init';
let rfbBuf = Buffer.alloc(0);

const log = (label, data) => {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let hex = '', ascii = '';
  for (let i = 0; i < Math.min(buf.length, 40); i++) {
    hex += buf[i].toString(16).padStart(2,'0') + ' ';
    ascii += (buf[i] >= 0x20 && buf[i] < 0x7f) ? String.fromCharCode(buf[i]) : '.';
  }
  console.log(`${label} (${buf.length}):`, hex, '|', ascii);
};

ws.on('open', () => {
  console.log('CONNECTED to hub');
});

ws.on('message', (data) => {
  const buf = Buffer.from(data);
  rfbBuf = Buffer.concat([rfbBuf, buf]);
  log(`RECV [${state}]`, buf);

  if (state === 'init' && rfbBuf.length >= 12) {
    const ver = rfbBuf.subarray(0, 12).toString('ascii');
    console.log('Server version:', ver.trim());
    if (ver.startsWith('RFB ')) {
      ws.send(Buffer.from('RFB 003.008\n'));
      rfbBuf = rfbBuf.subarray(12);
      state = 'security';
      console.log('→ sent client version');
    } else {
      console.log('BAD VERSION, hex:', rfbBuf.subarray(0, 12).toString('hex'));
      ws.close();
    }
  }

  if (state === 'security' && rfbBuf.length >= 2) {
    const numTypes = rfbBuf[0];
    log('security types', rfbBuf.subarray(0, 1 + numTypes));
    ws.send(Buffer.from([1]));
    rfbBuf = rfbBuf.subarray(1 + numTypes);
    state = 'auth';
    console.log('→ sent security type 1 (None)');
  }

  if (state === 'auth' && rfbBuf.length >= 4) {
    const result = rfbBuf.readUInt32BE(0);
    console.log('Security result:', result, result === 0 ? 'OK' : 'FAIL');
    rfbBuf = rfbBuf.subarray(4);
    if (result === 0) {
      ws.send(Buffer.from([1]));
      state = 'server-init';
      console.log('→ sent shared flag');
    } else {
      ws.close();
    }
  }

  if (state === 'server-init' && rfbBuf.length >= 24) {
    const fbWidth = rfbBuf.readUInt16BE(0);
    const fbHeight = rfbBuf.readUInt16BE(2);
    const nameLen = rfbBuf.readUInt32BE(20);
    console.log(`Framebuffer: ${fbWidth}x${fbHeight}, nameLen=${nameLen}`);
    // Check pixel format bytes
    const pixelFormat = rfbBuf.subarray(4, 20);
    console.log('Pixel format:', pixelFormat.toString('hex'));
    // Expected: 20 18 00 01 00 ff 00 ff 00 ff 10 08 00 00 00 00
    // Check for corruption (ef bf bd = replacement character)
    const hasCorruption = pixelFormat.includes(0xef);
    console.log('Has corruption:', hasCorruption);
    if (!hasCorruption && fbWidth > 0 && fbHeight > 0) {
      console.log('✓ FULL RFB HANDSHAKE COMPLETE - NO CORRUPTION');
    }
    state = 'done';
  }
});

setTimeout(() => {
  console.log('TIMEOUT - final state:', state);
  ws.close();
  process.exit(0);
}, 12000);
