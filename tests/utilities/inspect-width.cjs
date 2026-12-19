'use strict';
const { inspect } = require('node:util');
class Row {}
const samples = [
  { title: 'descriptive message', count: 42, ok: true, data: undefined },
  { hello: 'こんにちは' },
  [1, 2, 3],
  new Map([[1, 'two']]),
  new Set([1, 2]),
  new Uint8Array([9, 10]),
  Object.assign(new Row(), { column: '値' }),
  Object.assign(Object.create(null), { a: 'first' }),
];
for (const item of samples) {
  const visible = inspect(item, { breakLength: Infinity }).length;
  for (const colors of [false, true]) {
    for (const breakLength of [visible + 8, visible + 9, 80]) {
      console.log(JSON.stringify(inspect(item, { colors, breakLength })));
    }
  }
}
for (const compact of [false, 1, 2, 3, 4]) {
  console.log(inspect({ a: { b: { c: { d: 42 } } } }, { depth: 6, compact }));
}
for (const item of [
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  Array.from({ length: 25 }, (_, i) => i ** 3),
  new Uint8Array(11),
  ['a', 'b', 'cc', 'é', 'ddd', '猫', 'え', '😃', 'あ'],
  { z: 1, a: { b: { c: { d: 42 } } }, t: 'test' },
  new Set([0, 1]),
  new Map([[1, 2]]),
  Object.assign(/a/, { b: 1 })
]) {
  for (const options of [
    { compact: true, breakLength: 2 }, { compact: true, breakLength: 30 },
    { compact: 2, breakLength: 24, colors: true },
    { compact: 1, maxArrayLength: 8 }, { breakLength: Infinity }
  ]) console.log(JSON.stringify(inspect(item, { depth: 5, ...options })));
}
const chain = { tag: 'root' };
let tail = chain;
for (let i = 0; i < 52; i++) tail = tail.next = { i };
tail.origin = chain;
console.log(inspect(chain, { depth: Infinity }));
console.log(inspect(new Map([['nested', chain]]), { depth: Infinity, sorted: true }));
const multiLine = { [inspect.custom]() { return 'x'.repeat(4100) + '\nsecond line'; } };
console.log(inspect({ nested: multiLine }, { depth: Infinity }));
