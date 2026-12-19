'use strict';

const http = require('node:http');
const { Duplex } = require('node:stream');
const { kConnectionsCheckingInterval } = require('node:_http_server');
const once = (stream, event) => new Promise(resolve => stream.once(event, resolve));
function socketPairEnd() {
  const socket = new Duplex({ read() {}, write(bytes, encoding, done) { done(); } });
  socket.setTimeout = value => { socket.timeout = value; return socket; };
  socket.setNoDelay = socket.setKeepAlive = socket.ref = socket.unref = () => socket;
  return socket;
}
async function client(agentTimeout, timeout) {
  const agent = new http.Agent({ timeout: agentTimeout });
  agent.createConnection = socketPairEnd;
  const req = http.get({ agent, timeout });
  let fired = 0;
  req.on('timeout', () => ++fired);
  req.on('error', err => { if (err.code !== 'ECONNRESET') throw err; });
  const socket = await once(req, 'socket');
  const values = [agentTimeout, timeout];
  const record = () => values.push([socket.timeout, fired, socket.listeners('timeout').length,
    socket.listeners('timeout').indexOf(req.timeoutCb)]);
  record();
  socket.emit('timeout');
  socket.emit('timeout');
  record();
  req.setTimeout(99);
  socket.emit('timeout');
  record();
  req.clearTimeout();
  record();
  const done = once(req, 'close');
  req.destroy();
  await done;
  agent.destroy();
  console.log(JSON.stringify(values));
}

async function server(name, text) {
  const srv = http.createServer({
    headersTimeout: 40, requestTimeout: 80, connectionsCheckingInterval: 5,
  }, req => req.resume());
  const socket = socketPairEnd();
  // Drive the connection events manually. Compare timeout decisions without
  // treating minor variations in wall clock time as protocol differences.
  const outcome = new Promise(resolve => {
    const timer = setTimeout(() => resolve('no timeout'), 180);
    srv.once('clientError', error => {
      clearTimeout(timer);
      resolve(error.code);
    });
  });
  srv.emit('listening');
  const old = srv[kConnectionsCheckingInterval];
  srv.emit('listening');
  const tracking = srv[kConnectionsCheckingInterval];
  const values = [name, old._destroyed, tracking.hasRef()];
  srv.emit('connection', socket);
  if (text) socket.push(Buffer.from(text));
  values.push(await outcome);
  const closed = once(socket, 'close');
  socket.destroy();
  await closed;
  await new Promise(done => srv.close(done));
  values.push(tracking._destroyed);
  console.log(JSON.stringify(values));
}

module.exports = async function () {
  for (const args of [[undefined, undefined], [50, undefined], [50, 100], [50, 0]]) await client(...args);
  const complete = 'GET / HTTP/1.1\r\nHost: local\r\n\r\n';
  await server('waiting', '');
  await server('headers', 'GET / HTTP/1.1\r\n');
  await server('body', 'POST / HTTP/1.1\r\nHost: local\r\nContent-Length: 5\r\n\r\nab');
  await server('pipelined', complete + 'GET /next HTTP/1.1\r\n');
  await server('complete', complete);
};
