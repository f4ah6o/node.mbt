'use strict';
const http2 = require('node:http2');
const [a, b] = require('./duplex.cjs')();
const watchdog = setTimeout(() => { throw new Error('HTTP/2 state test stalled'); }, 3000);
function result(action) {
  try { return action(); } catch (err) { return [err.name, err.code]; }
}
const server = http2.createServer((req, res) => {
  const state = req.stream.state;
  const limits = [99, 100, 600].map(status => result(() => { res.statusCode = status; }));
  console.log(JSON.stringify([req.stream.id, req.authority, state.state, state.weight, state.localClose,
    state.remoteClose, state.localWindowSize, limits]));
  const headers = req.url === '/first' ? [['x-set', 'a'], ['x-set', 'b']] : ['x-set', 'one', 'x-set', 'two'];
  res.writeHead(202, headers);
  res.end('message');
});
server.emit('connection', a);
const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
function request(path) {
  return new Promise((resolve, reject) => {
    const req = client.request({ ':path': path });
    req.on('response', h => console.log(JSON.stringify([h[':status'], h['x-set']])));
    req.on('error', reject);
    req.once('end', resolve);
    req.resume();
    req.end();
  });
}
client.once('connect', async () => {
  client.setNextStreamID(5);
  client.setLocalWindowSize(98304);
  const state = client.state;
  console.log(JSON.stringify([state.localWindowSize, state.nextStreamID,
    result(() => client.setNextStreamID(0)), result(() => client.setNextStreamID('1'))]));
  await request('/first');
  await request('/next');
  console.log(JSON.stringify([client.state.nextStreamID, client.state.deflateDynamicTableSize > 0,
    client.state.inflateDynamicTableSize > 0]));
  client.close();
});
client.once('close', () => { clearTimeout(watchdog); console.log('closed'); });
