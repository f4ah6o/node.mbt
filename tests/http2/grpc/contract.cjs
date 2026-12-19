'use strict';

const grpc = require('@grpc/grpc-js');
const loader = require('@grpc/proto-loader');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const definition = loader.loadSync(join(__dirname, 'messages.proto'), { defaults: true });
const { Exchange } = grpc.loadPackageDefinition(definition).messages;

function frame(seq) {
  const data = Buffer.alloc(24577 + seq * 3);
  for (let i = 0; i < data.length; i++) data[i] = (i + seq) % 251;
  return { seq, text: '通信-' + seq, data };
}
function check(actual, expected) {
  if (actual.seq !== expected.seq || actual.text !== expected.text || !actual.data.equals(expected.data)) {
    throw new Error('unexpected protobuf frame ' + expected.seq);
  }
  return [actual.seq, actual.text, actual.data.length];
}
function metadata(name, value) {
  const meta = new grpc.Metadata();
  meta.set(name, value);
  return meta;
}
function credentials(secure, server) {
  if (!secure) return server ? grpc.ServerCredentials.createInsecure() : grpc.credentials.createInsecure();
  const ca = readFileSync('ca.pem');
  if (server) {
    const identity = { private_key: readFileSync('server.key'), cert_chain: readFileSync('server.pem') };
    return grpc.ServerCredentials.createSsl(ca, [identity], true);
  }
  return grpc.credentials.createSsl(ca, readFileSync('client.key'), readFileSync('client.pem'));
}

module.exports = { grpc, Exchange, frame, check, metadata, credentials };
