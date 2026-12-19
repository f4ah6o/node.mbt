// Async context is an opaque MoonBit frame. QuickJS stores it on each
// Promise reaction (including internal await continuations) and job. Native
// handles capture the same frame at registration, before libuv can complete.
const core = R.asyncCore;
const initial = core.root({});
let localFrame = initial;
const frame = H.asyncFrame || function (next) {
  const previous = localFrame;
  if (arguments.length) localFrame = next;
  return previous;
};
frame(initial);
const rawEnqueue = R.enqueue;
const active = new Set();
const resources = new WeakMap();
const storage = new WeakMap();
const destroyQueue = new Set();
const own = Object.prototype.hasOwnProperty;
const invalid = (name, type) => Object.assign(
  new TypeError('The "' + name + '" argument must be of type ' + type),
  { code:'ERR_INVALID_ARG_TYPE' }
);
function current() { return frame() ?? initial; }
function executionAsyncId() { return core.id(current()); }
function triggerAsyncId() { return core.trigger(current()); }
function executionAsyncResource() { return core.resource(current()); }

function emit(name, ...args) {
  for (const hook of [...active]) hook[name]?.apply(hook.owner, args);
}
function scheduleDestroy(id) {
  if (!active.size || destroyQueue.has(id)) return;
  destroyQueue.add(id);
  if (destroyQueue.size === 1) rawEnqueue(() => {
    const ids = [...destroyQueue];
    destroyQueue.clear();
    for (const id of ids) emit('destroy', id);
  });
}
function createHook(callbacks) {
  if (!callbacks || typeof callbacks !== 'object') throw invalid('callbacks','object');
  const handlers = {};
  for (const key of ['init','before','after','destroy','promiseResolve']) {
    if (callbacks[key] !== undefined && typeof callbacks[key] !== 'function') {
      throw Object.assign(new TypeError('The hook ' + key + ' must be a function'), {code:'ERR_ASYNC_CALLBACK'});
    }
    handlers[key] = callbacks[key];
  }
  return handlers.owner = {
    enable() { active.add(handlers); return this; },
    disable() { active.delete(handlers); return this; },
  };
}

function makeResource(type, resource, trigger, manual = false) {
  const parent = current();
  const id = core.nextId();
  const from = trigger ?? core.id(parent);
  const context = core.fork(parent, resource, id, from);
  if (manual) resources.set(resource, { context, destroyed:false });
  if (active.size) emit('init', id, type, from, resource);
  return context;
}
function useResource(context, fn, receiver, args) {
  const previous = frame(context);
  const id = core.id(context);
  try {
    if (active.size) emit('before', id);
    return Reflect.apply(fn, receiver, args);
  } finally {
    try { if (active.size) emit('after', id); }
    finally { frame(previous); }
  }
}

class AsyncResource {
  constructor(type, options = {}) {
    if (typeof type !== 'string') throw invalid('type','string');
    if (!type && active.size) {
      throw Object.assign(new TypeError('Invalid name for async resource'), {code:'ERR_ASYNC_TYPE'});
    }
    const trigger = typeof options === 'number' ? options : options.triggerAsyncId;
    if (trigger !== undefined && (!Number.isSafeInteger(trigger) || trigger < -1)) {
      throw Object.assign(new RangeError('Invalid triggerAsyncId value: ' + trigger), {code:'ERR_INVALID_ASYNC_ID'});
    }
    makeResource(type, this, trigger, true);
  }
  asyncId() { return core.id(resources.get(this).context); }
  triggerAsyncId() { return core.trigger(resources.get(this).context); }
  runInAsyncScope(fn, thisArg, ...args) {
    if (typeof fn !== 'function') throw invalid('fn','function');
    return useResource(resources.get(this).context, fn, thisArg, args);
  }
  emitDestroy() {
    const state = resources.get(this);
    if (!state.destroyed) { state.destroyed = true; scheduleDestroy(core.id(state.context)); }
    return this;
  }
  bind(fn, thisArg) {
    if (typeof fn !== 'function') throw invalid('fn','function');
    const resource = this;
    const explicit = arguments.length > 1;
    function bound(...args) {
      return resource.runInAsyncScope(fn, explicit ? thisArg : this, ...args);
    }
    Object.defineProperties(bound, {
      length: { value:fn.length, configurable:true },
      asyncResource: { value:this, configurable:true },
    });
    return bound;
  }
  static bind(fn, type = fn?.name || 'bound-anonymous-fn', thisArg) {
    const resource = new AsyncResource(type);
    return arguments.length > 2 ? resource.bind(fn, thisArg) : resource.bind(fn);
  }
}
class StorageScope {
  constructor(previous,slot) { this.previous = previous; this.slot = slot; }
  dispose() {
    if (own.call(this,'previous')) {
      frame(core.restore(current(),this.previous,this.slot));
      delete this.previous;
    }
  }
  [Symbol.dispose]() { this.dispose(); }
}
class AsyncLocalStorage {
  constructor(options = {}) {
    if (options === null || typeof options !== 'object') throw invalid('options','object');
    storage.set(this, {slot:core.slot(), name:String(options.name ?? ''), fallback:options.defaultValue});
  }
  get name() { return storage.get(this).name; }
  disable() { core.discard(current(), storage.get(this).slot); }
  getStore() {
    const { slot, fallback } = storage.get(this);
    return core.read(current(), slot, fallback);
  }
  enterWith(value) { frame(core.bind(current(), storage.get(this).slot, value)); }
  run(value, fn, ...args) {
    const slot = storage.get(this).slot;
    const previous = current();
    frame(core.bind(previous, slot, value));
    try { return Reflect.apply(fn, null, args); }
    finally { frame(core.restore(current(),previous,slot)); }
  }
  exit(fn, ...args) { return this.run(undefined, fn, ...args); }
  withScope(value) {
    const previous = current();
    this.enterWith(value);
    return new StorageScope(previous,storage.get(this).slot);
  }
  static bind(fn) { return AsyncResource.bind(fn); }
  static snapshot() {
    const resource = new AsyncResource('bound-anonymous-fn');
    return function (fn, ...args) { return resource.runInAsyncScope(fn, this, ...args); };
  }
}

function capture(fn, type, persistent = false) {
  const resource = { callback:fn };
  const context = makeResource(type, resource);
  return function (...args) {
    try { return useResource(context, fn, this, args); }
    finally {
      if (!persistent || args[0] === 'close') scheduleDestroy(core.id(context));
    }
  };
}
if (rawEnqueue) R.enqueue = fn => rawEnqueue(capture(fn, 'TickObject'));
if (R.schedule) {
  const schedule = R.schedule;
  R.schedule = (fn, deadline, referenced) =>
    schedule(capture(fn, deadline < 0 ? 'Immediate' : 'Timeout'), deadline, referenced);
}
// These are host registration functions, not completion dispatch sites. A
// server/watch callback may be invoked repeatedly in its captured context.
for (const [name, index, type, persistent] of [
  ['fsAsync', 1, 'FSREQCALLBACK'],
  ['fsWatch', 1, 'FSEVENTWRAP', true],
  ['lookup', 3, 'GETADDRINFOREQWRAP'],
  ['lookupService', 2, 'GETNAMEINFOREQWRAP'],
  ['tcpOpen', 0, 'TCPWRAP', true],
  ['tcpAttach', 1, 'TCPWRAP', true],
  ['tcpWrite', 2, 'WRITEWRAP'],
  ['tcpShutdown', 1, 'SHUTDOWNWRAP'],
]) {
  const original = H[name];
  if (!original) continue;
  H[name] = function (...args) {
    if (typeof args[index] === 'function') args[index] = capture(args[index], type, persistent);
    return original.apply(this, args);
  };
}
R.captureAsync = capture;
R.builtins.async_hooks = {
  AsyncLocalStorage, AsyncResource, createHook,
  executionAsyncId, executionAsyncResource, triggerAsyncId,
  asyncWrapProviders: Object.freeze({
    NONE:0, FSEVENTWRAP:7, FSREQCALLBACK:8, FSREQPROMISE:9,
    GETADDRINFOREQWRAP:10, GETNAMEINFOREQWRAP:11, MESSAGEPORT:23, PROMISE:28,
    SHUTDOWNWRAP:35, TCPCONNECTWRAP:39, TCPSERVERWRAP:40, TCPWRAP:41,
    WORKER:46, WRITEWRAP:52, TLSWRAP:67,
  }),
};
