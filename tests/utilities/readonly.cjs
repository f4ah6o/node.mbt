'use strict';
class Base {}
class Derived extends Base {}
const examples = [
  {}, Object.create(null), new Base(), new Derived(), [], new Date(0), new Map(), new Set(),
  /test/, new Error('x'), new String('a'), Object(1), Object(false), Object(4n),
  Object(Symbol('x')), new Uint8Array(1), new ArrayBuffer(3), Promise.resolve(),
  function example() {}, class Example {}, Object.create({ constructor: 42 })
];
function assign(receiver, key) {
  try { receiver[key] = 42; }
  catch (error) { console.log(error.name, error.message); }
}
let calls = 0;
for (const value of examples) {
  Object.defineProperty(value, 'field', { configurable: true, value: 1 });
  assign(value, 'field');
  Object.defineProperty(value, 'field', { get() { calls++; } });
  assign(value, 'field');
  console.log(Reflect.set(value, 'field', 2));
}
const label = Symbol('symbol-key');
const obj = Object.defineProperty({}, label, { value: true });
assign(obj, label);
assign('abc', 'length');
assign('abc', 1);
assign(Object.freeze([1]), 'length');
assign(Object.freeze([1]), 0);
const constant = 3;
try { constant = 4; }
catch (error) { console.log(error.name, error.message); }
console.log('getter calls', calls);
class Tagged {}
Object.defineProperty(Tagged.prototype, Symbol.toStringTag, { value: 'Pretty' });
class Custom extends Tagged {
  toString() { throw Error('must not be called'); }
}
for (const target of [
  new Tagged(), new Custom(), { [Symbol.toStringTag]: 'Plain' }, new URL('https://example.org/'),
  { get toString() { throw Error('must not be called'); } },
  Object.assign(Object.create(null), { [Symbol.toStringTag]: 'Nil' })
]) {
  Object.defineProperty(target, 'extra', { get() { throw Error('must not be called'); } });
  assign(target, 'extra');
}
