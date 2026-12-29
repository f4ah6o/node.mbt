'use strict';

// A custom transport can acknowledge its write after the peer reads it.
// Check the order visible to an application running both endpoints.
const http2 = require('node:http2');
const pair = require('./duplex.cjs');
const { once } = require('node:events');

async function exchange(method, statusCode, body) {
  const [a, b] = pair();
  const order = [];
  const server = http2.createServer((req, res) => {
    res.statusCode = statusCode;
    res.on('finish', () => order.push('response.finish'));
    res.on('close', () => order.push('response.close'));
    res.end(body);
  });
  server.emit('connection', a);
  const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
  const request = client.request({ ':method': method });
  let received = '';
  request.setEncoding('utf8');
  request.on('data', (text) => { received += text; });
  request.on('end', () => order.push('request.end'));
  request.end();
  await once(request, 'close');
  client.close();
  await once(client, 'close');
  console.log(JSON.stringify([method, statusCode, received, order]));
}

(async () => {
  await exchange('GET', 200, 'ok');
  await exchange('GET', 204);
  await exchange('HEAD', 200);
  await exchange('POST', 201, 'hello');
  console.log('closed');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
