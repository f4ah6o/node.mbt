'use strict';

// Exercise callback validation, a real push stream, and a request after close.
const h2 = require('node:http2');
(async () => {
  const rows = [],
    main = [],
    pushed = [];
  let pushDone;
  const done = new Promise((resolve) => (pushDone = resolve));
  const server = h2.createServer((req, res) => {
    for (const name of [':status', ':path', ':scheme', ':authority', ':method', '', ' white space ']) {
      for (const fn of ['setHeader', 'appendHeader', 'setTrailer']) {
        try {
          res[fn](name, 'value');
          rows.push([fn, name, 'ok']);
        } catch (e) {
          rows.push([fn, name, e.name, e.code, e.message]);
        }
      }
    }
    for (const value of [undefined, 1, null]) {
      try {
        res.createPushResponse({ ':path': '/test' }, value);
        rows.push(['callback', typeof value, 'ok']);
      } catch (e) {
        rows.push(['callback', typeof value, e.name, e.code, e.message]);
      }
    }
    res.createPushResponse({ ':path': '/payload' }, (err, push) => {
      rows.push(['pushed', err?.code, push instanceof h2.Http2ServerResponse, push?.stream.id % 2]);
      if (!err) push.end('extra');
      res.end('main');
    });
    res.on('close', () => {
      let sync = true;
      res.createPushResponse({ ':path': '/closed' }, (e) => rows.push(['closed', sync, e?.name, e?.code]));
      sync = false;
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  client.on('stream', (stream, headers) => {
    pushed.push(headers[':path'], headers[':method'], headers[':scheme']);
    stream.on('push', (fields) => pushed.push(fields[':status']));
    stream.on('data', (chunk) => pushed.push(String(chunk)));
    stream.on('end', pushDone);
  });
  await new Promise((resolve) => {
    const req = client.request({ ':path': '/main' });
    req.on('response', (fields) => main.push(fields[':status']));
    req.on('data', (chunk) => main.push(String(chunk)));
    req.on('end', resolve);
    req.end();
  });
  await done;
  await new Promise((resolve) => client.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([rows, main, pushed]));
})()
  .then(() => console.log('closed'))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
