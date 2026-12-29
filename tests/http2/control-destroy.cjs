'use strict';
const h2 = require('node:http2');
const { once } = require('node:events');
async function test(code) {
  const server = h2.createServer();
  const local = [],
    remote = [];
  let finish;
  const peerClosed = new Promise((resolve) => {
    finish = resolve;
  });
  function watch(trace, session, stream) {
    for (const ev of ['aborted', 'end', 'error', 'close'])
      stream.on(ev, (e) =>
        trace.push([
          'stream',
          ev,
          e?.code,
          e?.message,
          stream.rstCode,
          session.closed,
          session.destroyed,
        ]),
      );
    session.on('error', (e) =>
      trace.push(['session', 'error', e.code, e.message, session.closed, session.destroyed]),
    );
    session.on('goaway', (err, id, data) => trace.push(['goaway', err, id, data?.length]));
    session.on('close', () => trace.push(['session', 'close', session.closed, session.destroyed]));
  }
  server.on('stream', (stream) => {
    const session = stream.session;
    watch(local, session, stream);
    session.once('close', finish);
    session.destroy(code);
    session.unref();
    session.ref();
    local.push([
      'sync',
      session.destroyed,
      stream.destroyed,
      stream.session === undefined,
      stream.rstCode,
    ]);
    for (const f of ['respond', 'additionalHeaders', 'pushStream']) {
      try {
        stream[f]({}, () => {});
        local.push([f, 'accepted']);
      } catch (e) {
        local.push([f, e.name, e.code, e.message]);
      }
    }
    local.push([
      'write',
      stream.write('after', (err) => local.push(['written', err?.code, err?.message])),
    ]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  const stream = client.request();
  watch(remote, client, stream);
  stream.resume();
  await Promise.all([peerClosed, new Promise((resolve) => client.on('close', resolve))]);
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([code, local, remote]));
}
(async () => {
  for (const code of [0, 7]) await test(code);
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
