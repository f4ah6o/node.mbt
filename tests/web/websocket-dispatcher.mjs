import { Duplex } from 'node:stream';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';

const observations = [];
let current;
for (const type of ['open', 'ping', 'pong', 'close']) {
  channel('undici:websocket:' + type).subscribe(info => {
    const fields = [type, info.websocket === current];
    if (type === 'open') {
      const { status, statusText, headers } = info.handshakeResponse;
      fields.push(info.protocol, info.extensions, status, statusText, headers['sec-websocket-protocol']);
    } else if (type === 'close') fields.push(info.code, info.reason);
    else fields.push(info.payload.toString('hex'));
    observations.push(fields);
  });
}

function serverFrame(opcode, data) {
  const bytes = Buffer.from(data);
  return Buffer.concat([Buffer.from([opcode, bytes.length]), bytes]);
}

async function run(route) {
  const lifecycle = [];
  const writes = [];
  let pending = Buffer.alloc(0);
  const socket = new Duplex({
    read() {},
    write(bytes, encoding, done) {
      // A writer may emit the mask, header and short payload separately.
      pending = Buffer.concat([pending, bytes]);
      while (pending.length >= 2) {
        const opcode = pending[0] & 15;
        const mask = !!(pending[1] & 128);
        const size = pending[1] & 127;
        const end = 2 + (mask ? 4 : 0) + size;
        if (pending.length < end) break;
        pending = pending.subarray(end);
        writes.push([opcode, mask, size]);
        if (opcode === 8) {
          setImmediate(() => {
            this.push(serverFrame(0x88, [3, 232, 111, 107]));
            setImmediate(() => this.destroy());
          });
        }
      }
      done();
    },
  });
  socket.ref = () => lifecycle.push('ref');
  socket.unref = () => lifecycle.push('unref');
  let offered;
  const dispatcher = {
    dispatch(options, handler) {
      const { method, origin, path, headers, upgrade } = options;
      offered = [method, origin, path, upgrade, headers['X-Sample'], headers['sec-websocket-protocol'],
        headers['sec-fetch-mode'], headers['cache-control'], headers['sec-websocket-version']];
      const controller = {
        rawHeaders: [], abort() { socket.destroy(); }, pause() {}, resume() {},
      };
      handler.onRequestStart(controller);
      const digest = createHash('sha1').update(headers['sec-websocket-key'] +
        '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      if (route === '/denied') {
        handler.onResponseStart(controller, 403, {}, 'Forbidden');
        handler.onResponseEnd(controller, {});
      } else {
        controller.rawHeaders = ['Upgrade', 'websocket', 'Connection', 'Upgrade',
          'Sec-WebSocket-Accept', digest, 'Sec-WebSocket-Protocol', 'chat'].map(v => Buffer.from(v));
        handler.onRequestUpgrade(controller, 101, {}, socket);
      }
      return true;
    },
  };
  await new Promise(resolve => {
    const ws = current = new WebSocket('ws://127.0.0.1' + route, {
      dispatcher, protocols: ['chat', 'events'], headers: { 'X-Sample': 'client' },
    });
    console.log('dispatch', JSON.stringify(offered), ws.readyState);
    ws[Symbol.for('nodejs.unref')]();
    ws.onopen = () => {
      ws[Symbol.for('nodejs.ref')]();
      console.log('open', ws.url, ws.protocol, ws.readyState);
      ws.send('文');
      setImmediate(() => {
        const input = Buffer.concat([serverFrame(0x01, '分'), serverFrame(0x89, 'a'),
          serverFrame(0x8a, 'b'), serverFrame(0x80, '割')]);
        socket.push(input.subarray(0, 3));
        socket.push(input.subarray(3));
      });
    };
    ws.onmessage = event => {
      console.log('message', event.data, event.origin);
      setImmediate(() => ws.close(1000, 'ok'));
    };
    ws.onerror = event => console.log('error', event.message, event.error.name, ws.readyState);
    ws.onclose = event => {
      console.log('close', event.code, event.reason, event.wasClean, ws.readyState);
      resolve();
    };
  });
  console.log(JSON.stringify([lifecycle, writes]));
}
await run('/socket?');
await run('/denied');
console.log(JSON.stringify(observations));
