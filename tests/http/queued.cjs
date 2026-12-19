'use strict';

const { OutgoingMessage, ServerResponse, request } = require('node:http');
const { Duplex, Writable } = require('node:stream');

function rebind() {
  const res = new ServerResponse({ method: 'GET', httpVersionMajor: 1, httpVersionMinor: 1, headers: {} });
  const transport = () => new Writable({ write(data, encoding, done) { done(); } });
  const a = transport(), b = transport();
  for (const prop of ['socket', 'connection', 'outputData', 'outputSize', 'writableLength']) {
    console.log(JSON.stringify([prop, Object.hasOwn(res, prop), Object.keys(res).includes(prop),
      typeof Object.getOwnPropertyDescriptor(OutgoingMessage.prototype, prop)?.get]));
  }
  function observe(stage) {
    console.log(JSON.stringify([stage, res.socket === a, res.connection === b,
      res.writableCorked, a.writableCorked, b.writableCorked]));
  }
  res.cork();
  res.cork();
  observe('corked');
  res.socket = a;
  observe('assigned');
  res.connection = b;
  observe('replaced');
  res.uncork();
  observe('uncorked');
  res.socket = null;
  observe('detached');
  res.uncork();
  observe('released');
  a.destroy();
  b.destroy();
}

// A request may be partially written before connect. A synchronous socket
// listener must not send its suffix ahead of the already queued prefix.
async function exercise(fixed, first) {
  const wire = [], events = [];
  const socket = new Duplex({
    read() {},
    write(chunk, encoding, done) { wire.push(Buffer.from(chunk)); done(); },
  });
  socket.setTimeout = socket.setNoDelay = socket.setKeepAlive = () => socket;
  const headers = fixed ? { 'content-length': Buffer.byteLength(first) + 6 } : {};
  const req = request({ host: 'localhost', method: 'POST', createConnection: () => socket, headers });
  const queue = req.outputData;
  function mark(stage) {
    events.push([stage, req.outputSize, req.writableLength, req.writableCorked, queue.length,
      req.outputData === queue]);
  }
  req.on('socket', () => {
    mark('socket');
    req.write('two', () => mark('second'));
    req.end('end', () => mark('third'));
    mark('sent');
  });
  req.on('prefinish', () => mark('prefinish'));
  req.on('finish', () => {
    mark('finish');
    socket.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
  });
  req.on('response', res => {
    res.once('end', () => socket.destroy());
    res.resume();
  });
  const closed = new Promise((resolve, reject) => {
    req.once('error', reject);
    req.once('close', resolve);
  });
  req.write(first, () => mark('first'));
  mark('early');
  await closed;
  console.log(JSON.stringify([fixed, events, Buffer.concat(wire).toString('hex')]));
}

async function cancelled(mode) {
  const events = [];
  let provide;
  const socket = new Duplex({
    read() {},
    write(chunk, encoding, done) { events.push(['sent', chunk.length]); done(); },
  });
  socket.setTimeout = socket.setNoDelay = socket.setKeepAlive = () => socket;
  const req = request({
    method: 'POST',
    createConnection(options, ready) {
      if (mode === 'pending') provide = ready;
      else return socket;
    },
  });
  function mark(stage) {
    return err => events.push([stage, err?.code, req.outputSize, req.destroyed, req.writableFinished]);
  }
  for (const name of ['prefinish', 'finish', 'error', 'close']) req.on(name, mark(name));
  req.on('socket', () => {
    mark('socket')();
    if (mode === 'socket') req.destroy();
  });
  const closed = new Promise(resolve => req.once('close', resolve));
  req.write('first', mark('write'));
  req.end('last', mark('end'));
  mark('queued')();
  if (mode === 'abort') req.abort();
  else if (mode === 'reason') req.destroy(Object.assign(new Error('stop'), { code: 'STOP' }));
  else if (mode !== 'socket') req.destroy();
  if (provide) {
    await new Promise(setImmediate);
    mark('waiting')();
    provide(null, socket);
  }
  await closed;
  await new Promise(setImmediate);
  mark('settled')();
  console.log(JSON.stringify([mode, events]));
}

module.exports = async function queued() {
  rebind();
  for (const fixed of [true, false]) {
    for (const first of ['one', '東京', Buffer.from([0, 127, 255])]) await exercise(fixed, first);
  }
  for (const mode of ['destroy', 'socket', 'reason', 'abort', 'pending']) await cancelled(mode);
};
