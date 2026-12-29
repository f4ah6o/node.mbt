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
const storage = new WeakMap();
const destroyQueue = [];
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
function drainDestroy() {
  // A destroy hook may close another resource in the same pass.
  while (destroyQueue.length) {
    for (const id of destroyQueue.splice(0)) emit('destroy', id);
  }
}
const nativeCheck = R.beginCheck;
if (nativeCheck) {
  // Destroy hooks run after I/O callbacks and all of their ticks and Promise
  // continuations. Insert one host check callback before the immediate batch
  // so jobs scheduled by a destroy hook get a normal microtask checkpoint.
  const immediate = R.immediate, hasRefs = R.hasRefs, delay = R.delay;
  let pending = false;
  R.hasRefs = () => destroyQueue.length !== 0 || hasRefs();
  R.delay = () => destroyQueue.length ? 0 : delay();
  R.beginCheck = () => {
    pending = destroyQueue.length !== 0;
    return nativeCheck() + (pending ? 1 : 0);
  };
  R.immediate = () => {
    if (!pending) return immediate();
    pending = false;
    drainDestroy();
  };
}
function scheduleDestroy(id) {
  if (!active.size) return;
  destroyQueue.push(id);
  if (!nativeCheck && destroyQueue.length === 1) rawEnqueue(drainDestroy);
}
// A promise may outlive its parent. Values here are IDs only, so they do
// not keep user promises or their captured stores alive. The engine retains
// a frame just while a continuation is pending or running.
const promiseIds = new WeakMap();
const collected = typeof FinalizationRegistry === 'function'
  ? new FinalizationRegistry(id => scheduleDestroy(id)) : undefined;
const INIT = 0, RESOLVE = 1, CAPTURE = 2, BEFORE = 3;
let onPromiseInit, onPromiseSettled;
function observePromise(event, resource, parent) {
  const context = current();
  if (event === CAPTURE) {
    const info = promiseIds.get(resource);
    if (info) return core.fork(context, resource, info.id, info.trigger);
    return core.id(context) === 0 ? context : core.fork(context,core.resource(initial),0,0);
  }
  if (event === INIT) onPromiseInit?.(resource);
  else if (event === RESOLVE) onPromiseSettled?.(resource);
  if (!active.size) return;
  if (event === INIT) {
    const trigger = promiseIds.get(parent)?.id ?? core.id(context);
    const id = core.nextId();
    promiseIds.set(resource,{id,trigger});
    collected?.register(resource,id);
    emit('init',id,'PROMISE',trigger,resource);
  } else if (event === RESOLVE) {
    const info = promiseIds.get(resource);
    if (info) emit('promiseResolve',info.id);
  } else if (resource) {
    let info = promiseIds.get(resource);
    if (!info) {
      // The promise may have been registered before the first hook was
      // enabled. Give its continuation an ID without replaying init.
      info = {id:core.nextId(),trigger:core.id(context)};
      promiseIds.set(resource,info);
      collected?.register(resource,info.id);
    }
    if (event === BEFORE && resource !== core.resource(context)) {
      frame(core.fork(context,resource,info.id,info.trigger));
    }
    emit(event === BEFORE ? 'before' : 'after',info.id);
  }
}
function syncHooks() { H.asyncObserver?.(observePromise, active.size !== 0 || !!onPromiseInit); }
R.observeDomainPromises = (init, settled) => {
  onPromiseInit = init;
  onPromiseSettled = settled;
  syncHooks();
};
syncHooks();
function createHook(callbacks) {
  if (!callbacks || typeof callbacks !== 'object') throw invalid('callbacks','object');
  const handlers = {};
  for (const key of ['init','before','after','destroy','promiseResolve']) {
    if (callbacks[key] !== undefined && typeof callbacks[key] !== 'function') {
      throw Object.assign(new TypeError('hook.' + key + ' must be a function'), {code:'ERR_ASYNC_CALLBACK'});
    }
    handlers[key] = callbacks[key];
  }
  return handlers.owner = {
    enable() { active.add(handlers); syncHooks(); return this; },
    disable() { active.delete(handlers); syncHooks(); return this; },
  };
}

// A synchronous operation can register work on behalf of a handle without
// entering that handle's context. The current resource and stores stay put.
let defaultTrigger;
R.withTriggerAsyncId = (id, fn, ...args) => {
  const previous = defaultTrigger;
  defaultTrigger = id;
  try { return fn(...args); }
  finally { defaultTrigger = previous; }
};
function resourceContext(resource, trigger) {
  const parent = current();
  return core.fork(parent, resource, core.nextId(), trigger ?? defaultTrigger ?? core.id(parent));
}
function makeResource(type, resource, options) {
  // A native worker callback can share the parent's trigger ID without
  // inheriting its local stores. init still runs in the registering frame.
  const context = options?.inheritStores === false
    ? core.fork(initial, resource, core.nextId(), options.triggerAsyncId ?? defaultTrigger ?? core.id(current()))
    : resourceContext(resource, options?.triggerAsyncId);
  options?.onId?.(core.id(context), core.trigger(context));
  if (active.size) emit('init', core.id(context), type, core.trigger(context), resource);
  return context;
}
// Restore only the stores for an unhandled rejection. When promise
// hooks allocated IDs, the promise itself is the current resource.
R.dispatchRejection = (reason, promise, id, context) => {
  const info = promiseIds.get(promise);
  const previous = frame(core.fork(context ?? initial, info ? promise : core.resource(initial),
    info?.id ?? 0, info?.trigger ?? 0));
  try { return R.rejection(reason, promise, id); }
  finally { frame(previous); }
};

// A native callback unwinds its JS scope before the host dispatches an
// uncaught exception. Keep the frame for that boundary only. A direct
// call to runInAsyncScope can throw back to its caller and is unrelated.
let unwinding;
const uncaught = R.uncaught;
R.uncaught = (error, origin) => {
  const pending = unwinding;
  unwinding = undefined;
  if (!pending || !Object.is(error, pending.error)) return uncaught(error, origin);
  const previous = frame(pending.context);
  try { return uncaught(error, origin); }
  finally { frame(previous); }
};

function useResource(context, fn, receiver, args, boundary = false, origin) {
  const previous = frame(context);
  const id = core.id(context);
  try {
    if (boundary) R.enterCallbackDomain?.();
    // A microtask scheduled before any hook was enabled has no async ID,
    // matching Node, which does not allocate a Microtask resource then.
    if (id && active.size) emit('before', id);
    try { return Reflect.apply(fn, receiver, args); }
    catch (error) {
      if (!boundary) throw error;
      if (R.handleDomainError?.(error) || R.handleReplError?.(error, origin)) return;
      unwinding = { error, context: current() };
      throw error;
    }
  } finally {
    try { if (id && active.size) emit('after', id); }
    finally { frame(previous); }
  }
}

// A native or protocol object can own an async ID without changing its
// prototype. The hook sees that object, just as executionAsyncResource does.
// Most wrappers have explicit close paths. A resource whose lifetime follows
// its JS owner may instead be collected after the underlying handle closes.
R.createAsyncResource = (type, owner, options) => {
  const context = makeResource(type, owner, options);
  const token = options?.autoDestroy && active.size && collected ? {} : null;
  if (token) collected.register(owner, core.id(context), token);
  let destroyed = false;
  return {
    asyncId() { return core.id(context); },
    triggerAsyncId() { return core.trigger(context); },
    enterScope() {
      const previous = frame(context);
      try {
        if (active.size) emit('before', core.id(context));
        return previous;
      } catch (error) {
        frame(previous);
        throw error;
      }
    },
    leaveScope(previous) {
      try { if (active.size) emit('after', core.id(context)); }
      finally { frame(previous); }
    },
    runInAsyncScope(fn, receiver, ...args) {
      return useResource(context, fn, receiver, args);
    },
    runInCallbackScope(fn, receiver, ...args) {
      return useResource(context, fn, receiver, args, true);
    },
    emitDestroy() {
      if (!destroyed) {
        destroyed = true;
        if (token) collected.unregister(token);
        scheduleDestroy(core.id(context));
      }
      return this;
    },
  };
};

let resourceFrame;
class AsyncResource {
  // The stored frame omits its owner. QuickJS processes weak references
  // before collecting cycles, so an owner cycle delays the destroy event
  // for an extra collection. Restore the owner only during execution.
  #context;
  static {
    resourceFrame = resource => {
      const context = resource.#context;
      return core.fork(context, resource, core.id(context), core.trigger(context));
    };
  }
  constructor(type, options = {}) {
    if (typeof type !== 'string') throw invalid('type','string');
    if (!type && active.size) {
      throw Object.assign(new TypeError('Invalid name for async resource'), {code:'ERR_ASYNC_TYPE'});
    }
    const trigger = typeof options === 'number' ? options : options.triggerAsyncId;
    if (trigger !== undefined && (!Number.isSafeInteger(trigger) || trigger < -1)) {
      throw Object.assign(new RangeError('Invalid triggerAsyncId value: ' + trigger), {code:'ERR_INVALID_ASYNC_ID'});
    }
    this.#context = resourceContext(undefined, trigger);
    if (active.size) {
      const id = core.id(this.#context);
      if (!options.requireManualDestroy) collected?.register(this, id, this);
      emit('init', id, type, core.trigger(this.#context), this);
    }
  }
  asyncId() { return core.id(this.#context); }
  triggerAsyncId() { return core.trigger(this.#context); }
  runInAsyncScope(fn, thisArg, ...args) {
    if (typeof fn !== 'function') throw invalid('fn','function');
    return useResource(resourceFrame(this), fn, thisArg, args);
  }
  emitDestroy() {
    collected?.unregister(this);
    scheduleDestroy(core.id(this.#context));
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
if (H.resourceScope) {
  const invoke = H.resourceScope(
    function (fn) {
      if (typeof fn !== 'function') throw invalid('fn','function');
      return resourceFrame(this);
    },
    function () { if (active.size) emit('before', core.id(this)); },
    function () { if (active.size) emit('after', core.id(this)); },
  );
  Object.defineProperty(invoke, 'name', { value:'runInAsyncScope', configurable:true });
  Object.defineProperty(invoke, 'length', { value:2, configurable:true });
  AsyncResource.prototype.runInAsyncScope = invoke;
}
class StorageScope {
  constructor(previous,slot) { this.previous = previous; this.slot = slot; }
  dispose() {
    if (own.call(this,'previous')) {
      // Node's RunScope captures the store value, not the frame that held
      // it. Other tasks may disable or replace that binding while the scope
      // is open, and disposal must still restore the captured value.
      frame(core.bind(current(), this.slot, this.previous));
      delete this.previous;
    }
  }
  [Symbol.dispose]() { this.dispose(); }
}
// The scheduler carries opaque MoonBit frames. Keep a single JS view per
// binding map, shared by resources which inherited those same bindings.
// A slot index must not keep unreferenced AsyncLocalStorage instances alive.
const owners = new Map();
const collectedSlots = new FinalizationRegistry(slot => owners.delete(slot));
const views = new WeakMap();
class AsyncContextFrame extends Map {
  static get enabled() { return R.asyncContextFrame !== false; }
  static current() {
    if (!this.enabled) return;
    const context = current(), stores = core.stores(context);
    if (views.has(stores)) return views.get(stores);
    let view;
    core.visit(context, (slot, value) => {
      const owner = owners.get(slot)?.deref();
      if (owner) (view ??= new AsyncContextFrame()).set(owner, value);
    });
    views.set(stores, view);
    return view;
  }
  static set(value) {
    if (!this.enabled) return;
    const previous = current();
    let next = core.fork(initial, core.resource(previous), core.id(previous), core.trigger(previous));
    if (value) {
      for (const [owner, item] of value) {
        const record = storage.get(owner);
        if (record) next = core.bind(next, record.slot, item);
      }
    }
    views.set(core.stores(next), value);
    frame(next);
  }
  static exchange(value) {
    const previous = this.current();
    this.set(value);
    return previous;
  }
  static disable(owner) { this.current()?.disable(owner); }
  disable(owner) {
    this.delete(owner);
    const record = storage.get(owner);
    if (record && this === AsyncContextFrame.current()) core.discard(current(), record.slot);
  }
}
R.contextFrame = AsyncContextFrame;
function enabledHooksExist() {
  if (active.size) return true;
  if (!AsyncContextFrame.enabled) {
    for (const owner of owners.values()) if (owner.deref()?.enabled) return true;
  }
  return false;
}
// Tick resources share their ID keys with internal/async_hooks. Timer
// handles expose their own distinct asyncId and triggerId symbols.
const tickId = Symbol('async_id_symbol');
const tickTrigger = Symbol('trigger_async_id_symbol');
const tickFrame = Symbol('kAsyncContextFrame');
R.internalAsyncHooks = {
  symbols: {
    async_id_symbol: tickId, trigger_async_id_symbol: tickTrigger,
    async_local_storage_context_symbol: R.timerSymbols.async_local_storage_context_symbol
  },
  executionAsyncId, triggerAsyncId, executionAsyncResource, enabledHooksExist,
};
// Capture the registering task rather than the one that later closes the
// stream. Leave ordinary callbacks alone when no hooks or stores are active.
R.bindStreamEnd = fn => {
  if (!enabledHooksExist() && !AsyncContextFrame.current()) return fn;
  const resource = new AsyncResource('STREAM_END_OF_STREAM');
  return function (...args) { return resource.runInAsyncScope(fn, this, ...args); };
};
R.legacyStoreSnapshot = () => {
  const context = current();
  let snapshot;
  for (const weak of owners.values()) {
    const owner = weak.deref();
    if (!owner?.enabled || !owner.kResourceStore) continue;
    const record = storage.get(owner);
    (snapshot ??= Object.create(null))[owner.kResourceStore] = core.read(context, record.slot, undefined);
  }
  return snapshot;
};
class AsyncLocalStorage {
  constructor(options = {}) {
    if (options === null || typeof options !== 'object') throw invalid('options','object');
    const slot = core.slot();
    storage.set(this, {slot, name:String(options.name ?? ''), fallback:options.defaultValue});
    owners.set(slot, new WeakRef(this));
    collectedSlots.register(this, slot);
    if (!AsyncContextFrame.enabled) {
      this.kResourceStore = Symbol('kResourceStore');
      this.enabled = true;
    }
  }
  get name() { return storage.get(this).name; }
  disable() {
    // Deleting the last store preserves an existing (now empty) frame.
    // Materialize it even if no earlier observer asked for current().
    if (AsyncContextFrame.enabled) AsyncContextFrame.current()?.delete(this);
    else this.enabled = false;
    core.discard(current(), storage.get(this).slot);
  }
  getStore() {
    const { slot, fallback } = storage.get(this);
    if (!AsyncContextFrame.enabled && !this.enabled) return fallback;
    return core.read(current(), slot, fallback);
  }
  enterWith(value) {
    if (!AsyncContextFrame.enabled) this.enabled = true;
    frame(core.bind(current(), storage.get(this).slot, value));
  }
  run(value, fn, ...args) {
    const slot = storage.get(this).slot;
    const previous = AsyncContextFrame.enabled ? this.getStore() : core.read(current(), slot, undefined);
    if (!AsyncContextFrame.enabled) this.enabled = true;
    // Node skips entering a frame when the value is already active. This
    // is observable: disable() or enterWith() inside the callback then
    // affects the caller's frame (and sibling tasks sharing it).
    if (Object.is(previous, value)) return Reflect.apply(fn, null, args);
    frame(core.bind(current(), slot, value));
    try { return Reflect.apply(fn, null, args); }
    // Restore the value captured at entry, not the entry frame: a bound
    // callback invoked during run() can disable or replace that frame's
    // binding while the nested scope is still active.
    finally { frame(core.bind(current(), slot, previous)); }
  }
  exit(fn, ...args) { return this.run(undefined, fn, ...args); }
  withScope(value) {
    const previous = this.getStore();
    this.enterWith(value);
    return new StorageScope(previous,storage.get(this).slot);
  }
  static bind(fn) { return AsyncResource.bind(fn); }
  static snapshot() {
    const resource = new AsyncResource('bound-anonymous-fn');
    return function (fn, ...args) { return resource.runInAsyncScope(fn, this, ...args); };
  }
}

// Request wrappers (e.g. DNS) are also observable through async_hooks.
// Consume the association at dispatch so an owner can retain its callback
// without forming a cycle through the engine's weak map.
R.asyncOwners = new WeakMap();
R.asyncOwnerOptions = new WeakMap();
function capture(fn, type, persistent = false) {
  const resource = R.asyncOwners.get(fn) ?? { callback:fn };
  R.asyncOwners.delete(fn);
  const options = R.asyncOwnerOptions.get(resource);
  if (options) R.asyncOwnerOptions.delete(resource);
  const context = makeResource(type, resource, options);
  return function (...args) {
    try { return useResource(context, fn, this, args,true); }
    finally {
      if (!persistent || args[0] === 'close') scheduleDestroy(core.id(context));
    }
  };
}
class TickObject {
  constructor(callback, args) {
    this.callback = callback;
    this.args = args?.length ? args : undefined;
  }
}
if (rawEnqueue) R.enqueue = (callback, args) => {
  const tick = new TickObject(callback, args);
  const context = makeResource('TickObject', tick, {
    onId(id, trigger) {
      tick[tickId] = id;
      tick[tickTrigger] = trigger;
      tick[tickFrame] = AsyncContextFrame.current();
    }
  });
  rawEnqueue(() => {
    try { return useResource(context, tick.callback, undefined, tick.args ?? [], true); }
    finally { scheduleDestroy(core.id(context)); }
  });
};
if (H.microtask) {
  globalThis.queueMicrotask = function queueMicrotask(callback) {
    if (typeof callback !== 'function') throw invalid('callback','function');
    const context = active.size ? makeResource('Microtask',{}) :
      core.fork(current(),core.resource(initial),0,0);
    H.microtask(() => {
      try { useResource(context, callback, undefined, [], true, 'microtask'); }
      finally { if (core.id(context)) scheduleDestroy(core.id(context)); }
    });
  };
}
if (R.schedule) {
  const schedule = R.schedule, cancel = R.cancel;
  const timers = new Map(), contexts = new WeakMap();
  function release(context) {
    const handle = core.resource(context);
    if (timers.get(R.timerTask(handle)) === context) return; // refreshed or repeated
    if (contexts.delete(handle)) scheduleDestroy(core.id(context));
  }
  R.schedule = (fn, deadline, referenced, handle) => {
    const type = deadline < 0 ? 'Immediate' : 'Timeout';
    if (!handle) return schedule(capture(fn,type),deadline,referenced);
    const context = contexts.get(handle) || makeResource(type, handle, {
      onId(id, trigger) { R.timerIds(handle, id, trigger); },
    });
    contexts.set(handle,context);
    const id = schedule(() => {
      timers.delete(id);
      try { return useResource(context,fn,undefined,[],true); }
      finally { release(context); }
    },deadline,referenced);
    timers.set(id,context);
    return id;
  };
  R.cancel = id => {
    const context = timers.get(id);
    const result = cancel(id);
    if (context) {
      timers.delete(id);
      // refresh() immediately schedules the same handle again.
      rawEnqueue(() => release(context));
    }
    return result;
  };
}

// A codec owns one asynchronous resource. Different callers can enqueue
// writes, but every libuv completion re-enters its creation context. Do not
// retain the handle in the WeakMap value when an unclosed codec is collected.
if (H.zlibOpen && H.zlibStep && H.zlibClose) {
  const contexts = new WeakMap();
  const open = H.zlibOpen, step = H.zlibStep, close = H.zlibClose;
  H.zlibOpen = function (...args) {
    const handle = open(...args);
    const context = makeResource('ZLIB', handle);
    const id = core.id(context);
    contexts.set(handle, core.fork(context, undefined, id, core.trigger(context)));
    if (active.size) collected?.register(handle, id);
    return handle;
  };
  H.zlibStep = function (handle, input, flush, size, callback) {
    const saved = contexts.get(handle);
    if (!saved || typeof callback !== 'function') return step(handle, input, flush, size, callback);
    const context = core.fork(saved, handle, core.id(saved), core.trigger(saved));
    return step(handle, input, flush, size, function (...args) {
      return useResource(context, callback, this, args,true);
    });
  };
  // A synchronous codec only re-enters its async scope for a native
  // compression error. Ordinary validation remains on the calling frame.
  R.zlibSyncError = (handle, callback) => {
    const saved = contexts.get(handle);
    if (!saved) return callback();
    const context = core.fork(saved, handle, core.id(saved), core.trigger(saved));
    return useResource(context, callback, handle, []);
  };
  H.zlibClose = function (handle) {
    contexts.delete(handle);
    return close(handle);
  };
}
// These are host registration functions, not completion dispatch sites. A
// server/watch callback may be invoked repeatedly in its captured context.
// Promise requests share the native submission path, with a distinct
// async_hooks provider captured before wrapping the callback variant.
if (H.fsAsync) {
  R.fsDispatch = H.fsAsync;
  H.fsPromise = H.fsAsync;
}
if (H.fsWatch) R.fsWatchDispatch = H.fsWatch;
// Network listeners and clients can share the same host entry point but
// belong to different providers. net owns resources on these direct calls.
R.netDispatch = Object.create(null);
for (const [name, index, type, persistent] of [
  ['fsAsync', 1, 'FSREQCALLBACK'],
  ['fsPromise', 1, 'FSREQPROMISE'],
  ['fsWatch', 1, 'FSEVENTWRAP', true],
  ['lookup', 3, 'GETADDRINFOREQWRAP'],
  ['lookupService', 2, 'GETNAMEINFOREQWRAP'],
  ['udpOpen', 0, 'UDPWRAP', true],
  ['udpSend', 4, 'UDPSENDWRAP'],
  ['tcpOpen', 0, 'TCPWRAP', true],
  ['tcpAttach', 1, 'TCPWRAP', true],
  ['tcpWrite', 2, 'WRITEWRAP'],
  ['tcpShutdown', 1, 'SHUTDOWNWRAP'],
]) {
  const original = H[name];
  if (!original) continue;
  if (name.startsWith('tcp') || name.startsWith('udp')) R.netDispatch[name] = original;
  H[name] = function (...args) {
    if (typeof args[index] === 'function') args[index] = capture(args[index], type, persistent);
    return original.apply(this, args);
  };
}
R.captureAsync = capture;
// The public numeric provider registry for Linux v26.15.0. Only providers
// backed by a registered operation above or by an individual module emit
// lifecycle notifications.
const providerNames = [
  'NONE','DIRHANDLE','DNSCHANNEL','ELDHISTOGRAM','FILEHANDLE','FILEHANDLECLOSEREQ',
  'BLOBREADER','FSEVENTWRAP','FSREQCALLBACK','FSREQPROMISE','GETADDRINFOREQWRAP',
  'GETNAMEINFOREQWRAP','HEAPSNAPSHOT','HTTP2SESSION','HTTP2STREAM','HTTP2PING',
  'HTTP2SETTINGS','HTTPINCOMINGMESSAGE','HTTPCLIENTREQUEST','LOCKS','DTLS_ENDPOINT',
  'DTLS_SESSION','JSSTREAM','MESSAGEPORT','PIPECONNECTWRAP','PIPESERVERWRAP',
  'PIPEWRAP','PROCESSWRAP','PROMISE','QUERYWRAP','QUIC_ENDPOINT','QUIC_LOGSTREAM',
  'QUIC_SESSION','QUIC_STREAM','QUIC_UDP','SHUTDOWNWRAP','SIGNALWRAP','STATWATCHER',
  'STREAMPIPE','TCPCONNECTWRAP','TCPSERVERWRAP','TCPWRAP','TTYWRAP','UDPSENDWRAP',
  'UDPWRAP','SIGINTWATCHDOG','WORKER','WORKERCPUPROFILE','WORKERCPUUSAGE',
  'WORKERHEAPPROFILE','WORKERHEAPSNAPSHOT','WORKERHEAPSTATISTICS','WRITEWRAP','ZLIB',
  'CHECKPRIMEREQUEST','PBKDF2REQUEST','KEYPAIRGENREQUEST','KEYGENREQUEST',
  'KEYEXPORTREQUEST','ARGON2REQUEST','CIPHERREQUEST','DERIVEBITSREQUEST',
  'HASHREQUEST','RANDOMBYTESREQUEST','RANDOMPRIMEREQUEST','SCRYPTREQUEST',
  'SIGNREQUEST','TLSWRAP','VERIFYREQUEST',
];
const providers = Object.create(null);
for (const [id, name] of providerNames.entries()) providers[name] = id;
R.builtins.async_hooks = {
  AsyncLocalStorage, AsyncResource, createHook,
  executionAsyncId, executionAsyncResource, triggerAsyncId,
  asyncWrapProviders: Object.freeze(providers),
};
