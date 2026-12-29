'use strict';
const fs = require('node:fs');
const { inspect } = require('node:util');
const { pathToFileURL } = require('node:url');
fs.writeFileSync('one.mjs', 'export const step = 2');
fs.writeFileSync('two.cjs', 'module.exports = 3;');

const original = Array.prototype[Symbol.iterator];
const prototype = Object.getPrototypeOf(original.call([]));
const next = prototype.next;
function restore() {
  Array.prototype[Symbol.iterator] = original;
  prototype.next = next;
}
const trace = [];
async function exercise() {
  delete Array.prototype[Symbol.iterator];
  delete prototype.next;
  try {
    const item = pathToFileURL('./one.mjs');
    trace.push(item.href, require('./two.cjs'));
    const failure = new Error('look up');
    failure.info = { paths: ['a', 'b'], attempted: new Set().add('x') };
    trace.push(inspect(failure).includes('look up'), inspect({ values: [1, , 3] }));
    process.nextTick((a, b) => trace.push(['tick', a, b]), 7, 11);
    const value = await import(item);
    trace.push(['import', value.step]);
  } finally {
    restore();
  }
}
exercise().then(() => setImmediate(() => console.log(JSON.stringify(trace))),
  err => { restore(); throw err; });
