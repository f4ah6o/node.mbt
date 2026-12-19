'use strict';

const { grpc, Exchange, frame, check, credentials } = require('./contract.cjs');
const assert = require('node:assert/strict');
const secure = process.argv[3] === 'tls';
const target = (secure ? 'localhost:' : '127.0.0.1:') + process.argv[2];
const client = new Exchange(target, credentials(secure, false), {
  'grpc.enable_retries': 1,
  'grpc.service_config': JSON.stringify({ methodConfig: [{
    name: [{ service: 'messages.Exchange', method: 'Echo' }],
    retryPolicy: {
      maxAttempts: 3, initialBackoff: '0.02s', maxBackoff: '0.1s',
      backoffMultiplier: 2, retryableStatusCodes: ['UNAVAILABLE'],
    },
  }] }),
});
const options = { deadline: Date.now() + 4500 };
const records = [];

async function run() {
  const pending = client.split({}, options);
  await new Promise((resolve, reject) => {
    pending.once('data', message => {
      records.push(['first', check(message, frame(1))]);
      pending.cancel();
    });
    pending.once('error', err => {
      if (err.code !== grpc.status.CANCELLED) reject(err);
      else records.push(['cancelled', err.code]);
    });
    pending.once('status', status => status.code === grpc.status.CANCELLED ? resolve() : reject(status));
  });
  // The idempotent RPC is issued once. grpc-js schedules the second attempt.
  await new Promise((resolve, reject) => {
    const message = frame(2);
    const call = client.echo(message, options, (err, reply) => {
      if (err) reject(err);
      else records.push(['reply', check(reply, message)]);
    });
    call.once('status', status => {
      if (status.code !== grpc.status.OK) return reject(status);
      assert.equal(status.metadata.get('x-attempts')[0], '2');
      resolve();
    });
  });
  const last = await new Promise((resolve, reject) => {
    client.stop({}, options, (err, reply) => err ? reject(err) : resolve(reply));
  });
  assert.equal(last.seq, 2);
  records.push(['stop', last.seq, last.text]);
  console.log(JSON.stringify(records));
  console.log('CLIENT_DONE');
}

run().catch(err => {
  console.error('RPC_ERROR', records.length, err.code || err.name, err.details || err.message);
  process.exitCode = 1;
}).finally(() => client.close());
