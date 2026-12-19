'use strict';

const http2 = require('node:http2');
const connect = require('node:util').promisify(http2.connect);
const [a, b] = require('./duplex.cjs')();
const watchdog = setTimeout(() => { throw new Error('window test stalled'); }, 5000);
const observed = [];
function once(target, event) { return new Promise(resolve => target.once(event, resolve)); }

// This in-memory endpoint echoes its own request data. It opens no onward
// connections for either form of CONNECT.
const server = http2.createServer({
  connectionWindowSize: 16384,
  settings: { enableConnectProtocol: true, customSettings: { 23: 9, 24: 14 } },
  remoteCustomSettings: [29],
}, () => { throw new Error('expected a CONNECT event'); });
let peer, peerSettings;
server.once('session', session => {
  peer = session;
  peerSettings = once(session, 'remoteSettings');
});
server.on('connect', (req, res) => {
  observed.push(['connect', req.method, req.scheme, req.authority, req.url, req.headers[':protocol']]);
  res.writeHead(200, { 'x-echo': 'local' });
  req.pipe(res);
});
server.emit('connection', a);

async function main() {
  const invalid = [0, -1, 1.5, 2 ** 31, null, 'one'].map(connectionWindowSize => {
    try { http2.createServer({ connectionWindowSize }); return 'accepted'; }
    catch (error) { return [error.name, error.code]; }
  });
  observed.push(['validation', invalid]);
  const client = await connect('http://127.0.0.1', {
    createConnection: () => b, connectionWindowSize: 131072,
    settings: { customSettings: { 29: 3, 30: 4 } }, remoteCustomSettings: [23],
  });
  const closed = Promise.all([once(client, 'close'), once(peer, 'close')]);
  const [serverReceived, clientReceived] = await Promise.all([peerSettings, once(client, 'remoteSettings')]);
  observed.push(['settings', serverReceived.customSettings, clientReceived.customSettings,
    clientReceived.enableConnectProtocol, client.state.effectiveLocalWindowSize, peer.state.effectiveLocalWindowSize]);
  for (const extended of [false, true]) {
    const payload = Buffer.alloc(extended ? 262144 : 64, extended ? 201 : 31);
    const fields = { ':method': 'CONNECT', ':authority': 'dummy.test' };
    if (extended) Object.assign(fields, { ':protocol': 'echo', ':path': '/echo' });
    const request = client.request(fields);
    const response = await once(request, 'response');
    const chunks = [];
    request.on('data', bytes => chunks.push(bytes));
    const done = once(request, 'close');
    request.write(payload.subarray(0, 3));
    request.end(payload.subarray(3));
    await done;
    observed.push(['echo', request.id, response[':status'], response['x-echo'],
      Buffer.concat(chunks).equals(payload), request.session === undefined]);
  }
  client.once('goaway', (code, id, data) => observed.push(
    ['goaway', code, id, data?.toString(), client.goawayCode, client.goawayLastStreamID]));
  peer.goaway(0, 3, Buffer.from('done'));
  await closed;
  console.log(JSON.stringify(observed));
  console.log('closed');
  clearTimeout(watchdog);
}
main();
