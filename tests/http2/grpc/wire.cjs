'use strict';

// Use grpc-js's public connection injector with an HTTP/2 client. The TCP
// cases separately exercise the complete unmodified grpc-js client.
const { readFileSync } = require('node:fs');
const http2 = require('node:http2');
const tls = require('node:tls');
const { gzipSync } = require('node:zlib');
const { Exchange, frame, check, credentials } = require('./contract.cjs');
const [a, b] = require('./duplex.cjs')();
const secure = process.argv[2] === 'tls';
const server = require('./server.cjs');
const injector = server.createConnectionInjector(credentials(secure, true));
const watch = setTimeout(() => { throw new Error('gRPC wire test stalled'); }, 4500);
injector.injectConnection(a);
const client = http2.connect((secure ? 'https' : 'http') + '://localhost', {
  createConnection: () => secure ? tls.connect({
    socket: b, servername: 'localhost', ALPNProtocols: ['h2'], ca: readFileSync('ca.pem'),
    cert: readFileSync('client.pem'), key: readFileSync('client.key'),
  }) : b,
});

async function rpc(method, messages, compressed) {
  const stream = client.request({
    ':method': 'POST', ':path': method.path, te: 'trailers', 'content-type': 'application/grpc',
    'grpc-encoding': compressed ? 'gzip' : 'identity', 'x-value-bin': 'AH+A/w==',
  });
  let fields, trailers;
  stream.on('response', headers => { fields = headers; });
  stream.on('trailers', headers => { trailers = headers; });
  for (const message of messages) {
    const serialized = method.requestSerialize(message);
    const data = compressed ? gzipSync(serialized) : serialized;
    const prefix = Buffer.alloc(5);
    prefix[0] = +compressed;
    prefix.writeUInt32BE(data.length, 1);
    stream.write(prefix.subarray(0, 2));
    stream.write(prefix.subarray(2));
    stream.write(data);
  }
  stream.end();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  if (fields[':status'] !== 200 || trailers?.['grpc-status'] !== '0' || trailers['x-complete'] !== 'yes' ||
      body[0] !== 0 || body.length !== 5 + body.readUInt32BE(1)) throw new Error('incomplete ' + method.path);
  return [method.responseDeserialize(body.subarray(5)), fields['x-response-bin']];
}

async function run() {
  const methods = Object.values(Exchange.service);
  const frames = [1, 2, 3, 4].map(frame);
  const [echo, value] = await rpc(methods.find(m => m.path.endsWith('/Echo')), [frames[0]], true);
  if (Buffer.from(value, 'base64').toString('hex') !== 'ff807f00') throw new Error('invalid binary metadata');
  const [joined] = await rpc(methods.find(m => m.path.endsWith('/Join')), frames, false);
  const records = [
    check(echo, { ...frames[0], text: frames[0].text + '!' }),
    check(joined, { seq: frames.length, text: frames.map(f => f.text).join(' '),
      data: Buffer.concat(frames.map(f => f.data)) }),
  ];
  await new Promise(resolve => client.close(resolve));
  injector.destroy();
  console.log(JSON.stringify(records));
  console.log('APPLICATION_DONE');
  clearTimeout(watch);
}

run();
