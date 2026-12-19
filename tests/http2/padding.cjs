'use strict';

const http2 = require('node:http2');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const pair = require('./duplex.cjs');
const watchdog = setTimeout(() => { throw new Error('padding test stalled'); }, 4500);

// Join writes before inspecting frame lengths. The HTTP/2 client alone sends
// a 24-byte connection preface. Include the frame header in alignment checks.
function frames(chunks, client) {
  const bytes = Buffer.concat(chunks);
  const rows = [];
  for (let offset = client ? 24 : 0; offset < bytes.length;) {
    const length = bytes.readUIntBE(offset, 3);
    const type = bytes[offset + 3];
    const flags = bytes[offset + 4];
    if (type === 0 || type === 1) {
      const padding = flags & http2.constants.NGHTTP2_FLAG_PADDED ? 1 + bytes[offset + 9] : 0;
      assert.ok(padding <= length);
      rows.push([type, flags, length, padding, (length + 9) % 8]);
    }
    offset += length + 9;
    assert.ok(offset <= bytes.length);
  }
  assert.ok(rows.some(row => row[0] === 0) && rows.some(row => row[0] === 1));
  return rows;
}

async function exercise(paddingStrategy, length) {
  const wire = [[], []];
  const [a, b] = pair((side, bytes) => wire[side].push(bytes));
  const server = http2.performServerHandshake(a, { paddingStrategy });
  const client = http2.connect('http://127.0.0.1', { createConnection: () => b, paddingStrategy });
  const closed = Promise.all([once(server, 'close'), once(client, 'close')]);
  const data = Buffer.alloc(length, 0x9c);
  server.on('stream', stream => {
    const input = [];
    stream.on('data', chunk => input.push(chunk));
    stream.once('end', () => {
      assert.ok(Buffer.concat(input).equals(data));
      stream.respond({ 'x-echo': 'ok' }, { sendDate: false });
      stream.end(data);
    });
  });
  await once(client, 'connect');
  const request = client.request({ ':method': 'POST', ':path': '/echo' });
  const done = once(request, 'close');
  const output = [];
  request.on('data', chunk => output.push(chunk));
  request.end(data);
  await done;
  assert.ok(Buffer.concat(output).equals(data));
  client.close();
  server.close();
  await closed;
  console.log(JSON.stringify([paddingStrategy, length, frames(wire[0], false), frames(wire[1], true)]));
}

async function main() {
  const { PADDING_STRATEGY_NONE, PADDING_STRATEGY_ALIGNED, PADDING_STRATEGY_MAX } = http2.constants;
  for (const strategy of [PADDING_STRATEGY_NONE, PADDING_STRATEGY_ALIGNED, PADDING_STRATEGY_MAX]) {
    await exercise(strategy, 7);
    await exercise(strategy, 4097);
  }
  clearTimeout(watchdog);
  console.log('closed');
}
main();
