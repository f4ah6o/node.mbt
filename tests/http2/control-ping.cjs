'use strict';
const h2 = require('node:http2');
const { once } = require('node:events');
const hooks = require('node:async_hooks');
// Track the async scope even for the ping rejected at the queue limit.
const ids = new Map(),
  trace = [],
  calls = [];
const hook = hooks
  .createHook({
    init(id, name) {
      if (name === 'HTTP2PING') {
        ids.set(id, ids.size);
        trace.push(['init', ids.get(id)]);
      }
    },
    before(id) {
      if (ids.has(id)) trace.push(['before', ids.get(id)]);
    },
    after(id) {
      if (ids.has(id)) trace.push(['after', ids.get(id)]);
    },
    destroy(id) {
      if (ids.has(id)) trace.push(['destroy', ids.get(id)]);
    },
  })
  .enable();
(async () => {
  const server = h2.createServer();
  const seen = [];
  server.on('session', (session) =>
    session.on('ping', (data) => seen.push([Buffer.isBuffer(data), data.length])),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = h2.connect('http://127.0.0.1:' + server.address().port, {
    maxOutstandingPings: 2,
  });
  function send(sequence, data) {
    return new Promise((resolve) => {
      const result = client.ping(data, function (err, duration, response) {
        calls.push([
          sequence,
          'done',
          arguments.length,
          err?.name,
          err?.code,
          err?.message,
          typeof duration,
          response?.length,
          data &&
            response &&
            Buffer.from(data.buffer, data.byteOffset, data.byteLength).equals(response),
          ids.get(hooks.executionAsyncId()),
        ]);
        resolve();
      });
      calls.push([sequence, 'return', result]);
    });
  }
  await Promise.all([send(0, Buffer.alloc(8)), once(client, 'connect')]);
  const view = new DataView(Uint8Array.from([4, 5, 6, 7, 8, 9, 10, 11, 12, 13]).buffer, 1, 8);
  await Promise.all([
    send(1, view),
    send(2, new Uint16Array([1, 2, 3, 4])),
    send(3, Buffer.alloc(8)),
  ]);
  await send(4, undefined);
  client.close();
  await once(client, 'close');
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  hook.disable();
  console.log(JSON.stringify([calls, seen]));
  console.log(JSON.stringify(trace));
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
