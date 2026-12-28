'use strict';
const assert = require('node:assert/strict');

function probe(name, fn) {
  try {
    console.log(name, JSON.stringify(fn()));
  } catch (error) {
    console.log(name, JSON.stringify([error.name, error.code, error.message]));
  }
}
const values = [null, undefined, '', '  ', '9e1', '0xff', '2.25', '\t', true, -1, 2.5,
  Infinity, NaN, 2 ** 32 + 3, 2 ** 53, 4n, Symbol('x'), {}, [], [2], [0, 0], [0, 1, 0]];
for (const value of values) {
  probe('code', () => { process.exitCode = value; return process.exitCode; });
  process.exitCode = undefined;
  probe('hrtime', () => process.hrtime(value).map(Number.isInteger));
  for (const name of ['cpuUsage', 'threadCpuUsage']) {
    for (const prev of [value, { user: value, system: 0 }, { user: 0, system: value }])
      probe(name, () => Object.values(process[name](prev)).map(Number.isFinite));
  }
  if (typeof value !== 'string') probe('chdir', () => process.chdir(value));
}
const dir = 'missing-directory';
assert.throws(() => process.chdir(dir), {
  code: 'ENOENT', syscall: 'chdir', path: process.cwd(), dest: dir
});
probe('delete', () => delete process.exitCode);
const receiver = new (class Record {})();
Object.defineProperty(receiver, 'locked', { value: 8 });
probe('delete', () => delete receiver.locked);
assert.strictEqual(Reflect.deleteProperty(receiver, 'locked'), false);
assert.strictEqual(receiver.locked, 8);
