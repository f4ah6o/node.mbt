'use strict';
const assert = require('node:assert/strict');
const repl = require('node:repl');
const { PassThrough } = require('node:stream');
const input = new PassThrough();
const output = new PassThrough().setEncoding('utf8');
const server = repl.start({ input, output, terminal: false, prompt: 'probe> ' });
const next = () => new Promise(done => setImmediate(done));
async function check(code, message, required, absent) {
  output.read();
  input.write(code + '\n');
  await next();
  const report = output.read();
  assert.match(report, new RegExp('Uncaught Error: ' + message));
  const stack = server.context._error.stack;
  for (const name of required) {
    assert.ok(report.includes(name), report);
    assert.ok(stack.includes(name), stack);
  }
  for (const name of absent) {
    assert.ok(!report.includes(name), report);
    assert.ok(!stack.includes(name), stack);
  }
}
(async () => {
  await check("setImmediate(() => { throw new Error('anonymous'); }); undefined;",
    'anonymous', [], ['Immediate._onImmediate']);
  await check("setImmediate(function _onImmediate() { throw new Error('realname'); }); undefined;",
    'realname', ['Immediate._onImmediate'], []);
  await check("setImmediate(function named() { throw new Error('named'); }); undefined;",
    'named', ['Immediate.named'], []);
  await check("setImmediate(() => { function nested() { throw new Error('nested'); } nested(); }); undefined;",
    'nested', ['at nested (REPL'], ['Immediate._onImmediate']);
  await check("setImmediate(() => { const e = new Error('custom'); e.stack = 'Error: custom\\n    at Immediate._onImmediate (REPL999:1:1)'; throw e; }); undefined;", 'custom', ['Immediate._onImmediate'], []);
  // Node trims an unread stack before the renderer runs. An already-read
  // stack retains the anonymous callback's inferred scheduler frame.
  await check("setImmediate(() => { const e = new Error('pre-read'); void e.stack; throw e; }); undefined;",
    'pre-read', ['Immediate._onImmediate'], []);
  // The standard VM renderer still exposes the synthetic method outside
  // REPL; this is an ordinary stack, not the REPL-specific display policy.
  const ordinary = await new Promise(done => setImmediate(() => done(new Error('outside').stack)));
  assert.match(ordinary, /Immediate\._onImmediate/);
  const vm = require('node:vm');
  const custom = vm.runInNewContext("Error.prepareStackTrace = () => 'custom hook stack'; new Error().stack");
  assert.equal(custom, 'custom hook stack');
  server.close();
})().catch(error => { server.close(); console.error(error); process.exitCode = 1; });
