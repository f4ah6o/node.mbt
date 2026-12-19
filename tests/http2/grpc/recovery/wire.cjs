'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { constants } = require('node:http2');
const { grpc, Exchange, frame, check, wire } = require('./contract.cjs');
const { client, injector } = wire(process.argv[2] === 'tls', require('./server.cjs'));
const watch = setTimeout(() => { throw new Error('RPC cancellation stalled'); }, 4600);

async function rpc(method, cancel) {
  const stream = client.request({
    ':method': 'POST', ':path': method.path, te: 'trailers', 'content-type': 'application/grpc',
  });
  const prefix = Buffer.alloc(5);
  const message = method.requestSerialize(frame(2));
  prefix.writeUInt32BE(message.length, 1);
  const data = [];
  let status, attempts;
  function metadata(fields) {
    if (fields['grpc-status'] !== undefined) status = Number(fields['grpc-status']);
    if (fields['x-attempts'] !== undefined) attempts = Number(fields['x-attempts']);
  }
  stream.on('response', metadata);
  stream.on('trailers', metadata);
  stream.on('data', chunk => {
    data.push(chunk);
    if (cancel) {
      const bytes = Buffer.concat(data);
      if (bytes.length >= 5 && bytes.readUInt32BE(1) + 5 === bytes.length) {
        stream.close(constants.NGHTTP2_CANCEL);
      }
    }
  });
  const done = once(stream, 'close');
  stream.end(Buffer.concat([prefix, message]));
  await done;
  const body = Buffer.concat(data);
  return [stream.rstCode, status, attempts, body.length ? method.responseDeserialize(body.subarray(5)) : null];
}

async function run() {
  const methods = Object.values(Exchange.service);
  const split = methods.find(m => m.path.endsWith('/Split'));
  const echo = methods.find(m => m.path.endsWith('/Echo'));
  const [reset, , , first] = await rpc(split, true);
  assert.equal(reset, constants.NGHTTP2_CANCEL);
  const [, busy] = await rpc(echo, false);
  assert.equal(busy, grpc.status.UNAVAILABLE);
  const [, complete, attempts, value] = await rpc(echo, false);
  assert.equal(complete, grpc.status.OK);
  assert.equal(attempts, 2);
  const records = [reset, check(first, frame(1)), busy, complete, attempts, check(value, frame(2))];
  await new Promise(resolve => client.close(resolve));
  injector.destroy();
  console.log(JSON.stringify(records));
  console.log('APPLICATION_DONE');
  clearTimeout(watch);
}

run();
