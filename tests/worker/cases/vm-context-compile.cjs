'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');

const observations = [];
for (const strings of [false, true]) {
  const realm = vm.createContext({ base:3, x:9 }, { codeGeneration:{strings} });
  const left = { x:4, y:1 }, right = { y:2 };
  const config = { parsingContext:realm, contextExtensions:[left, right], filename:'probe.js' };
  for (const strict of ['', '"use strict";']) {
    const source = strict + 'return [x, y, base, n, this === globalThis];';
    const fn = vm.compileFunction(source, ['n'], config);
    assert.equal(fn instanceof vm.runInContext('Function', realm), true);
    assert.equal(fn.name, '');
    assert.equal(fn.length, 1);
    assert.equal(fn.toString(), 'function (n) {\n' + source + '\n}');
    assert.deepEqual(Array.from(fn(6)), [4, 2, 3, 6, !strict]);
    left.x = 5;
    delete right.y;
    realm.base = 7;
    const actual = Array.from(fn(8));
    assert.deepEqual(actual, [5, 1, 7, 8, !strict]);
    observations.push(actual);
    left.x = 4;
    right.y = 2;
    realm.base = 3;
  }
  assert.equal(vm.compileFunction('return () => y += x;', [], config)()(), 6);
  assert.equal(right.y, 6);
  assert.equal(left.y, 1);
}
for (const [source, column] of [['return missing', 4], ['  return (missing)', 6],
                                ['return 1 + missing', 15], ['return null.x', 16]]) {
  const fn = vm.compileFunction(source, [], {filename:'probe.js', lineOffset:2, columnOffset:3});
  assert.throws(fn, error => {
    const frame = error.stack.split('\n')[1].trim();
    assert.equal(frame, 'at probe.js:3:' + column);
    observations.push([error.name, frame]);
    return true;
  });
}
assert.throws(() => vm.compileFunction('return 1 }'), SyntaxError);
assert.equal(vm.compileFunction('return `}`; // }')(), '}');
console.log(JSON.stringify(observations));
