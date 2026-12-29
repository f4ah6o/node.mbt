'use strict';
const { inspect } = require('node:util');
for (const enumerable of [true, false]) {
  const item = Object.create(null);
  for (const key of [Symbol.iterator, Symbol("quote's"), Symbol('line\nbreak'), Symbol('x\x1by'),
    Symbol.for('ok'), Symbol(), 'index', 'str.name', '12', '__proto__']) {
    Object.defineProperty(item, key, { value: 1, enumerable });
  }
  for (const colors of [false, true]) {
    console.log(JSON.stringify(inspect(item, { colors, showHidden: true })));
  }
}
const sparse = [1, , 3];
Object.defineProperty(sparse, Symbol.iterator, { value: null });
console.log(inspect(sparse, { showHidden: true }));
