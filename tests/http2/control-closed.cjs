'use strict';
const h2 = require('node:http2');
const { once } = require('node:events');
(async () => {
  const server = h2.createServer((req, res) => {
    req.resume();
    res.end('ok');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  await once(client, 'connect');
  const order = [];
  function state(label) {
    order.push([label, client.closed, client.destroyed]);
  }
  function late(label) {
    state(label);
    for (const [n, headers] of [
      ['valid', {}],
      ['invalid', { ':bad': 'value' }],
    ]) {
      try {
        const stream = client.request(headers);
        const stages = [];
        order.push([
          label,
          n,
          stream.pending,
          stream.closed,
          stream.destroyed,
          stream.id,
          stream.headersSent,
          stream.writableEnded,
          stages,
        ]);
        for (const ev of ['ready', 'close', 'finish', 'aborted', 'end'])
          stream.on(ev, () => stages.push(ev));
        stream.on('error', (err) => {
          stages.push([err.name, err.code, err.message, stream.rstCode]);
          order.push(label + ':error');
        });
        stream.resume();
        process.nextTick(() => order.push(label + ':tick'));
      } catch (e) {
        order.push([n, e.name, e.code]);
      }
    }
  }
  const closed = new Promise((r) =>
    client.once('close', () => {
      state('event');
      r();
    }),
  );
  client.close(() => state('cb1'));
  client.close(() => state('cb2'));
  late('closing');
  await closed;
  client.close(() => state('cb3'));
  late('destroyed');
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => server.close(r));
  console.log(JSON.stringify(order));
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
