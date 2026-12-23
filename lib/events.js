// Keep callback identity, error objects and symbol keys inside this JS context.
// The MoonBit listener table controls dispatch, ordering and removal.
const core = R.eventsCore;
for (const name of ['dispose', 'asyncDispose']) {
  if (!Symbol[name]) Object.defineProperty(Symbol, name, { value: Symbol('Symbol.' + name) });
}
const capture = Symbol('kCapture');
const errorMonitor = Symbol('events.errorMonitor');
const captureRejectionSymbol = Symbol.for('nodejs.rejection');
let defaultMax = 10;

function received(value) {
  if (value == null) return String(value);
  if (typeof value === 'object') return 'an instance of ' + (value.constructor?.name || 'Object');
  if (typeof value === 'function') return 'function ' + value.name;
  const repr = typeof value === 'string' ? "'" + value + "'" : String(value);
  return 'type ' + typeof value + ' (' + repr + ')';
}

function invalid(name, expected, value) {
  const key = name.includes('.') ? 'property' : 'argument';
  const err = new TypeError('The "' + name + '" ' + key + ' must be ' + expected + '. Received ' + received(value));
  err.code = 'ERR_INVALID_ARG_TYPE';
  throw err;
}

function checkListener(listener) {
  if (typeof listener !== 'function') invalid('listener', 'of type function', listener);
}

function checkLimit(n, name) {
  if (typeof n !== 'number') invalid(name, 'of type number', n);
  if (!(n >= 0)) {
    const err = new RangeError('The value of "' + name + '" is out of range. It must be >= 0. Received ' + n);
    err.code = 'ERR_OUT_OF_RANGE';
    throw err;
  }
  return n;
}

function EventEmitter(options) {
  EventEmitter.init.call(this, options);
}
// A legacy subclass may inherit the prototype without running init().
Object.defineProperty(EventEmitter.prototype, capture, { value:false, writable:true });

EventEmitter.init = function init(options) {
  if (!Object.hasOwn(this, '_events') || !this._events) {
    this._events = Object.create(null);
    this._eventsCount = 0;
  }
  this._maxListeners = this._maxListeners || undefined;
  const flag = options?.captureRejections;
  if (flag != null && typeof flag !== 'boolean') {
    invalid('options.captureRejections', 'of type boolean', flag);
  }
  this[capture] = flag || EventEmitter.prototype[capture];
  if (EventEmitter.usingDomains) R.linkEmitterDomain?.(this);
};

function warn(emitter, type, list) {
  const max = emitter._maxListeners ?? defaultMax;
  if (max > 0 && list.length > max) {
    list.warned = true;
    const err = new Error(
      'Possible EventEmitter memory leak detected. ' + list.length + ' ' + String(type) +
      ' listeners added to [' + (emitter.constructor?.name || 'EventEmitter') + ']. MaxListeners is ' +
      max + '. Use emitter.setMaxListeners() to increase limit'
    );
    Object.assign(err, { name: 'MaxListenersExceededWarning', emitter, type, count: list.length });
    if (globalThis.process?.emitWarning) process.emitWarning(err);
    else console.warn(err.message);
  }
}

function unhandled(value) {
  if (value instanceof Error) throw value;
  const display = R.builtins.util?.inspect || (v => typeof v === 'string' ? "'" + v + "'" : String(v));
  let description;
  try { description = display(value); }
  catch { description = String(value); }
  const error = new Error('Unhandled error. (' + description + ')');
  error.code = 'ERR_UNHANDLED_ERROR';
  error.context = value;
  throw error;
}

function dispatch(emitter, listener, type, args) {
  const result = Reflect.apply(listener, emitter, args);
  if (result == null || !emitter[capture]) return;
  try {
    const then = result.then;
    if (typeof then !== 'function') return;
    then.call(result, undefined, err => {
      process.nextTick(() => {
        const handle = emitter[captureRejectionSymbol];
        if (typeof handle === 'function') {
          handle.call(emitter, err, type, ...args);
        } else {
          const enabled = emitter[capture];
          emitter[capture] = false;
          try { emitter.emit('error', err); }
          finally { emitter[capture] = enabled; }
        }
      });
    });
  } catch (err) {
    emitter.emit('error', err);
  }
}

function addListener(type, listener) {
  checkListener(listener);
  core.add(this, type, listener, false, warn);
  return this;
}

function removeListener(type, listener) {
  checkListener(listener);
  core.remove(this, type, listener);
  return this;
}

function wrapOnce(emitter, type, listener) {
  checkListener(listener);
  let emitted = false;
  function wrapper(...args) {
    if (emitted) return;
    emitted = true;
    emitter.removeListener(type, wrapper);
    return Reflect.apply(listener, emitter, args);
  }
  wrapper.listener = listener;
  return wrapper;
}

Object.assign(EventEmitter.prototype, {
  _events: undefined,
  _eventsCount: 0,
  _maxListeners: undefined,
  setMaxListeners(n) {
    this._maxListeners = checkLimit(n, 'setMaxListeners');
    return this;
  },
  getMaxListeners() { return this._maxListeners ?? defaultMax; },
  emit(type, ...args) {
    if (type === 'error' && this._events?.[errorMonitor]) this.emit(errorMonitor, ...args);
    if (EventEmitter.usingDomains && this.domain && this !== process && R.emitInDomain) {
      return R.emitInDomain(this, type, args, () => core.emit(this, type, args, dispatch, unhandled));
    }
    return core.emit(this, type, args, dispatch, unhandled);
  },
  addListener,
  on: addListener,
  prependListener(type, listener) {
    checkListener(listener);
    core.add(this, type, listener, true, warn);
    return this;
  },
  once(type, listener) { return this.on(type, wrapOnce(this, type, listener)); },
  prependOnceListener(type, listener) {
    return this.prependListener(type, wrapOnce(this, type, listener));
  },
  removeListener,
  off: removeListener,
  removeAllListeners(type) {
    core.clear(this, type, arguments.length === 0);
    return this;
  },
  listeners(type) { return core.list(this, type).map(fn => fn.listener || fn); },
  rawListeners(type) { return core.list(this, type).slice(); },
  listenerCount(type, listener) {
    const list = core.list(this, type);
    if (listener == null) return list.length;
    let n = 0;
    for (const fn of list) if (fn === listener || fn.listener === listener) n++;
    return n;
  },
  eventNames() { return core.keys(this); },
});

Object.defineProperties(EventEmitter, {
  defaultMaxListeners: {
    enumerable: true,
    get: () => defaultMax,
    set(n) { defaultMax = checkLimit(n, 'defaultMaxListeners'); },
  },
  captureRejections: {
    enumerable: true,
    get: () => EventEmitter.prototype[capture],
    set(flag) {
      if (typeof flag !== 'boolean') invalid('EventEmitter.captureRejections', 'of type boolean', flag);
      EventEmitter.prototype[capture] = flag;
    },
  },
});

function abortError(signal) {
  const err = new Error('The operation was aborted', { cause: signal.reason });
  err.code = 'ABORT_ERR';
  err.name = 'AbortError';
  return err;
}

function checkSignal(signal) {
  if (signal !== undefined && (!signal || typeof signal.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function')) {
    invalid('options.signal', 'an instance of AbortSignal', signal);
  }
}

function checkOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options))
    invalid('options', 'of type object', options);
}

function subscribe(target, name, listener, options) {
  if (typeof target?.on === 'function') {
    target.on(name, listener);
    return () => target.removeListener(name, listener);
  }
  if (typeof target?.addEventListener === 'function') {
    target.addEventListener(name, listener, options);
    return () => target.removeEventListener(name, listener, options);
  }
  invalid('emitter', 'an instance of EventEmitter', target);
}

function once(target, name, options = {}) {
  return new Promise((resolve, reject) => {
    checkOptions(options);
    const signal = options.signal;
    checkSignal(signal);
    if (signal?.aborted) throw abortError(signal);
    const cleanup = [];
    function finish(fn, value) {
      for (const off of cleanup.splice(0)) off();
      fn(value);
    }
    cleanup.push(subscribe(target, name, (...args) => finish(resolve, args), { once: true }));
    if (name !== 'error' && typeof target?.on === 'function') {
      cleanup.push(subscribe(target, 'error', err => finish(reject, err), { once: true }));
    }
    if (signal) {
      const abort = addAbortListener(signal, () => finish(reject, abortError(signal)));
      cleanup.push(() => abort[disposal]());
    }
  });
}

// Each pending next() owns a separate promise. Buffered events remain available
// after close, and errors are delivered to one consumer before completion.
function on(target, name, options = {}) {
  checkOptions(options);
  const { signal, close = [] } = options;
  checkSignal(signal);
  if (signal?.aborted) throw abortError(signal);
  const high = options.highWaterMark ?? options.highWatermark ?? Number.MAX_SAFE_INTEGER;
  const low = options.lowWaterMark ?? options.lowWatermark ?? 1;
  for (const [option, value] of [['highWaterMark',high], ['lowWaterMark',low]]) {
    if (typeof value !== 'number') invalid('options.' + option, 'of type number', value);
    if (!Number.isSafeInteger(value) || value < 1) {
      const err = new RangeError('The value of "options.' + option + '" is out of range. Received ' + value);
      err.code = 'ERR_OUT_OF_RANGE';
      throw err;
    }
  }
  const queue = R.streamCore.webQueue(high);
  const waiters = R.streamCore.webQueue(Infinity);
  const cleanup = [];
  let ended = false, paused = false, failure;
  const done = { value: undefined, done: true };
  function finish(err) {
    if (ended) return;
    ended = true;
    for (const off of cleanup.splice(0)) off();
    if (err) {
      if (waiters.count()) waiters.take(0).reject(err);
      else failure = err;
    }
    while (waiters.count()) waiters.take(0).resolve(done);
  }
  cleanup.push(subscribe(target, name, (...args) => {
    if (ended) return;
    const item = { value: args, done: false };
    if (waiters.count()) waiters.take(0).resolve(item);
    else {
      queue.put(item, 1);
      if (!paused && queue.desired() < 0) {
        paused = true;
        target.pause();
      }
    }
  }));
  if (name !== 'error' && typeof target?.on === 'function') {
    cleanup.push(subscribe(target, 'error', finish));
  }
  for (const key of close) cleanup.push(subscribe(target, key, () => finish()));
  if (signal) {
    const abort = addAbortListener(signal, () => finish(abortError(signal)));
    cleanup.push(() => abort[disposal]());
  }
  return {
    [Symbol.asyncIterator]() { return this; },
    async [Symbol.asyncDispose]() { await this.return(); },
    [Symbol.for('nodejs.watermarkData')]: {
      get size() { return queue.count(); },
      get low() { return low; },
      get high() { return high; },
      get isPaused() { return paused; },
    },
    next() {
      if (queue.count()) {
        const item = queue.take(0);
        // Buffered data can outlive its emitter (notably a closed readline
        // interface). Draining it must not restart the finished producer.
        if (paused && !ended && queue.count() < low) {
          paused = false;
          target.resume();
        }
        return Promise.resolve(item);
      }
      if (failure) {
        const err = failure;
        failure = undefined;
        return Promise.reject(err);
      }
      if (ended) return Promise.resolve(done);
      return new Promise((resolve, reject) => waiters.put({ resolve, reject }, 1));
    },
    return() { finish(); return Promise.resolve(done); },
    throw(err) {
      if (!(err instanceof Error)) invalid('EventEmitter.AsyncIterator', 'an instance of Error', err);
      finish(err);
    },
  };
}

const disposal = Symbol.dispose;
// A transparent proxy and its target must address the same listener table.
// Use the table as the key for auxiliary state, independent of the receiver.
const targetEvents = Symbol('kEvents');
const targetMax = new WeakMap();
const targetKey = target => target?.[targetEvents] ?? target;
const uninterruptible = Symbol('uninterruptible');
let setAbortEvent;
function addAbortListener(signal, listener) {
  checkListener(listener);
  if (!signal || typeof signal.addEventListener !== 'function') {
    invalid('signal', 'an instance of AbortSignal', signal);
  }
  if (signal.aborted) {
    let disposed = false;
    queueMicrotask(() => {
      if (disposed) return;
      const event = new Event('abort', { [trusted]: true });
      setAbortEvent?.(event, signal, true);
      try { listener(event); }
      finally { setAbortEvent?.(event, signal, false); }
    });
    return { [disposal]() { disposed = true; } };
  }
  signal.addEventListener('abort', listener, { once: true, [uninterruptible]: true });
  return { [disposal]() { signal.removeEventListener('abort', listener); } };
}

Object.assign(EventEmitter, {
  EventEmitter, errorMonitor, captureRejectionSymbol, usingDomains: false,
  once, on, addAbortListener,
  listenerCount(emitter, name) {
    if (typeof emitter?.listenerCount === 'function') return emitter.listenerCount(name);
    const table = emitter?.[targetEvents];
    if (table) return table.get(String(name))?.length ?? 0;
    if (emitter instanceof EventEmitter) return EventEmitter.prototype.listenerCount.call(emitter, name);
    invalid('emitter', 'an instance of EventEmitter or EventTarget', emitter);
  },
  getEventListeners(target, name) {
    if (typeof target?.listeners === 'function') return target.listeners(name);
    const table = target?.[targetEvents];
    if (table) {
      return (table.get(String(name)) || []).map(entry => entry.fn);
    }
    invalid('emitter', 'an instance of EventEmitter or EventTarget', target);
  },
  getMaxListeners(target) {
    if (typeof target?.getMaxListeners === 'function') return target.getMaxListeners();
    if (target && typeof target.addEventListener === 'function') return targetMax.get(targetKey(target)) ?? defaultMax;
    invalid('emitter', 'an instance of EventEmitter or EventTarget', target);
  },
  setMaxListeners(n = defaultMax, ...emitters) {
    checkLimit(n, 'setMaxListeners');
    if (!emitters.length) defaultMax = n;
    for (const target of emitters) {
      if (typeof target?.setMaxListeners === 'function') target.setMaxListeners(n);
      else if (target && typeof target.addEventListener === 'function') targetMax.set(targetKey(target), n);
      else invalid('eventTargets', 'an instance of EventEmitter or EventTarget', target);
    }
  },
});

let emitterResource;
class EventEmitterAsyncResource extends EventEmitter {
  #asyncResource;
  static {
    emitterResource = emitter => {
      if (!(#asyncResource in emitter)) {
        throw new TypeError('Cannot read private member #asyncResource from an object whose class did not declare it');
      }
      return emitter.#asyncResource;
    };
  }
  constructor(options) {
    if (typeof options === 'string') options = { name:options };
    const name = options?.name ?? (new.target !== EventEmitterAsyncResource ? new.target.name : undefined);
    if (typeof name !== 'string') invalid('options.name', 'of type string', name);
    super(options);
    const Resource = R.builtins.async_hooks?.AsyncResource;
    if (!Resource) R.unsupported('events.EventEmitterAsyncResource');
    const resource = new Resource(name, options || {});
    Object.defineProperty(resource, 'eventEmitter', { value:this });
    this.#asyncResource = resource;
  }
  emit(name, ...args) {
    return emitterResource(this).runInAsyncScope(EventEmitter.prototype.emit, this, name, ...args);
  }
  emitDestroy() { emitterResource(this).emitDestroy(); }
  get asyncId() { return emitterResource(this).asyncId(); }
  get triggerAsyncId() { return emitterResource(this).triggerAsyncId(); }
  get asyncResource() { return emitterResource(this); }
}
EventEmitter.EventEmitterAsyncResource = EventEmitterAsyncResource;
R.builtins.events = EventEmitter;

// Prefer the platform's DOM in the browser. QuickJS has no DOM event classes.
if (typeof globalThis.DOMException !== 'function') {
  const codes = {
    IndexSizeError: 1, HierarchyRequestError: 3, WrongDocumentError: 4,
    InvalidCharacterError: 5, NoModificationAllowedError: 7, NotFoundError: 8,
    NotSupportedError: 9, InUseAttributeError: 10, InvalidStateError: 11,
    SyntaxError: 12, InvalidModificationError: 13, NamespaceError: 14,
    InvalidAccessError: 15, TypeMismatchError: 17, SecurityError: 18,
    NetworkError: 19, AbortError: 20, URLMismatchError: 21,
    QuotaExceededError: 22, TimeoutError: 23, InvalidNodeTypeError: 24,
    DataCloneError: 25,
  };
  globalThis.DOMException = class DOMException extends Error {
    constructor(message = '', name = 'Error') {
      super(String(message));
      Object.defineProperty(this, 'name', { value: String(name), configurable: true });
    }
    get code() { return Object.hasOwn(codes, this.name) ? codes[this.name] : 0; }
    get [Symbol.toStringTag]() { return 'DOMException'; }
  };
  for (const [name, code] of Object.entries(codes)) {
    const key = name.replace(/Error$/, 'Err').replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase();
    Object.defineProperty(DOMException, key, { value: code, enumerable: true });
    Object.defineProperty(DOMException.prototype, key, { value: code, enumerable: true });
  }
}

const trusted = Symbol('trusted');
const inspectValue = Symbol.for('nodejs.util.inspect.custom');
function inspectFields(value, fields, depth, options, render) {
  const level = options.depth === undefined ? depth : options.depth;
  return value.constructor.name + ' ' + render(fields, {
    ...options, depth: level === null ? null : level - 1,
  });
}
if (typeof globalThis.EventTarget !== 'function') {
  const records = new WeakMap();
  setAbortEvent = (event, target, dispatching) => {
    const record = records.get(event);
    if (record) {
      record.target = target;
      record.dispatching = dispatching;
    }
  };
  class Event {
    constructor(type, options = {}) {
      if (!arguments.length) {
        const err = new TypeError('The "type" argument must be specified');
        err.code = 'ERR_MISSING_ARGS';
        throw err;
      }
      records.set(this, {
        type: String(type), bubbles: !!options?.bubbles,
        cancelable: !!options?.cancelable, composed: !!options?.composed,
        target: null, dispatching: false, prevented: false, stopped: false,
        cancelBubble: false, timeStamp: H.now ? H.now() : Date.now(),
        trusted: !!options?.[trusted],
      });
    }
    get type() { return records.get(this).type; }
    get timeStamp() { return records.get(this).timeStamp; }
    get bubbles() { return records.get(this).bubbles; }
    get composed() { return records.get(this).composed; }
    get target() { return records.get(this).target; }
    get srcElement() { return this.target; }
    get currentTarget() { return records.get(this).dispatching ? this.target : null; }
    get eventPhase() { return this.currentTarget ? 2 : 0; }
    get cancelable() { return records.get(this).cancelable; }
    get cancelBubble() { return records.get(this).cancelBubble; }
    set cancelBubble(value) { if (value) this.stopPropagation(); }
    get defaultPrevented() { return records.get(this).prevented; }
    get returnValue() { return !this.defaultPrevented; }
    get isTrusted() { return records.get(this).trusted; }
    get [Symbol.toStringTag]() { return 'Event'; }
    [inspectValue](depth, options, render) {
      if (depth !== null && depth < 0) return this.constructor.name;
      return inspectFields(this, {
        type: this.type, defaultPrevented: this.defaultPrevented,
        cancelable: this.cancelable, timeStamp: this.timeStamp,
      }, depth, options, render);
    }
    initEvent(type, bubbles, cancelable) {
      const record = records.get(this);
      if (!record.dispatching) Object.assign(record, {
        type: String(type), bubbles: !!bubbles, cancelable: !!cancelable, prevented: false,
      });
    }
    composedPath() { return this.currentTarget ? [this.target] : []; }
    preventDefault() { if (this.cancelable) records.get(this).prevented = true; }
    stopPropagation() { records.get(this).cancelBubble = true; }
    stopImmediatePropagation() {
      this.stopPropagation();
      records.get(this).stopped = true;
    }
  }
  for (const [key, value] of Object.entries({ NONE: 0, CAPTURING_PHASE: 1, AT_TARGET: 2, BUBBLING_PHASE: 3 })) {
    Object.defineProperty(Event, key, { value, enumerable:true });
  }
  for (const key of Object.getOwnPropertyNames(Event.prototype)) {
    if (key !== 'constructor') Object.defineProperty(Event.prototype, key, { enumerable:true });
  }
  class CustomEvent extends Event {
    constructor(type, options) {
      super(type, options);
      Object.defineProperty(this, 'detail', { value: options?.detail ?? null });
    }
    get [Symbol.toStringTag]() { return 'CustomEvent'; }
  }
  function captureFlag(options) {
    return typeof options === 'boolean' ? options : !!options?.capture;
  }
  function raiseNextTurn(err) { process.nextTick(() => { throw err; }); }
  class EventTarget {
    constructor() { this[targetEvents] = new Map(); }
    addEventListener(type, fn, options) {
      if (fn == null) return;
      if (typeof fn !== 'function' && typeof fn !== 'object') {
        invalid('listener', 'a function or an object', fn);
      }
      const name = String(type), signal = options?.signal;
      checkSignal(signal);
      if (signal?.aborted) return;
      const table = this[targetEvents];
      const list = table.get(name) || [];
      const capture = captureFlag(options);
      if (list.some(entry => entry.fn === fn && entry.capture === capture)) return;
      const entry = { fn, capture, once: !!options?.once, always: !!options?.[uninterruptible] };
      if (signal) entry.abort = addAbortListener(signal, () => this.removeEventListener(name, fn, capture));
      list.push(entry);
      table.set(name, list);
    }
    removeEventListener(type, fn, options) {
      const table = this[targetEvents];
      const name = String(type), list = table.get(name);
      if (!list) return;
      const capture = captureFlag(options);
      const i = list.findIndex(entry => entry.fn === fn && entry.capture === capture);
      if (i < 0) return;
      const entry = list.splice(i, 1)[0];
      entry.removed = true;
      entry.abort?.[disposal]();
      if (!list.length) table.delete(name);
    }
    dispatchEvent(event) {
      const record = records.get(event);
      if (!record) invalid('event', 'an instance of Event', event);
      if (record.dispatching) {
        const error = new Error('The event is already being dispatched');
        error.code = 'ERR_EVENT_RECURSION';
        throw error;
      }
      const list = this[targetEvents].get(event.type);
      Object.assign(record, { target: this, dispatching: true, stopped: false });
      try {
        for (const entry of list?.slice() || []) {
          if (entry.removed || (record.stopped && !entry.always)) continue;
          if (entry.once) this.removeEventListener(event.type, entry.fn, entry.capture);
          try {
            const result = typeof entry.fn === 'function'
              ? entry.fn.call(this, event)
              : entry.fn.handleEvent?.(event);
            if (result?.then) Promise.resolve(result).catch(raiseNextTurn);
          } catch (err) { raiseNextTurn(err); }
        }
      } finally {
        record.dispatching = false;
      }
      return !record.prevented;
    }
    get [Symbol.toStringTag]() { return 'EventTarget'; }
    [inspectValue](depth) {
      return this.constructor.name + (depth !== null && depth < 0 ? '' : ' {}');
    }
  }
  Object.assign(globalThis, { EventTarget, Event, CustomEvent });
}

if (typeof globalThis.AbortController !== 'function') {
  const state = new WeakMap();
  const signalInstances = new WeakSet();
  const abortedKey = Symbol('kAborted');
  const reasonKey = Symbol('kReason');
  const create = Symbol('create');
  function signalReceiver(value) {
    if (typeof value?.[abortedKey] !== 'boolean') {
      throw Object.assign(new TypeError('Value of "this" must be of type AbortSignal'),
        { code:'ERR_INVALID_THIS' });
    }
    return value;
  }
  function trigger(signal, reason = new DOMException('This operation was aborted', 'AbortError')) {
    abortWithReason(signal, reason);
  }
  // Internal sources can fail with an explicitly thrown undefined. Public
  // AbortController.abort(undefined) still supplies its standard DOMException.
  function abortWithReason(signal, reason) {
    if (signal[abortedKey]) return;
    signal[abortedKey] = true;
    signal[reasonKey] = reason;
    signal.dispatchEvent(new Event('abort', { [trusted]: true }));
  }
  R.abortWithReason = abortWithReason;
  class AbortSignal extends EventTarget {
    constructor(key) {
      super();
      if (key !== create) {
        const error = new TypeError('Illegal constructor');
        error.code = 'ERR_ILLEGAL_CONSTRUCTOR';
        throw error;
      }
      // Scalar state must remain readable through a read-only Proxy that
      // recursively wraps objects returned by get().
      this[abortedKey] = false;
      this[reasonKey] = undefined;
      signalInstances.add(this);
      state.set(targetKey(this), { onabort: null });
      targetMax.set(targetKey(this), 0);
    }
    get aborted() { return signalReceiver(this)[abortedKey]; }
    get reason() { return signalReceiver(this)[reasonKey]; }
    throwIfAborted() { if (this.aborted) throw this.reason; }
    get onabort() { return state.get(targetKey(this)).onabort; }
    set onabort(fn) {
      const entry = state.get(targetKey(this));
      if (entry.onabort) this.removeEventListener('abort', entry.onabort);
      entry.onabort = typeof fn === 'function' ? fn : null;
      if (entry.onabort) this.addEventListener('abort', entry.onabort);
    }
    static abort(reason) {
      const signal = new AbortSignal(create);
      trigger(signal, reason);
      return signal;
    }
    static timeout(ms) {
      if (typeof ms !== 'number') invalid('delay', 'of type number', ms);
      if (!Number.isInteger(ms) || ms < 0 || ms > 0xffffffff) {
        const error = new RangeError('The delay must be an integer between 0 and 4294967295');
        error.code = 'ERR_OUT_OF_RANGE';
        throw error;
      }
      const signal = new AbortSignal(create);
      const timer = setTimeout(() => {
        trigger(signal, new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      }, ms);
      timer.unref?.();
      return signal;
    }
    static any(signals) {
      if (!Array.isArray(signals)) invalid('signals', 'an instance of Array', signals);
      const combined = new AbortSignal(create);
      for (const [index, source] of signals.entries()) {
        if (!signalInstances.has(source)) throw Object.assign(
          new TypeError('signals[' + index + '] is not of type AbortSignal.'), { code:'ERR_INVALID_ARG_TYPE' });
        if (source.aborted) return AbortSignal.abort(source.reason);
      }
      const pending = [];
      for (const source of new Set(signals)) {
        pending.push(addAbortListener(source, () => {
          for (const entry of pending.splice(0)) entry[disposal]();
          trigger(combined, source.reason);
        }));
      }
      return combined;
    }
    get [Symbol.toStringTag]() { return 'AbortSignal'; }
    [inspectValue](depth, options, render) {
      if (depth !== null && depth < 0) return options.stylize('[AbortSignal]', 'special');
      return inspectFields(this, { aborted: this.aborted }, depth, options, render);
    }
  }
  class AbortController {
    constructor() { state.set(this, { signal: new AbortSignal(create) }); }
    get signal() { return state.get(this).signal; }
    abort(reason) { trigger(this.signal, reason); }
    get [Symbol.toStringTag]() { return 'AbortController'; }
    [inspectValue](depth, options, render) {
      if (depth !== null && depth < 0) return 'AbortController {}';
      return inspectFields(this, { signal: this.signal }, depth, options, render);
    }
  }
  Object.assign(globalThis, { AbortSignal, AbortController });
}

// The parser stores the resulting disposer in a hidden lexical slot. A
// cleanup failure during a throw preserves both exceptions, including an
// original thrown undefined. The cleanup mode is selected at registration.
if (H.resourceFactory) {
  const dispose = Symbol.dispose, asyncDispose = Symbol.asyncDispose;
  const createSuppressed = globalThis.SuppressedError || function SuppressedError(error, suppressed, message) {
    const result = Reflect.construct(Error, message === undefined ? [] : [message],
      new.target || SuppressedError);
    Object.defineProperties(result, {
      error:{value:error,writable:true,configurable:true},
      suppressed:{value:suppressed,writable:true,configurable:true},
    });
    return result;
  };
  if (!globalThis.SuppressedError) {
    Object.setPrototypeOf(createSuppressed,Error);
    Object.setPrototypeOf(createSuppressed.prototype,Error.prototype);
    Object.defineProperty(createSuppressed.prototype,'name',
      {value:'SuppressedError',writable:true,configurable:true});
    Object.defineProperty(globalThis,'SuppressedError',
      {value:createSuppressed,writable:true,configurable:true});
  }
  const combine = (failure,previous,abrupt) => abrupt
    ? new createSuppressed(failure,previous,'An error was suppressed during disposal')
    : failure;
  const apply = Reflect.apply;
  function lookup(resource, async) {
    if (resource === null || resource === undefined) return {cleanup() {}, wait:false};
    if (typeof resource !== 'object' && typeof resource !== 'function') {
      throw new TypeError('An object is expected with `using` declarations');
    }
    let method = async ? resource[asyncDispose] : undefined;
    const wait = method != null;
    if (!wait) method = resource[dispose];
    if (typeof method !== 'function') {
      throw new TypeError((wait ? 'Symbol(Symbol.asyncDispose)' : 'Symbol(Symbol.dispose)') +
        ' is not a function');
    }
    return {
      wait,
      cleanup() {
        const result = apply(method, resource, []);
        if (wait) return result;
      },
    };
  }
  H.resourceFactory((resource, async) => {
    const {cleanup, wait} = lookup(resource, async);
    if (async) return async function close(previous) {
      try {
        const result = cleanup();
        if (wait) await result;
      }
      catch (failure) { throw combine(failure,previous,arguments.length); }
    };
    return function close(previous) {
      try { cleanup(); }
      catch (failure) { throw combine(failure,previous,arguments.length); }
    };
  });

  // Stacks and using declarations capture the selected method exactly once.
  // Keep each record opaque in MoonBit so arbitrary thrown JS values survive.
  function installStack(name, async) {
    if (globalThis[name]) return;
    const states = new WeakMap();
    function stateOf(self, method, requireOpen = false) {
      const state = states.get(self);
      const label = name + '.prototype.' + method;
      if (!state) throw new TypeError('Method ' + label + ' called on incompatible receiver');
      if (requireOpen && state.disposed()) {
        throw new ReferenceError('Cannot call ' + label + ' on an already-disposed DisposableStack');
      }
      return state;
    }
    class Stack {
      constructor() { states.set(this, core.disposalStack()); }
      use(value) {
        const state = stateOf(this,'use',true);
        const {cleanup:callback} = lookup(value,async);
        if (async || value != null) state.register(callback);
        return value;
      }
      adopt(value, callback) {
        const state = stateOf(this,'adopt',true);
        if (typeof callback !== 'function') throw new TypeError(String(callback) + ' is not a function');
        state.register(() => apply(callback,undefined,[value]));
        return value;
      }
      defer(callback) {
        const state = stateOf(this,'defer',true);
        if (typeof callback !== 'function') throw new TypeError(String(callback) + ' is not a function');
        state.register(callback);
      }
      move() {
        const state = stateOf(this,'move',true);
        const destination = Object.create(Stack.prototype);
        states.set(destination, state.move());
        return destination;
      }
      get disposed() { return stateOf(this,'disposed').disposed(); }
    }
    const methods = {
      dispose() {
        const state = stateOf(this,'dispose');
        if (!state.seal()) return;
        let previous, failed = false, callback;
        while ((callback = state.next()) !== null) {
          try { callback(); }
          catch (err) { previous = combine(err, previous, failed); failed = true; }
        }
        if (failed) throw previous;
      },
      async disposeAsync() {
        const state = stateOf(this,'disposeAsync');
        if (!state.seal()) return;
        let previous, failed = false, callback;
        while ((callback = state.next()) !== null) {
          try { await callback(); }
          catch (err) { previous = combine(err, previous, failed); failed = true; }
        }
        if (failed) throw previous;
      },
    };
    const method = async ? 'disposeAsync' : 'dispose';
    const descriptor = { value:methods[method], writable:true, configurable:true };
    Object.defineProperty(Stack, 'name', { value:name, configurable:true });
    Object.defineProperty(Stack.prototype, Symbol.toStringTag, { value:name, configurable:true });
    Object.defineProperty(Stack.prototype, method, descriptor);
    Object.defineProperty(Stack.prototype, async ? asyncDispose : dispose, descriptor);
    Object.defineProperty(globalThis, name, { value:Stack, writable:true, configurable:true });
  }
  installStack('DisposableStack',false);
  installStack('AsyncDisposableStack',true);
}
