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

module.exports = async function run() {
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
