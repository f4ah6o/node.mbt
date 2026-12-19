'use strict';

const https = require('node:https');
const tls = require('node:tls');
const { readFileSync } = require('node:fs');
const pair = require('./duplex.cjs');
const server = https.createServer({
  key: readFileSync('server.key'), cert: readFileSync('server.pem'),
}, (req, res) => {
  res.end(JSON.stringify([req.socket.servername || null, req.headers.host]));
});
const connections = [];
class Local extends https.Agent {
  createConnection(options) {
    const [a, b] = pair();
    connections.push(options.servername);
    server.emit('connection', a);
    return tls.connect({ ...options, socket: b });
  }
}
const agent = new Local({ keepAlive: true, maxSockets: 1, ca: readFileSync('ca.pem') });
const watchdog = setTimeout(() => { throw new Error('HTTPS authority test stalled'); }, 4200);
function get(host, current = agent) {
  return new Promise((resolve, reject) => {
    const req = https.get({ agent: current, host: '127.0.0.1', headers: { Host: host } }, res => {
      if (!res.socket.authorized) return reject(new Error('unauthenticated connection'));
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve([req.reusedSocket, JSON.parse(Buffer.concat(chunks))]));
    });
    req.on('error', err => {
      if (host !== 'mismatch.test' || err.code !== 'ERR_TLS_CERT_ALTNAME_INVALID') return reject(err);
      resolve([err.code, req.reusedSocket]);
    });
  });
}
async function main() {
  const rows = [];
  for (const host of ['localhost:443', 'localhost', '127.0.0.1', 'mismatch.test', 'localhost']) {
    rows.push(await get(host));
    // Deliberately exercise the idle pool, not a pending handoff.
    await new Promise(setImmediate);
  }
  if (rows[3][0] !== 'ERR_TLS_CERT_ALTNAME_INVALID') throw new Error('unexpected certificate acceptance');
  // Unlike a per-request verifier, a verifier configured for the entire
  // agent can reuse a connection authenticated under that same policy.
  const checks = [];
  const shared = new Local({
    keepAlive: true, maxSockets: 1, ca: readFileSync('ca.pem'),
    checkServerIdentity(host, cert) {
      checks.push(host);
      return tls.checkServerIdentity(host, cert);
    },
  });
  rows.push(await get('localhost', shared));
  await new Promise(setImmediate);
  rows.push(await get('localhost', shared));
  if (checks.length !== 1 || !rows.at(-1)[0]) throw new Error('missing shared agent reuse');
  rows.push(checks);
  shared.destroy();
  console.log(JSON.stringify([rows, connections]));
  agent.destroy();
  clearTimeout(watchdog);
  console.log('CLIENT_DONE');
}
main();
