'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const snippets = [
  'process.exitCode = 17; process.exit()',
  'process.exitCode = 17; process.exit(undefined)',
  'process.exitCode = 17; process.exit(null)',
  'process.exitCode = "0x1ff"; process.exit()',
  'process.exitCode = 23; process.on("exit", () => { process.exitCode = 11; })',
  'process.on("exit", () => { process.exitCode = 0; }); throw Error("uncaught")',
  'process.on("exit", () => { process.exitCode = 45; }); throw Error("uncaught")',
  'process.on("exit", () => { process.exitCode = 0; }); process.once("beforeExit", () => { throw Error("uncaught"); })',
  'process._fatalException = undefined; throw Error("uncaught")',
  'process.on("uncaughtException", () => { throw Error("handler"); }); throw Error("uncaught")',
  'process.reallyExit = (n) => console.log("hook", n); process.exit(19)',
  'process.reallyExit = (n) => console.log("hook", n); process.exitCode = 8',
];
for (const [index, source] of snippets.entries()) {
  const child = spawnSync(process.execPath, ['-e', source], {encoding: 'utf8', timeout: 5000});
  assert.ifError(child.error);
  assert.strictEqual(child.signal, null);
  // QuickJS and V8 print different stacks. Check the actual reported error
  // and retain the exact status and event output.
  console.log(index, child.status, JSON.stringify(child.stdout), child.stderr === '',
    /Error: uncaught/.test(child.stderr), /Error: handler/.test(child.stderr));
}
