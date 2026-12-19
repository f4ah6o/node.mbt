'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const events = [];
const resource = id => ({
  id,
  get [Symbol.dispose]() {
    events.push('get:' + id);
    return function cleanup() { events.push('close:' + this.id); };
  },
});
function returns() {
  using first = resource('a'), second = resource('b');
  Object.defineProperty(first, Symbol.dispose, {value(){events.push('wrong');}});
  events.push('body');
  return first.id + second.id;
}
events.push(returns());
for (let i=0; i<3; i++) {
  using each = resource('loop ' + i);
  if (i === 0) continue;
  if (i === 1) break;
  events.push('unreachable');
}
try {
  using outer = resource('outer');
  using inner = { [Symbol.dispose]() { throw new Error('cleanup'); } };
  throw new Error('body');
} catch (err) {
  events.push([err.name,err instanceof SuppressedError,err instanceof Error,
    err.error?.message,err.suppressed?.message,Object.keys(err)]);
}
try {
  using one = resource('ok'), two = 3;
} catch (err) { events.push(err.name); }
{
  using empty = null;
  using other = undefined;
  const store = new AsyncLocalStorage({defaultValue:'outside'});
  {
    using scope = store.withScope('inner');
    events.push(store.getStore());
  }
  events.push(store.getStore());
}
function using(value) { return value + 1; }
events.push(using(42));
console.log(JSON.stringify(events));
console.log('complete');
