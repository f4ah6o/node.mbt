'use strict';
const https = require('node:https');
const tls = require('node:tls');
const fs = require('node:fs');
async function run(agent, port) {
  const ca = fs.readFileSync('ca.pem');
  const other = fs.readFileSync('other-ca.pem');
  const options = { ca, agent, servername: 'localhost', ALPNProtocols: ['http/1.1'] };
  const base = 'https://127.0.0.1:' + port;
  const records = [];
  function request(path, body, overrides) {
    return new Promise((resolve, reject) => {
      const invoke = body ? https.request : https.get;
      const req = invoke(base + path, { ...options, ...overrides, method: body ? 'POST' : 'GET' }, res => {
        const socket = res.socket;
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.once('error', reject);
        res.once('end', () => {
          const data = Buffer.concat(chunks);
          if (!socket.authorized || !socket.encrypted || (body && !data.equals(body)))
            return reject(new Error('authentication or body mismatch'));
          records.push([res.statusCode, res.headers['x-method'], req.reusedSocket, socket.alpnProtocol,
            res.headers['x-connection'], body ? data.length : data.toString()]);
          setImmediate(resolve);
        });
      });
      req.on('error', reject);
      if (body) req.end(body);
    });
  }
  await request('/first?value=1');
  const payload = Buffer.alloc(73728);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 255;
  await request('/echo', payload);
  for (const changes of [{ ca: other }, { servername: 'mismatch.test' }]) {
    let failed = false;
    try { await request('/reject', null, changes); }
    catch (err) {
      if (!err.code) throw err;
      failed = true;
      records.push(err.code);
    }
    if (!failed) throw new Error('TLS connection incorrectly reused');
  }
  const names = [];
  const checkServerIdentity = (name, cert) => {
    names.push(name);
    return tls.checkServerIdentity(name, cert);
  };
  for (const path of ['/checked/1', '/checked/2']) await request(path, null, { checkServerIdentity });
  if (names.length !== 2 || names.some(name => name !== 'localhost')) {
    throw new Error('missing per-request identity check');
  }
  records.push(['identity', names]);
  await request('/stop');
  agent.destroy();
  console.log(JSON.stringify(records));
  console.log('CLIENT_DONE');
}
function start(agent, port) {
  const watchdog = setTimeout(() => { throw new Error('HTTPS request stalled'); }, 5000);
  run(agent, port).then(() => clearTimeout(watchdog), err => {
    clearTimeout(watchdog);
    console.error('client failure', err.code || err.message);
    process.exitCode = 1;
    agent.destroy();
  });
}
module.exports = start;
if (require.main === module) start(new https.Agent({ keepAlive: true, maxSockets: 1 }), process.argv[2]);
