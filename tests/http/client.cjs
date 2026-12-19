'use strict';

const http = require('node:http');
const port = +process.argv[2];
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
function request(method, path, payload) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path, method, agent,
      headers: payload ? { 'content-length': payload.length } : {},
    }, res => {
      const parts = [];
      res.on('data', data => parts.push(data));
      res.on('error', reject);
      res.on('end', () => {
        console.log(JSON.stringify([method, req.reusedSocket, res.statusCode,
          res.headers['x-method'], res.complete, Buffer.concat(parts).toString('hex')]));
        resolve();
      });
    });
    req.on('error', reject);
    if (payload) {
      req.write(payload.subarray(0, 2));
      if (path === '/deferred') {
        req.once('socket', () => {
          req.write(payload.subarray(2, 5));
          req.end(payload.subarray(5));
        });
      } else req.end(payload.subarray(2));
    } else req.end();
  });
}

async function main() {
  await request('POST', '/deferred', Buffer.from('早い接続'));
  await request('GET', '/value/42?tag=a');
  await request('POST', '/echo', Buffer.from([0, 128, 255, 10, 22, 33]));
  await request('HEAD', '/headers');
  agent.destroy();
  console.log('CLIENT_DONE');
}
main().catch(err => {
  agent.destroy();
  console.error(err.stack || err);
  process.exitCode = 1;
});
