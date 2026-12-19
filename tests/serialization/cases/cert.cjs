'use strict';

const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { serialize, deserialize } = require('node:v8');
const { X509Certificate } = require('node:crypto');
const [, , command, filename] = process.argv;
const certificate = new X509Certificate(readFileSync('server.pem'));
if (command === 'write') {
  writeFileSync(filename, serialize([certificate, certificate]));
  console.log('certificate written');
} else {
  const [cert, alias] = deserialize(readFileSync(filename));
  assert.equal(cert instanceof X509Certificate, true);
  assert.equal(cert, alias);
  assert.deepEqual(cert.raw, certificate.raw);
  assert.equal(cert.subject, certificate.subject);
  console.log('certificate read');
}
