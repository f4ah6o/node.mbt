'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

// Obtain a cold cache in another process. No prior compilation of this
// source can satisfy the following first read in the receiving process.
const source = '(value => value * 6)';
const child = spawnSync(process.execPath, ['-e', [
  'const script = new (require("node:vm").Script)(process.argv[1]);',
  'process.stdout.write(script.createCachedData().toString("base64"));',
].join('\n'), source], { encoding:'utf8', env:{} });
assert.equal(child.status, 0, child.stderr);
assert.equal(child.stderr, '');
const data = Buffer.from(child.stdout, 'base64');
assert.ok(data.byteLength > 0);
const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
const cold = new vm.Script(source, {cachedData:view});
assert.equal(cold.cachedDataRejected, false);
assert.equal(cold.runInThisContext()(7), 42);
assert.equal(cold.runInNewContext()(5), 30);
const first = cold.createCachedData();
const second = cold.createCachedData();
assert.ok(Buffer.isBuffer(first) && Buffer.isBuffer(second) && first !== second);
assert.ok(first.equals(second));
first[0] ^= 1;
assert.ok(!first.equals(second));
assert.equal(cold.runInThisContext()(3), 18);
const miss = new vm.Script('2 + 3', {cachedData:data});
assert.equal(miss.cachedDataRejected, true);
assert.equal(miss.runInThisContext(), 5);
const hit = new vm.Script('2 + 3', {cachedData:data});
assert.equal(hit.cachedDataRejected, false);
assert.equal(hit.runInThisContext(), 5);

const body = 'return a * b';
const fn = vm.compileFunction(body, ['a', 'b'], {produceCachedData:true});
assert.equal(fn.cachedDataProduced, true);
assert.ok(Buffer.isBuffer(fn.cachedData));
const same = vm.compileFunction(body, ['a', 'b'], {cachedData:fn.cachedData});
assert.equal(same.cachedDataRejected, false);
assert.equal(same(3, 8), 24);
const context = vm.createContext({ factor:5 });
const script = new vm.Script('factor += 1', { produceCachedData:true });
assert.equal(script.cachedDataProduced, true);
assert.equal(script.runInContext(context), 6);
assert.equal(script.runInNewContext({factor:1}), 2);
assert.equal(script.runInContext(context), 7);
console.log(JSON.stringify([cold.cachedDataRejected, miss.cachedDataRejected,
                            hit.cachedDataRejected, same(5, 9), context.factor]));
