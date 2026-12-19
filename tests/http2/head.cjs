'use strict';

const http2 = require('node:http2');
const [a, b] = require('./duplex.cjs')();
const watchdog = setTimeout(() => { throw new Error('late HEAD response stalled'); }, 4000);
const events = [];
function check(action) {
  try { return action(); } catch (err) { return [err.name, err.code]; }
}
const server = http2.createServer((req, res) => {
  const { stream, socket } = req;
  const state = name => events.push([name, stream.headRequest, stream.writable, stream.writableFinished,
    stream.writableEnded, stream.headersSent, res.writableFinished, res.writableEnded, res.headersSent]);
  state('request');
  events.push(['socket', req.connection === socket, res.socket === socket, res.connection === socket,
    stream.session.socket === socket, socket.setTimeout(0) === stream.session,
    ['write', 'read', 'pause', 'resume', 'on', 'end', 'destroy'].map(name => check(() => typeof socket[name]))]);
  stream.on('finish', () => events.push(['stream finish']));
  res.on('finish', () => events.push(['response finish']));
  res.on('close', () => events.push(['response close', !!res.socket, !!req.socket]));
  req.once('end', () => {
    // No request body remains, but asynchronous code can still choose the
    // status and send headers. The body passed to end must not be written.
    setImmediate(() => {
      state('before');
      res.setHeader('x-method', req.method);
      res.end('unused', () => events.push(['callback']));
      state('after');
    });
  });
  req.resume();
});
server.emit('connection', a);
const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
let result, bytes = 0;
client.once('connect', () => {
  const req = client.request({ ':method': 'HEAD' });
  req.on('response', fields => { result = [fields[':status'], fields['x-method']]; });
  req.on('data', chunk => { bytes += chunk.length; });
  req.once('end', () => client.close());
});
client.once('close', () => {
  clearTimeout(watchdog);
  console.log(JSON.stringify([events, result, bytes]));
  console.log('closed');
});
