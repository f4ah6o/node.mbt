'use strict';
const assert = require('node:assert/strict');
const repl = require('node:repl');
const { PassThrough } = require('node:stream');
const input = new PassThrough();
const output = new PassThrough().setEncoding('utf8');
const server = repl.start({ input, output, terminal: false, prompt: 'probe> ' });
const next = () => new Promise(done => setImmediate(done));

(async () => {
  output.read();
  input.write('require("node:fs").readdirSync("/nonexistent?")\n');
  await next();
  const report = output.read();
  assert.match(report, /^Uncaught Error: ENOENT: no such file or directory, scandir /m);
  assert.match(report, /at Object\.readdirSync \(/);
  assert.match(report, /  code: 'ENOENT',/);
  assert.match(report, /  syscall: 'scandir',/);
  assert.equal(server.context._error.code, 'ENOENT');
  assert.equal(server.context._error.syscall, 'scandir');
  assert.match(server.context._error.stack, /at Object\.readdirSync \(/);

  input.write('throw new Error("repl-probe")\n');
  await next();
  const plain = output.read();
  assert.match(plain, /^Uncaught Error: repl-probe/m);
  assert.equal(plain.includes('Object.readdirSync'), false);
  assert.equal(server.context._error.message, 'repl-probe');
  server.close();
})().catch(error => { server.close(); console.error(error); process.exitCode = 1; });
