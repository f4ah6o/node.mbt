'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const file = 'test fixture:位置.js';
const seen = [];
for (const context of [undefined, vm.createContext(), vm.createContext(vm.constants.DONT_CONTEXTIFY)]) {
  const code = '\tthrow new Error("stop")';
  const options = { filename:file, lineOffset:9, columnOffset:5 };
  const script = new vm.Script(code, options);
  const run = settings => context ? script.runInContext(context, settings) : script.runInThisContext(settings);
  assert.throws(() => run(), error => {
    const prefix = error.stack.split('\n').slice(0, 6);
    assert.deepEqual(prefix, [file + ':10', code, '\t^', '', 'Error: stop', '    at ' + file + ':10:13']);
    seen.push(prefix[5]);
    return true;
  });
  assert.throws(() => run({displayErrors:false}), error => {
    assert.equal(error.stack.split('\n')[0], 'Error: stop');
    return true;
  });
}
const ctx = vm.createContext();
const saved = vm.runInContext('(function later(){\n throw new Error("later")\n})', ctx,
                              {filename:file, lineOffset:3, columnOffset:50});
assert.throws(saved, error => {
  assert.equal(error.stack.split('\n')[1], '    at later (' + file + ':5:8)');
  return true;
});
const thrown = { get stack() { assert.fail('getter called during throw'); } };
assert.throws(() => vm.runInNewContext('throw thrown', {thrown}), error => error === thrown);
assert.equal(vm.runInContext('Error.prepareStackTrace = (_, sites) => sites[0].getFileName(); new Error().stack',
                             ctx, file), file);
console.log(JSON.stringify(seen));
