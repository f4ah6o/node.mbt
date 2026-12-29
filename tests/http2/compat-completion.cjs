'use strict';

// Trace callback order, receiver identity and writable state independently on each side.

const h2 = require('node:http2');

async function probe(mode) {
  const trace = [];
  const clientTrace = [];
  let onClose;
  const closed = new Promise((resolve) => {
    onClose = resolve;
  });
  const server = h2.createServer((req, res) => {
    const stream = res.stream;
    function mark(label, ...detail) {
      trace.push([
        label,
        ...detail,
        res.finished,
        res.headersSent,
        res.writableEnded,
        res.writableFinished,
        res.writable,
        !!res.socket,
        stream.destroyed,
        stream.closed,
      ]);
    }
    res.sendDate = false;
    const done = (label) =>
      function (err) {
        mark(label, err?.code, this === res, this === stream);
      };
    const note = (label, fn) => {
      try {
        const ret = fn();
        mark(label, ret === res, typeof ret);
      } catch (e) {
        mark(label, e.name, e.code, e.message);
      }
    };
    res.on('error', (e) => mark('res-error', e.code));
    res.on('close', () => {
      mark('close');
      note('late-head', () => res.writeHead(206));
      note('late-end', () => res.end(done('late-cb')));
      setImmediate(onClose);
    });
    res.on('finish', () => {
      mark('finish');
      res.end(done('finish-cb'));
    });
    stream.on('finish', () => mark('stream-finish'));
    stream.on('close', () => mark('stream-close'));
    stream.on('error', (err) => mark('stream-error', err.code));
    mark('start');
    if (mode === 'destroy') {
      note('destroy', () => res.destroy());
      note('head', () => res.writeHead(200));
      note('end', () => res.end(done('first-cb')));
      return;
    }
    if (mode === '204' || mode === '304') res.statusCode = +mode;
    if (mode === 'headers') res.flushHeaders();
    if (mode === 'write') res.write('a', done('write-cb'));
    if (mode === 'head' || mode === '204' || mode === '304' || mode === 'empty')
      note('end', () => res.end(done('first-cb')));
    else note('end', () => res.end('b', done('first-cb')));
    note('again', () => res.end(done('second-cb')));
    process.nextTick(() => mark('tick'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  await new Promise((resolve) => {
    const req = client.request({ ':path': '/x', ':method': mode === 'head' ? 'HEAD' : 'GET' });
    req.on('response', (headers) => clientTrace.push(['response', headers[':status']]));
    req.once('error', (err) => clientTrace.push(['error', err.code]));
    let data = '';
    req.on('data', (part) => {
      data += part;
    });
    req.on('end', () => clientTrace.push(['end', data]));
    req.on('close', resolve);
    req.end();
  });
  await closed;
  await new Promise((resolve) => client.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([mode, trace, clientTrace]));
}
(async () => {
  for (const mode of ['data', 'write', 'headers', 'empty', 'head', '204', '304', 'destroy'])
    await probe(mode);
})()
  .then(() => console.log('closed'))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
