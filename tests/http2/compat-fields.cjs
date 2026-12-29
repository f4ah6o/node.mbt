'use strict';

// Keep object and array header semantics separate and record what crosses the wire.
const h2 = require('node:http2');

const show = (...row) => console.log(JSON.stringify(row));
const attempt = (callback) => {
  try {
    const result = callback();
    return ['ok', typeof result, typeof result === 'object' ? undefined : result];
  } catch (err) {
    return [err.name, err.code, err.message];
  }
};

async function probe(mode) {
  const server = h2.createServer((req, res) => {
    res.sendDate = false;
    if (mode === 'basics') {
      show(
        'socket',
        req.socket === res.socket,
        req.socket === req.connection,
        res.socket === res.connection,
        req.setTimeout(0) === req,
        res.setTimeout(0) === res,
        res.writable,
        res.destroyed,
        req.complete
      );
      for (const v of [undefined, null, 2.5, false, '', '  ', 'GET', '  PUT ', 'GET']) {
        show(
          'method',
          v,
          attempt(() => (req.method = v)),
          req.method,
          req.headers[':method']
        );
      }
      for (const v of [
        undefined,
        null,
        100,
        199,
        200,
        200.9,
        '202',
        399,
        599,
        600,
        700,
        4294967497,
        NaN,
        'n',
        -2,
      ]) {
        show(
          'status',
          v,
          attempt(() => (res.statusCode = v)),
          res.statusCode
        );
      }
      res.statusCode = 200;
      for (const f of [
        'hasHeader',
        'getHeader',
        'removeHeader',
        'setHeader',
        'appendHeader',
        'setTrailer',
      ]) {
        for (const n of [undefined, null, 500, {}, []])
          show(
            f,
            n,
            attempt(() => res[f](n, 'value'))
          );
      }
      for (const v of ['', 0, 'test', ['x'], '  ']) {
        res.setHeader(' X-Many ', v);
        show(
          'append',
          v,
          attempt(() => res.appendHeader('x-many', ['foo', 'bar'])),
          res.getHeader('X-MANY')
        );
      }
      res.removeHeader('x-many');
      for (const n of ['x-test', 'x-repeat']) {
        for (const v of [null, undefined])
          show(
            'null',
            n,
            attempt(() => res.setHeader(n, v))
          );
      }
    }
    res.setHeader('x-second', 'initial');
    res.setHeader('x-first', 'preserve');
    const pairs = [
      ['X-second', 'new'],
      ['x-second', 'next'],
      ['X-note', 'two'],
    ];
    const headers = mode === 'tuple' ? pairs : mode === 'flat' ? pairs.flat() : Object.fromEntries(pairs);
    show(
      mode,
      'head',
      res.writeHead(201, headers) === res,
      res.getHeaderNames(),
      res.getHeaders(),
      res.statusCode
    );
    for (const f of ['removeHeader', 'setHeader', 'appendHeader']) {
      for (const n of [undefined, 'x-test'])
        show(
          mode,
          'late',
          f,
          n,
          attempt(() => res[f](n, 'new'))
        );
    }
    show(mode, 'end', res.end('data') === res, res.finished, res.writableEnded, res.writable);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  await new Promise((resolve, reject) => {
    const req = client.request({ ':path': '/local' });
    req.once('response', (headers) =>
      show(mode, 'wire', headers[':status'], headers['x-first'], headers['x-second'], headers['x-note'])
    );
    req.on('error', reject);
    req.resume();
    req.once('end', resolve);
    req.end();
  });
  await new Promise((resolve) => client.close(resolve));
  await new Promise((resolve) => server.close(resolve));
}
(async () => {
  for (const mode of ['basics', 'tuple', 'flat']) await probe(mode);
})()
  .then(() => console.log('closed'))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
