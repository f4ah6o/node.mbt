'use strict';

const http = require('node:http');
const { Duplex } = require('node:stream');

async function queue(keepAlive, asynchronous) {
  const agent = new http.Agent({ keepAlive, maxSockets: 1, maxTotalSockets: 2 });
  let count = 0;
  agent.createConnection = (_, ready) => {
    const serial = ++count;
    let headers = '';
    const socket = new Duplex({
      read() {},
      write(data, encoding, cb) {
        headers += data.toString('latin1');
        if (headers.includes('\r\n\r\n')) {
          const path = headers.split(' ')[1];
          headers = '';
          setImmediate(() => socket.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: ' +
            path.length + '\r\nConnection: keep-alive\r\n\r\n' + path)));
        }
        cb();
      },
    });
    socket.setKeepAlive = socket.setNoDelay = socket.setTimeout = socket.ref = socket.unref = () => socket;
    socket.serial = serial;
    if (asynchronous) setImmediate(() => ready(null, socket));
    else return socket;
  };

  function request(path) {
    return new Promise((resolve, reject) => {
      const req = http.get({ agent, path, host: 'local.test' }, res => {
        const chunks = [];
        res.on('data', data => chunks.push(data));
        res.on('end', () => resolve([Buffer.concat(chunks).toString(), req.reusedSocket, req.socket.serial]));
      });
      req.on('error', reject);
    });
  }

  const rows = await Promise.all([request('/one'), request('/two'), request('/three')]);
  await new Promise(resolve => setImmediate(resolve));
  rows.push(await request('/four'));
  await new Promise(resolve => setImmediate(resolve));
  agent.destroy();
  console.log(JSON.stringify([keepAlive, asynchronous, rows, count]));
}

async function abortCompleted() {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const controller = new AbortController();
  const events = [];
  let connections = 0;
  agent.createConnection = options => {
    ++connections;
    const socket = new Duplex({
      signal: options.signal,
      read() {},
      write(data, encoding, cb) {
        cb();
        setImmediate(() => socket.push(Buffer.from(
          'HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: keep-alive\r\n\r\nx')));
      },
    });
    socket.setKeepAlive = socket.setTimeout = socket.ref = socket.unref = () => socket;
    return socket;
  };
  function get(signal) {
    return new Promise((resolve, reject) => {
      const req = http.get({ agent, host: 'local.test', signal }, resolve);
      req.on('error', reject);
      req.on('error', err => events.push(['request-error', err.code]));
    });
  }
  const response = await get(controller.signal);
  response.on('error', err => events.push(['response-error', err.code]));
  for await (const chunk of response) {
    events.push([response.complete, response.req.writableFinished, chunk.toString()]);
    controller.abort();
    break;
  }
  const second = await get();
  for await (const chunk of second) events.push([second.complete, chunk.toString()]);
  await new Promise(resolve => setImmediate(resolve));
  agent.destroy();
  console.log(JSON.stringify({ connections, events }));
}

async function reuseLimit() {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  let connections = 0;
  agent.createConnection = options => {
    connections++;
    const socket = new Duplex({
      highWaterMark: options.highWaterMark,
      read() {},
      write(data, encoding, done) { setImmediate(done); },
    });
    socket.ref = socket.unref = socket.setKeepAlive = socket.setTimeout = () => socket;
    return socket;
  };
  const records = [];
  for (const highWaterMark of [256, 32768, 128, undefined, 512]) {
    const req = http.request({
      host: 'localhost', agent, method: 'POST', highWaterMark, headers: { 'content-length': 1024 },
    });
    const mark = name => records.push([name, req.reusedSocket,
      req.writableHighWaterMark, req.socket?.writableHighWaterMark, req.writableNeedDrain]);
    mark('created');
    req.on('socket', () => {
      mark('socket');
      const ok = req.write(Buffer.alloc(1024));
      mark(ok);
      if (ok) req.end();
      else req.once('drain', () => { mark('drain'); req.end(); });
    });
    req.on('finish', () => req.socket.push(Buffer.from(
      'HTTP/1.1 204 No Content\r\nConnection: keep-alive\r\n\r\n')));
    req.on('response', res => res.resume());
    await new Promise((resolve, reject) => { req.on('close', resolve); req.on('error', reject); });
    await new Promise(setImmediate);
  }
  agent.destroy();
  console.log(JSON.stringify({ connections, records }));
}

module.exports = async function run() {
  await abortCompleted();
  await reuseLimit();
  for (const keepAlive of [false, true]) {
    for (const asynchronous of [false, true]) await queue(keepAlive, asynchronous);
  }
  const agent = new http.Agent({ timeout: 5000, keepAlive: true });
  const records = [];
  for (const hint of ['timeout=1', 'timeout=2, max=20', 'timeout=200', 'max=2, timeout=3']) {
    let timeout;
    const socket = {
      setKeepAlive() {}, unref() {}, setTimeout(value) { timeout = value; },
      _httpMessage: { res: { headers: { 'keep-alive': hint } } },
    };
    records.push([agent.keepSocketAlive(socket), timeout]);
  }
  console.log(JSON.stringify(records));
};
