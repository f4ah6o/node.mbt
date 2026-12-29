'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

// A dependency calling a user function should not suppress its warning.
const script = String.raw`
  const vm = require('node:vm');
  const util = require('node:util');
  const warnings = [];
  process.on('warning', warning => warnings.push([warning.name, warning.code]));
  const run = (file, source) => vm.runInNewContext(source, { Buffer }, { filename: file });
  Error.stackTraceLimit = 0;
  Error.prepareStackTrace = () => { throw new Error('unexpected stack rendering'); };
  const dependency = run('C:\\example\\node_modules\\lib\\api.js', 'cb => cb()');
  run('/demo/node_modules/lib/a.js', 'Buffer(2)');
  run('D:\\sample\\node_modules\\pkg.js', 'Buffer(2)');
  const wrapped = util.deprecate(function echo(a, b) { return a + b; }, 'legacy', 'DEP9998',
                                 { pending: true, modifyPrototype: false });
  const pending = require('internal/util').pendingDeprecate(a => a, 'internal', 'DEP9999');
  console.log(wrapped.length, wrapped(2, 5), pending(3));
  const crypto = require('node:crypto');
  console.log(crypto.rng === crypto.randomBytes, crypto.rng(0).length);
  setImmediate(() => {
    console.log(JSON.stringify(warnings));
    dependency(() => Buffer(1));
    Buffer(1);
    setImmediate(() => console.log(JSON.stringify(warnings)));
  });
`;
for (const [options, ...args] of [
  ['', '--no-pending-deprecation'],
  ['--pending-deprecation'],
  ['--pending-deprecation', '--no-pending-deprecation'],
  ['', '--pending-deprecation', '--no-pending-deprecation'],
  ['', '--pending-deprecation', '--no-deprecation']
]) {
  const child = spawnSync(process.execPath,
    ['--expose-internals', '--no-warnings', ...args, '-e', script],
    { encoding: 'utf8', env: { PATH: '/nonexistent', NODE_OPTIONS: options } });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  process.stdout.write(child.stdout);
}
