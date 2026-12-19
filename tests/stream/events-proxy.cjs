const { getEventListeners, listenerCount, getMaxListeners, setMaxListeners } = require('node:events');
const assert = require('node:assert/strict');
for (const target of [new EventTarget(), new AbortController().signal]) {
  const proxy = new Proxy(target, {});
  function listener(event) {
    console.log('event', event.target === this, event.currentTarget === this, this === target);
  }
  proxy.addEventListener('x', listener);
  target.addEventListener('x', listener);
  proxy.addEventListener('once', listener, { once: true });
  assert.deepEqual(getEventListeners(target, 'x'), [listener]);
  assert.equal(listenerCount(proxy, 'x'), 1);
  setMaxListeners(17, proxy);
  assert.equal(getMaxListeners(target), 17);
  proxy.dispatchEvent(new Event('x'));
  target.dispatchEvent(new Event('once'));
  proxy.removeEventListener('x', listener);
  assert.equal(listenerCount(target, 'x'), 0);
  assert.deepEqual(getEventListeners(proxy, 'once'), []);
}
function immutable(value) {
  if (value === null || typeof value !== 'object') return value;
  return new Proxy(value, {
    get(object, key, receiver) { return immutable(Reflect.get(object, key, receiver)); },
    set() { throw Error('attempted to write a read-only option'); },
  });
}
const ctrl = new AbortController();
const options = immutable({ signal: ctrl.signal });
console.log('open', options.signal.aborted, options.signal.reason);
ctrl.abort('cancelled');
console.log('closed', options.signal.aborted, options.signal.reason);
assert.throws(() => AbortSignal.any([new Proxy(ctrl.signal, {})]), { code:'ERR_INVALID_ARG_TYPE' });
