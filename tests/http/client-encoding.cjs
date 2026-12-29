'use strict';

const http = require('node:http');
const net = require('node:net');

module.exports = async function clientEncoding() {
  const payload = Buffer.concat([Buffer.from('響🍋'), Buffer.from([0, 255, 128])]);
  const server = http.createServer((req, res) => {
    res.setHeaders(new Headers([
      ['Set-Cookie', 'id=1; Expires=Fri, 01 Jan 2038 00:00:00 GMT'],
      ['Set-Cookie', 'mode=dark'],
    ]));
    res.end(payload);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = function (opts) {
    console.log(JSON.stringify(['connect', Object.getPrototypeOf(opts) === null,
      Object.hasOwn(opts, 'encoding'), opts.encoding]));
    return net.connect(opts);
  };
  try {
    for (const encoding of [undefined, 'utf8', 'base64']) {
      const opts = { host: '127.0.0.1', port: server.address().port, encoding, agent };
      let inherited = 0, req;
      Object.defineProperty(Object.prototype, 'hostname', {
        configurable: true,
        get() { ++inherited; return undefined; },
      });
      try {
        req = http.request(opts);
      } finally {
        delete Object.prototype.hostname;
      }
      console.log(JSON.stringify([Object.getPrototypeOf(agent.options) === null, inherited, opts.encoding]));
      await new Promise((resolve, reject) => {
        req.on('error', reject);
        req.on('response', res => {
          const chunks = [];
          res.on('error', reject);
          res.on('data', part => chunks.push(part));
          res.on('end', () => {
            console.log(JSON.stringify([res.statusCode, res.headers['set-cookie'], Buffer.concat(chunks).toString('hex')]));
            resolve();
          });
        });
        req.end();
      });
    }
  } finally {
    agent.destroy();
    server.close();
  }
};
