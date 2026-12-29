'use strict';

const http = require('node:http');
const { Duplex } = require('node:stream');
const { exchange } = require('./duplex.cjs');
const run = process.argv[2];

function record(...row) {
  console.log(JSON.stringify(row));
}
function result(fn) {
  try { return fn(); } catch (err) { return [err.name, err.code]; }
}
const fixed = 'Host: local\r\nConnection: close\r\n';
function send(server, chunks) {
  return exchange(server, chunks).then(data => {
    // Record original wire bytes. The fixture uses sendDate=false.
    record('response', data.toString('latin1'));
  });
}
function serverFor(listener, options) {
  return http.createServer(options || {}, (req, res) => {
    res.sendDate = false;
    listener(req, res);
  });
}
function created() {
  const req = new http.IncomingMessage(null);
  req.method = 'GET';
  req.httpVersionMinor = 1;
  return new http.ServerResponse(req);
}

const cases = {
  'agent-options': require('./agent-options.cjs'),
  'agent-origins': require('./agent-origins.cjs'),
  'body-fragments': require('./body-fragments.cjs'),
  'aborted-response': require('./aborted-response.cjs'),
  'parser-sockets': require('./parser-sockets.cjs'),
  agent: require("./agent.cjs"),
  pool: require('./pool.cjs'),
  cancel: require('./cancel.cjs'),
  finish: require('./finish.cjs'),
  chunks: require('./chunks.cjs'),
  queued: require('./queued.cjs'),
  framing: require('./framing.cjs'),
  limits: require('./limits.cjs'),
  context: require('./context.cjs'),
  performance: require('./performance.cjs'),
  diagnostics: require('./diagnostics.cjs'),
  options: require('./options.cjs'),
  'client-headers': require('./client-headers.cjs'),
  'header-values': require('./header-values.cjs'),
  'client-encoding': require('./client-encoding.cjs'),
  'response-writes': require('./response-writes.cjs'),
  'response-errors': require('./response-errors.cjs'),
  signals: require('./signals.cjs'),
  internals: require('./internals.cjs'),
  timeouts: require('./timeouts.cjs'),
  parser: require('./parser.cjs'),
  async information() {
    const events = [];
    const server = serverFor((req, res) => {
      for (const code of [99, 101, 200, 102.5, '103', null]) {
        record('status', code, result(() => res.writeInformation(code)));
      }
      for (const link of [null, undefined, false, '', 'plain', [], ['</a>', 'bad'], '</a>, </b>']) {
        record('hint', link, result(() => res.writeEarlyHints({ link })));
      }
      record('continue', res.writeContinue(() => events.push('continue')));
      record('processing', res.writeProcessing(() => events.push('processing')));
      record('hint', res.writeEarlyHints({
        'X-Stage': 'hints', link: ['</theme.css>; rel=preload; as=style', '</next>; rel=prefetch'],
        'X-List': ['a', 'b'],
      }, () => events.push('hints')));
      record('other', res.writeInformation(104, ['X-Stage', 'finishing'], () => events.push('other')));
      record('state', res.headersSent, res.statusCode);
      res.writeHead(200, { 'Content-Length': 2 });
      record('late', result(() => res.writeContinue()), result(() => res.writeProcessing()),
        result(() => res.writeEarlyHints({ link: '</file>' })), result(() => res.writeInformation(102)));
      res.end('ok');
    });
    await send(server, ['GET / HTTP/1.1\r\n' + fixed + '\r\n']);
    record('callbacks', events);
  },
  async drain() {
    for (const [asyncWrite, highWaterMark] of [[false, 65536], [true, 65536], [true, 131072]]) {
      const sent = [];
      const socket = new Duplex({
        highWaterMark,
        read() {},
        write(data, enc, cb) {
          sent.push(Buffer.from(data));
          if (asyncWrite) setImmediate(cb); else cb();
        },
      });
      socket.setTimeout = socket.setKeepAlive = socket.setNoDelay = () => socket;
      await new Promise((resolve, reject) => {
        const req = http.request({ createConnection: () => socket, method: 'POST' });
        req.on('socket', () => record('socket', req.writableNeedDrain));
        req.on('drain', () => {
          record('drain', req.writableNeedDrain);
          req.end('tail');
        });
        req.on('error', reject);
        req.on('finish', () => {
          record('bytes', Buffer.concat(sent).length);
          socket.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
        });
        req.on('response', res => {
          res.once('end', () => socket.destroy());
          res.resume();
        });
        req.on('close', resolve);
        record('write', req.write(Buffer.alloc(32768, 1)), req.write(Buffer.alloc(32768, 2)));
      });
    }
  },
  metadata() {
    const pending = http.request({ createConnection() {}, path: '/initial' });
    for (const value of ['/changed', '/space here', 42, '/resumed']) {
      record('path', result(() => { pending.path = value; }), pending.path);
    }
    pending.destroy();
    const agent = new http.Agent();
    for (const options of [{}, { port: 8000, family: 4 }, { family: 'other' }, { socketPath: '/example' }]) {
      record('agent', agent.getName(options));
    }
    const out = new http.OutgoingMessage();
    const fields = ['first', 'second'];
    out.setHeader('X-Items', fields);
    out.appendHeader('x-items', ['third', 'last']);
    record('append', out.getHeader('X-Items') === fields, fields);
    for (const key of ['X-A', '20', '3', 'constructor', '__proto__']) out.setHeader(key, key);
    record('keys', out.getHeaderNames(), out.getRawHeaderNames(), out.getHeaders());
    record('errors', result(() => out.write(1)), result(() => out.write('')),
      result(() => out.addTrailers({ 'bad key': 'v' })));
    for (const options of [undefined, { httpValidation: 'strict' }, { httpValidation: 'relaxed' },
      { httpValidation: 'unknown' }, null]) {
      record('predicate', ...[undefined, 'a\x01b', 'hello', Symbol('v'), 'bad\nvalue'].map(
        value => result(() => http.isValidHeaderValue(value, options))));
    }
  },
  async outgoing() {
    const msg = new http.OutgoingMessage();
    const closed = new Promise(resolve => msg.once('close', () => resolve(msg.closed)));
    msg.destroy();
    const failed = new Promise(resolve => msg.write('data', err => resolve(err.code)));
    record('destroyed', msg.destroyed, await closed, await failed);
    class Framed extends http.OutgoingMessage {
      _implicitHeader() { this._header = 'frame:'; }
    }
    const out = new Framed();
    record('buffered', out.write('A'), out.outputSize, out.writableLength);
    const data = Buffer.alloc(out.writableHighWaterMark);
    record('large', out.write(data), out.writableNeedDrain, out.outputSize > data.length);
    const res = created();
    res.strictContentLength = true;
    res.setHeader('Content-Length', '3');
    record('mismatch', result(() => res.end('only four')));
  },
  websocket() {
    const key = Buffer.from([1, 2, 3, 4]);
    const src = Buffer.from([10, 20, 30, 40, 50, 60]);
    const out = Buffer.alloc(10, 255);
    const view = new DataView(out.buffer, out.byteOffset + 1, 8);
    http.websocketMask(src, key, view, 1, 6);
    record('wire', out.toString('hex'), src.toString('hex'));
    http.websocketUnmask(out.subarray(2, 8), key);
    record('clear', out.toString('hex'));
    http.websocketMask(out, out.subarray(0, 4), out, 1, out.length - 1);
    record('overlap', out.toString('hex'));
    record('errors', result(() => http.websocketMask(src, key, out, 8, 6)),
      result(() => http.websocketUnmask(src, Buffer.alloc(3))),
      result(() => http.websocketUnmask('text', key)), out.toString('hex'));
  },
  async url() {
    for (const input of ['http://example.test:8031/path?q=space%20here#skip',
      new URL('http://[::1]:8492/dir?a=x')]) {
      const sent = [];
      await new Promise((resolve, reject) => {
        const req = http.get(input, {
          createConnection() {
            const s = new Duplex({
              read() {}, write(data, enc, cb) { sent.push(Buffer.from(data)); cb(); },
            });
            s.setTimeout = s.setNoDelay = s.setKeepAlive = () => s;
            return s;
          },
        }, res => {
          res.on('end', () => {
            record('url', req.host, req.path, req.getHeader('host'), Buffer.concat(sent).toString());
            req.socket.destroy();
            resolve();
          });
          res.resume();
        });
        req.on('error', reject);
        req.on('finish', () => req.socket.push(Buffer.from('HTTP/1.1 204 No Content\r\n\r\n')));
      });
    }
  },
  headers() {
    for (const arg of ['x-test', 'a b', '', 'v\r\n', '月', '\t', null, undefined, 42]) {
      record('check', http.isValidHeaderName(arg), http.isValidHeaderValue(arg),
        result(() => http.validateHeaderName(arg)), result(() => http.validateHeaderValue('X-Test', arg)));
    }
    const res = created();
    res.setHeader('X-A', 9).appendHeader('x-a', ['b', 'c']);
    res.setHeader('Set-Cookie', ['a=1', 'b=2']);
    res.setHeaders(new Map([['X-B', 'ok']]));
    record('headers', res.getHeaderNames(), res.getRawHeaderNames(), res.getHeaders(),
      res.hasHeader('X-b'), res.getHeader('X-A'), res.headersSent);
    res.removeHeader('X-b');
    res.writeHead(201, { 'X-A': 'replaced' });
    record('sent', res.statusCode, res.statusMessage, res.getHeaders(), res.headersSent,
      result(() => res.setHeader('x', 'y')), result(() => res.removeHeader('X-A')),
      result(() => res.writeHead(200)), result(() => created().writeHead(42)));
  },
  binary() {
    const s = serverFor((req, res) => {
      record('request', req.method, req.url, req.httpVersion, req.complete,
        req.rawHeaders, req.headers, req.headersDistinct,
        req instanceof http.IncomingMessage, res instanceof http.OutgoingMessage,
        req.socket === res.connection, res.req === req);
      const parts = [];
      req.on('data', part => parts.push(part));
      req.on('end', () => {
        const data = Buffer.concat(parts);
        record('body', req.complete, data.toString('hex'));
        res.statusCode = 201;
        res.setHeader('X-Size', data.length);
        res.appendHeader('Set-Cookie', 'a=1').appendHeader('Set-Cookie', 'b=2');
        res.end(data);
      });
    });
    const body = Buffer.from([0, 255, 193, 128, 13, 10]);
    const head = Buffer.from('POST /items?q=2 HTTP/1.1\r\n' + fixed +
      'X-Mix: a\r\nx-Mix: b\r\nCookie: one=1\r\nCookie: two=2\r\nContent-Length: ' + body.length + '\r\n\r\n');
    return send(s, Array.from(Buffer.concat([head, body]), x => Buffer.from([x])));
  },
  chunked() {
    const s = serverFor((req, res) => {
      const parts = [];
      req.on('data', chunk => parts.push(chunk));
      req.on('end', () => {
        record('trailers', req.trailers, req.rawTrailers, Buffer.concat(parts).toString());
        res.setHeader('Trailer', 'X-Len');
        res.addTrailers({ 'X-Len': String(Buffer.concat(parts).length) });
        res.end(Buffer.concat(parts));
      });
    });
    return send(s, [
      'POST /chunks HTTP/1.1\r\n' + fixed + 'Transfer-Encoding: chunked\r\nTrailer: X-End\r\n\r\n',
      '3;foo=bar\r', '\n', 'o', 'ne\r\n', '2\r\n', 'xy', '\r\n0\r\nX-End: yes\r', '\n\r\n',
    ]);
  },
  async expect() {
    const s = serverFor((req, res) => {
      record('request', req.headers.expect);
      req.setEncoding('utf8');
      let out = '';
      req.on('data', chunk => { out += chunk; });
      req.on('end', () => res.end(out.toUpperCase()));
    });
    await send(s, ['POST /continue HTTP/1.1\r\n' + fixed +
      'Expect: 100-continue\r\nContent-Length: 4\r\n\r\n', 'test']);
    s.once('checkContinue', (req, res) => {
      res.sendDate = false;
      res.statusCode = 417;
      res.end();
    });
    await send(s, ['POST /reject HTTP/1.1\r\n' + fixed + 'Expect: 100-continue\r\nContent-Length: 4\r\n\r\n']);
  },
  async bodyless() {
    const s = serverFor((req, res) => {
      res.statusCode = Number(req.url.slice(1));
      res.end('discarded');
    });
    for (const line of ['GET /204', 'GET /304', 'HEAD /200']) {
      await send(s, [line + ' HTTP/1.1\r\n' + fixed + '\r\n']);
    }
  },
  async head() {
    const s = serverFor((req, res) => {
      res.writeHead(202, 'Queued', { 'X-Case': req.url });
      record('sent', res.headersSent, res.getHeaders(), res.statusMessage);
      res.end('payload');
    });
    await send(s, ['GET /post HTTP/1.1\r\n' + fixed + '\r\n']);
    await send(s, ['GET /old HTTP/1.0\r\nConnection: close\r\n\r\n']);
  },
  async pipeline() {
    const s = serverFor((req, res) => {
      record('start', req.url);
      if (req.url === '/first') setImmediate(() => res.end(req.url));
      else res.end(req.url);
    });
    await send(s, [
      'GET /first HTTP/1.1\r\nHost: local\r\n\r\nGET /second HTTP/1.1\r\n' + fixed + '\r\n',
    ]);
  },
  async upgrade() {
    const s = http.createServer();
    for (const kind of ['upgrade', 'connect']) {
      s.once(kind, (req, socket, head) => {
        record(kind, req.method, req.url, req.upgrade, req.complete, head.toString('hex'));
        socket.end(Buffer.concat([Buffer.from('echo:'), head]));
      });
      const msg = kind === 'upgrade' ?
        'GET /switch HTTP/1.1\r\nHost: local\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n' :
        'CONNECT local:1234 HTTP/1.1\r\nHost: local\r\n\r\n';
      await send(s, [msg + 'first']);
    }
    for (const [method, wire] of [
      ['GET', 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\nxyz'],
      ['CONNECT', 'HTTP/1.1 200 OK\r\n\r\nabc'],
      ['CONNECT', 'HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 3\r\n\r\nabc'],
    ]) {
      const socket = new Duplex({
        read() {},
        write(bytes, encoding, done) { done(); },
      });
      socket.setNoDelay = socket.setKeepAlive = socket.setTimeout = () => socket;
      await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', method, createConnection: () => socket });
        for (const name of ['connect', 'upgrade']) {
          req.on(name, (res, connection, head) => {
            record(name, res.statusCode, res.upgrade, res.complete, res.req === req,
              connection === socket, req.upgradeOrConnect, head.toString('hex'));
            connection.destroy();
          });
        }
        req.on('error', reject);
        req.on('close', resolve);
        req.on('finish', () => socket.push(Buffer.from(wire, 'latin1')));
        req.end();
      });
    }
  },
  async custom() {
    class Request extends http.IncomingMessage {
      label() { return this.headers['x-case'].toUpperCase(); }
    }
    class Response extends http.ServerResponse {
      reply(value) { this.end(value); }
    }
    const s = serverFor((req, res) => {
      record('classes', req instanceof Request, res instanceof Response,
        req.headers['content-type'], req.headersDistinct['content-type']);
      res.reply(req.label());
    }, { IncomingMessage: Request, ServerResponse: Response, joinDuplicateHeaders: true });
    await send(s, ['GET / HTTP/1.1\r\n' + fixed + 'X-Case: yes\r\nContent-Type: a\r\nContent-Type: b\r\n\r\n']);
  },
  async client() {
    for (const [method, chunks] of [
      ['GET', ['HTTP/1.1 103 Early Hints\r\nLink: </file>\r\n\r\n',
        'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n3\r\nab',
        'c\r\n2\r\nde\r\n0\r\nx-done: ok\r\n\r\n']],
      ['POST', ['HTTP/1.1 201 Created\r\nContent-Length: 4\r\nConnection: close\r\n\r\n', 'test']],
      ['HEAD', ['HTTP/1.1 200 OK\r\nContent-Length: 99\r\nConnection: close\r\n\r\n']],
    ]) {
      await new Promise((resolve, reject) => {
        const sent = [];
        const req = http.request({ host: 'local', method, path: '/demo?x=2',
          createConnection() {
            const socket = new Duplex({
              read() {},
              write(data, enc, cb) { sent.push(Buffer.from(data)); cb(); },
            });
            socket.setNoDelay = socket.setKeepAlive = socket.setTimeout = () => socket;
            return socket;
          },
        }, res => {
          const body = [];
          res.on('data', data => body.push(data));
          res.on('error', reject);
          res.on('end', () => {
            record('client', res.statusCode, res.statusMessage, res.headers, res.trailers,
              res.complete, res.req === req, Buffer.concat(body).toString('hex'));
            req.socket.destroy();
            resolve();
          });
        });
        req.on('error', reject);
        req.on('information', info => record('info', info.statusCode, info.headers));
        req.on('finish', () => {
          record('sent', Buffer.concat(sent).toString());
          for (const part of chunks) req.socket.push(Buffer.from(part));
        });
        req.end(method === 'POST' ? 'hello' : undefined);
      });
    }
  },
};

const watchdog = setTimeout(() => {
  console.error('Incomplete protocol case', run);
  process.exitCode = 1;
}, 3000);
Promise.resolve().then(() => cases[run]()).then(() => {
  clearTimeout(watchdog);
  record('complete', run);
}, err => {
  clearTimeout(watchdog);
  console.error(err.stack || err);
  process.exitCode = 1;
});
