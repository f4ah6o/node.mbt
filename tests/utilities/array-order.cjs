'use strict';
const assert = require('node:assert/strict');
for (const input of [[2, 2, 1], [3, 1, 2, 4, 2], [7, 6, 5, 4, 3, 2, 1],
  [4, 3, 2, 1, 5, 6, 8, 7], [1, 1, 2, 3, 4, 5, 6, 7, 8]]) {
  const calls = [];
  const sorted = input.sort((a, b) => { calls.push(a, b); return a - b; });
  console.log(JSON.stringify([calls, sorted]));
}
console.log(['alpha', 'beta', 'gamma'].sort(() => 1).join('|'));
const byGroup = Array.from({ length: 47 }, (_, i) => ({ index: i, key: i % 4 }));
console.log(byGroup.sort((a, b) => a.key - b.key).map(x => x.index).join(','));
const sparse = [3, , undefined, 1, , 2];
sparse.sort((a, b) => a - b);
console.log(JSON.stringify([sparse, Object.keys(sparse)]));
const stable = [4, 2, 1, 3];
assert.throws(() => stable.sort((a, b) => {
  if (a === 1) throw new Error('comparison');
  return a - b;
}), /comparison/);
console.log(stable.join(','));
for (const value of [{}, Object.create(null), [], new Map(), new Set(), new Date(0)]) {
  let invoked = 0;
  Object.defineProperty(value, 'slot', { get() { invoked++; } });
  assert.throws(() => { value.slot = 42; }, error => {
    console.log(error.name, error.message, invoked);
    return error instanceof TypeError;
  });
}
