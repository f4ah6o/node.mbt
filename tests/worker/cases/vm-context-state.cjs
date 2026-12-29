'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');

const sym = Symbol('state');
const events = [];
const proto = {
  inherited() { return this[sym]; },
  get value() { events.push(this === box); return this.current; },
};
const box = Object.assign(Object.create(proto), { [sym]: 21, current: 2 });
box.ref = box;
box.child = { ref: box };
box.defer = setImmediate;
box.observe = () => {
  events.push([box.current, box.count, box.result]);
  box.current += 10;
};
const ctx = vm.createContext(box);
const script = new vm.Script(`
  var declared;
  var count = value;
  function advance() { count += 1; current = count; }
  let privateState = 2;
  this.Map = Map;
  Object.defineProperty(this, 'alias', { get() { return child.ref; } });
  this.result = this.inherited() * privateState;
  observe();
  defer(() => { advance(); observe(); result = current + count; });
  this
`);
const global = script.runInContext(ctx);
assert.equal(box, ctx);
assert.notEqual(global, ctx);
assert.equal(global.alias, global);
assert.equal(global.ref, global);
assert.equal(global.child.ref, ctx);
assert.equal('inherited' in global, false);
assert.equal(Object.hasOwn(global, 'value'), false);
assert.notEqual(box.Map, Map);
assert.equal(typeof box.Map, 'function');
assert.equal(typeof box.advance, 'function');
assert.equal(Object.hasOwn(box, 'privateState'), false);
assert.equal(Object.hasOwn(box, 'declared'), false);
assert.equal(Object.hasOwn(global, 'declared'), true);
assert.equal(Object.getOwnPropertyDescriptor(ctx, 'alias').configurable, false);
assert.equal(Reflect.preventExtensions(global), false);
const proxy = new Proxy({}, { preventExtensions() { return false; } });
for (const [method, message] of [
  ['seal', 'Cannot seal'],
  ['freeze', 'Cannot freeze'],
  ['preventExtensions', 'Cannot prevent extensions'],
]) {
  assert.throws(() => Object[method](global), { name: 'TypeError', message });
  assert.throws(() => Object[method](proxy), {
    name: 'TypeError', message: "'preventExtensions' on proxy: trap returned falsish",
  });
}

box.count = 8;
assert.equal(global.count, 8);
global.current = 9;
assert.equal(box.current, 9);
ctx.extra = 5;
assert.equal(global.extra, 5);
delete ctx.extra;
assert.equal('extra' in global, false);

setImmediate(() => {
  assert.deepEqual(events, [true, [2, 2, 42], [9, 9, 42]]);
  assert.equal(ctx.result, 28);
  assert.equal(Reflect.deleteProperty(global, 'count'), false);
  assert.equal(Object.hasOwn(ctx, 'count'), false);
  assert.equal(global.count, 9);
  assert.equal(vm.runInContext('privateState', ctx), 2);
  assert.throws(() => vm.runInContext('let alias', ctx), { name: 'SyntaxError' });
  console.log(JSON.stringify([events, ctx.result, global.count]));
});
