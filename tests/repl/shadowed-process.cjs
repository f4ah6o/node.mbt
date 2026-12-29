'use strict';
const repl = require('node:repl');
const { PassThrough } = require('node:stream');
const input = new PassThrough();
const output = new PassThrough().setEncoding('utf8');
const host = require('node:process');
const server = repl.start({ input, output, terminal: true, preview: false, useGlobal: true, prompt: 'js> ' });
const line = text => new Promise(done => {
  server.write(text);
  server.write(null, { name: 'return' });
  setImmediate(() => {
    host.stdout.write(JSON.stringify([text, output.read(), !!server.closed]) + '\n');
    done();
  });
});
(async () => {
  await line('let process');
  await line('typeof process');
  await line('42 + 1');
  await line('.exit');
})().catch(error => { host.stderr.write(String(error)); host.exitCode = 1; });
