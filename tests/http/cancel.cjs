'use strict';

const { Duplex } = require('node:stream');
const http = require('node:http');

async function run(stage, method) {
  const events = [];
  const agent = new http.Agent({ keepAlive: true });
  agent.createConnection = () => {
    const socket = new Duplex({
      read() {},
      write(value, encoding, callback) {
        callback();
        if (stage === 'body') setImmediate(() => socket.push(Buffer.from(
          'HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: keep-alive\r\n\r\nab')));
      },
    });
    socket.setKeepAlive = socket.setTimeout = socket.ref = socket.unref = socket.setNoDelay = () => socket;
    return socket;
  };
  const controller = new AbortController();
  const req = http.request({ agent, host: 'localhost', signal: controller.signal });
  function stop() {
    switch (method) {
      case 'abort': return req.abort();
      case 'destroy': return req.destroy();
      case 'signal': return controller.abort();
      case 'reason': return req.destroy(Object.assign(new Error('cancelled'), { code: 'STOPPED' }));
    }
  }
  req.on('socket', () => { events.push('socket'); if (stage === 'socket') stop(); });
  req.on('abort', () => events.push('abort'));
  req.on('error', err => events.push(err.code));
  req.on('finish', () => { events.push('finish'); if (stage === 'finish') stop(); });
  req.on('response', res => {
    events.push('response');
    res.on('aborted', () => events.push('response aborted'));
    res.on('error', err => events.push('response ' + err.code));
    res.on('close', () => events.push('response close'));
    res.once('data', stop);
  });
  const closed = new Promise(resolve => req.once('close', () => { events.push('close'); resolve(); }));
  if (stage === 'before') stop();
  else req.end();
  await closed;
  await new Promise(setImmediate);
  agent.destroy();
  console.log(JSON.stringify([stage, method, events, req.aborted]));
}

module.exports = async function cancel() {
  for (const stage of ['before', 'socket', 'finish', 'body']) {
    for (const method of ['abort', 'destroy', 'signal', 'reason']) await run(stage, method);
  }
};
