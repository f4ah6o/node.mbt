'use strict';

const http2 = require('node:http2');
const { Duplex } = require('node:stream');
const dc = require('node:diagnostics_channel');
const pair = require('./duplex.cjs');
const watchdog = setTimeout(() => { throw new Error('HTTP/2 diagnostics stalled'); }, 3000);
const records = { client: [], server: [] };
for (const role of Object.keys(records)) {
  for (const name of ['created', 'start', 'finish', 'close', 'error', 'bodyChunkSent', 'bodySent']) {
    dc.subscribe('http2.' + role + '.stream.' + name, data => {
      const { stream, headers, flags, error } = data;
      const row = [name, stream.id, stream instanceof Duplex, stream.constructor.name];
      if (headers) row.push(Object.getPrototypeOf(headers) === null, headers[':method'] || headers[':status']);
      if (flags !== undefined) row.push(flags);
      if (name === 'close' || error) row.push(stream.closed, stream.destroyed, stream.rstCode);
      if (error) row.push(error.name, error.code);
      if (name === 'bodyChunkSent') {
        const chunks = data.writev ? data.data : [{ chunk: data.data, encoding: data.encoding }];
        row.push(data.writev, data.encoding,
          chunks.map(({ chunk, encoding }) => [typeof chunk, encoding, chunk.length]));
      }
      records[role].push(row);
    });
  }
}
function closed(item) { return new Promise(resolve => item.once('close', resolve)); }
async function exchange() {
  const [a, b] = pair();
  const server = http2.performServerHandshake(a);
  const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
  const done = Promise.all([closed(client), closed(server)]);
  server.on('stream', (stream, headers) => {
    const chunks = [];
    stream.on('data', bytes => chunks.push(bytes));
    stream.on('end', () => {
      const trailers = headers[':method'] === 'POST';
      stream.respond({ ':status': 201 }, { waitForTrailers: trailers });
      if (trailers) {
        stream.on('wantTrailers', () => stream.sendTrailers({ 'x-done': 'yes' }));
        stream.end(Buffer.concat(chunks));
      } else stream.end();
    });
  });
  await new Promise(resolve => client.once('connect', resolve));
  for (const method of ['POST', 'HEAD']) {
    const request = client.request([':method', method]);
    const finished = closed(request);
    if (method === 'POST') {
      request.cork();
      request.write('héllo', 'latin1');
      request.write(Buffer.from('abcdefgh'));
      request.write(Uint8Array.from([1, 2, 3]));
      request.uncork();
      request.end('final');
    } else request.end();
    const chunks = [];
    for await (const bytes of request) chunks.push(bytes);
    console.log(JSON.stringify([method, Buffer.concat(chunks).toString('hex')]));
    await finished;
  }
  client.close();
  server.close();
  await done;
}
async function cancelled() {
  const socket = new Duplex({ read() {}, write(chunk, enc, done) { done(); } });
  const client = http2.connect('http://127.0.0.1', { createConnection: () => socket });
  await new Promise(resolve => client.once('connect', resolve));
  const control = new AbortController();
  const stream = client.request({}, { signal: control.signal });
  stream.once('error', error => console.log(error.name, error.code));
  const done = closed(stream);
  control.abort();
  await done;
  const ending = closed(client);
  client.destroy();
  await ending;
}
exchange().then(cancelled).then(() => {
  console.log(JSON.stringify(records));
  clearTimeout(watchdog);
  console.log('closed');
});
