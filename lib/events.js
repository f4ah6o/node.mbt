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

function invalid(name, expected, value) {
  const key = name.includes('.') ? 'property' : 'argument';
  const err = new TypeError('The "' + name + '" ' + key + ' must be ' + expected + '. Received ' + R.received(value));
  throw R.codedError(err, 'ERR_INVALID_ARG_TYPE');
}

function checkListener(listener) {
  if (typeof listener !== 'function') invalid('listener', 'of type function', listener);
}

function checkLimit(n, name) {
  if (typeof n !== 'number') invalid(name, 'of type number', n);
  if (!(n >= 0)) {
    const err = new RangeError('The value of "' + name + '" is out of range. It must be >= 0. Received ' + n);
    throw R.codedError(err, 'ERR_OUT_OF_RANGE');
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

function emitterLimit(emitter) {
  return emitter._maxListeners === undefined ? defaultMax : emitter._maxListeners;
}

function warn(emitter, type, list) {
  const max = emitterLimit(emitter);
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
  getMaxListeners() { return emitterLimit(this); },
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

class AbortError extends Error {
  constructor(message = 'The operation was aborted', options) {
    if (options !== undefined && typeof options !== 'object') {
      throw R.invalidArgType('options', 'Object', options);
    }
    super(message, options);
    this.code = 'ABORT_ERR';
    this.name = 'AbortError';
  }
}

R.AbortError = AbortError;

function checkSignal(signal) {
  if (signal === undefined) return;
  if (signal === null || typeof signal !== 'object' || !('aborted' in signal))
    invalid('options.signal', 'an instance of AbortSignal', signal);
  if (signal.aborted) throw new AbortError(undefined, { cause: signal.reason });
}

function checkOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options))
    invalid('options', 'of type object', options);
}

function subscribe(emitter, name, listener, options) {
  if (typeof emitter?.on === 'function') {
    if (options?.once) emitter.once(name, listener);
    else emitter.on(name, listener);
    return () => emitter.removeListener(name, listener);
  }
  if (typeof emitter?.addEventListener === 'function') {
    emitter.addEventListener(name, listener, options);
    return () => emitter.removeEventListener(name, listener);
  }
  invalid('emitter', 'an instance of EventEmitter', emitter);
}

async function once(target, name, options = {}) {
  checkOptions(options);
  const signal = options.signal;
  checkSignal(signal);
  return new Promise((resolve, reject) => {
    // Each once subscription removes itself before invoking the callback.
    // Only the other subscriptions need explicit cancellation.
    let offEvent, offError, offAbort;
    function resolver(...args) {
      offError?.();
      offAbort?.();
      resolve(args);
    }
    function errorListener(err) {
      offEvent?.();
      offAbort?.();
      reject(err);
    }
    function abortListener() {
      offEvent?.();
      offError?.();
      reject(new AbortError(undefined, { cause: signal.reason }));
    }
    const flags = { __proto__: null, once: true, [uninterruptible]: true };
    try {
      offEvent = subscribe(target, name, resolver, flags);
      if (name !== 'error' && typeof target.once === 'function')
        offError = subscribe(target, 'error', errorListener, flags);
      if (signal) offAbort = subscribe(signal, 'abort', abortListener, flags);
    } catch (err) {
      offError?.();
      offEvent?.();
      reject(err);
    }
  });
}

function waterMark(name, value) {
  if (typeof value !== 'number') invalid(name, 'of type number', value);
  if (Number.isSafeInteger(value) && value >= 1) return value;
  const bound = Number.isInteger(value) ? '>= 1 && <= ' + Number.MAX_SAFE_INTEGER : 'an integer';
  const shown = R.builtins.util.inspect(value, { numericSeparator: Math.abs(value) > 2 ** 32 });
  const message = 'The value of "' + name + '" is out of range. It must be ' + bound + '. Received ' + shown;
  throw R.codedError(new RangeError(message), 'ERR_OUT_OF_RANGE');
}

// Async generators and event iterators share the intrinsic base prototype.
// Some QuickJS versions expose the symbol without the disposal method.
const asyncIteratorPrototype = Object.getPrototypeOf(Object.getPrototypeOf((async function*() {}).prototype));
if (!asyncIteratorPrototype[Symbol.asyncDispose]) {
  const methods = {
    async [Symbol.asyncDispose]() {
      const close = this.return;
      if (close != null) await Reflect.apply(close, this, [undefined]);
    },
  };
  Object.defineProperty(asyncIteratorPrototype, Symbol.asyncDispose, {
    value: methods[Symbol.asyncDispose], writable: true, configurable: true,
  });
}

const firstEventParam = Symbol('kFirstEventParam');
// Each pending next() owns a separate promise. Buffered events remain available
// after close, and errors are delivered to one consumer before completion.
function on(target, name, options = {}) {
  checkOptions(options);
  const signal = options.signal;
  checkSignal(signal);
  const high = waterMark('options.highWaterMark',
    options.highWaterMark ?? options.highWatermark ?? Number.MAX_SAFE_INTEGER);
  const low = waterMark('options.lowWaterMark', options.lowWaterMark ?? options.lowWatermark ?? 1);
  const queue = R.streamCore.webQueue(high);
  const waiters = R.streamCore.webQueue(Infinity);
  const cleanup = [];
  let ended = false, paused = false, failure;

  function closeHandler() {
    ended = true;
    paused = false;
    while (cleanup.length) cleanup.pop()();
    const done = { value: undefined, done: true };
    while (waiters.count()) waiters.take(0).resolve(done);
    return Promise.resolve(done);
  }
  function errorHandler(err) {
    if (waiters.count()) waiters.take(0).reject(err);
    else failure = err;
    closeHandler();
  }
  function eventHandler(value) {
    if (ended) return;
    const item = { value, done: false };
    if (waiters.count()) waiters.take(0).resolve(item);
    else {
      queue.put(item, 1);
      if (!paused && queue.desired() < 0) {
        paused = true;
        target.pause();
      }
    }
  }
  try {
    cleanup.push(subscribe(target, name,
      options[firstEventParam] ? eventHandler : (...args) => eventHandler(args)));
    if (name !== 'error' && typeof target.on === 'function')
      cleanup.push(subscribe(target, 'error', errorHandler));
    const close = options.close;
    for (let i = 0; i < close?.length; i++) cleanup.push(subscribe(target, close[i], closeHandler));
    if (signal) {
      const abort = addAbortListener(signal, () => errorHandler(new AbortError(undefined, { cause: signal.reason })));
      cleanup.push(() => abort[disposal]());
    }
  } catch (err) {
    closeHandler();
    throw err;
  }

  return {
    __proto__: asyncIteratorPrototype,
    [Symbol.asyncIterator]() { return this; },
    [Symbol.for('nodejs.watermarkData')]: {
      get size() { return queue.count(); },
      get low() { return low; },
      get high() { return high; },
      get isPaused() { return paused; },
    },
    next() {
      if (queue.count()) {
        const item = queue.take(0);
        // Closed producers can still have buffered data and must not restart.
        if (paused && queue.count() < low) {
          target.resume();
          paused = false;
        }
        return Promise.resolve(item);
      }
      if (failure) {
        const err = failure;
        failure = undefined;
        return Promise.reject(err);
      }
      if (ended) return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve, reject) => waiters.put({ resolve, reject }, 1));
    },
    return() { return closeHandler(); },
    throw(err) {
      if (!(err instanceof Error)) invalid('EventEmitter.AsyncIterator', 'an instance of Error', err);
      errorHandler(err);
    },
  };
}

const disposal = Symbol.dispose;
// A transparent proxy and its target must address the same listener table.
// Use the table as the key for auxiliary state, independent of the receiver.
const targetEvents = Symbol('kEvents');
const targetOwners = new WeakMap();
const targetBrand = Symbol.for('nodejs.event_target');
const targetMax = Symbol('events.maxEventTargetListeners');
const targetWarned = Symbol('events.maxEventTargetListenersWarned');
Object.defineProperties(EventEmitter, {
  kMaxEventTargetListeners: { value: targetMax },
  kMaxEventTargetListenersWarned: { value: targetWarned },
});
const targetOwner = target => targetOwners.get(target?.[targetEvents]);
const nodeStyle = Symbol('nodeStyle');
const countChanged = Symbol('countChanged');
const uninterruptible = Symbol('kResistStopPropagation');
let setAbortEvent;
// Some native requests retain their abort listener until the host confirms
// completion, even if cancellation has already been delivered to the caller.
R.addPersistentAbortListener = (signal, listener) => {
  signal.addEventListener('abort', listener, { [uninterruptible]: true });
  return { [disposal]() { signal.removeEventListener('abort', listener); } };
};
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
    if (table) return table.get(name)?.size ?? 0;
    if (emitter instanceof EventEmitter) return EventEmitter.prototype.listenerCount.call(emitter, name);
    invalid('emitter', 'an instance of EventEmitter or EventTarget', emitter);
  },
  getEventListeners(target, name) {
    if (typeof target?.listeners === 'function') return target.listeners(name);
    const table = target?.[targetEvents];
    if (table) {
      const result = [];
      for (let entry = table.get(name)?.first; entry; entry = entry.next) {
        result.push(entry.fn);
      }
      return result;
    }
    invalid('emitter', 'an instance of EventEmitter or EventTarget', target);
  },
  getMaxListeners(target) {
    // A NodeEventTarget exposes both APIs. Node's static getter follows
    // the EventEmitter convention without calling the instance method.
    if (typeof target?.getMaxListeners === 'function') return emitterLimit(target);
    if (typeof target?.[targetMax] === 'number') return target[targetMax];
    invalid('emitter', 'an instance of EventEmitter or EventTarget', target);
  },
  setMaxListeners(n = defaultMax, ...emitters) {
    checkLimit(n, 'setMaxListeners');
    if (!emitters.length) defaultMax = n;
    for (const target of emitters) {
      if (targetOwner(target)) { target[targetMax] = n; target[targetWarned] = false; }
      else if (typeof target.setMaxListeners === 'function') target.setMaxListeners(n);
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
  // The deprecated constants still exist even when no current name maps
  // to their number.
  const constants = [
    ['INDEX_SIZE_ERR', 'IndexSizeError'], ['DOMSTRING_SIZE_ERR'],
    ['HIERARCHY_REQUEST_ERR', 'HierarchyRequestError'], ['WRONG_DOCUMENT_ERR', 'WrongDocumentError'],
    ['INVALID_CHARACTER_ERR', 'InvalidCharacterError'], ['NO_DATA_ALLOWED_ERR'],
    ['NO_MODIFICATION_ALLOWED_ERR', 'NoModificationAllowedError'], ['NOT_FOUND_ERR', 'NotFoundError'],
    ['NOT_SUPPORTED_ERR', 'NotSupportedError'], ['INUSE_ATTRIBUTE_ERR', 'InUseAttributeError'],
    ['INVALID_STATE_ERR', 'InvalidStateError'], ['SYNTAX_ERR', 'SyntaxError'],
    ['INVALID_MODIFICATION_ERR', 'InvalidModificationError'], ['NAMESPACE_ERR', 'NamespaceError'],
    ['INVALID_ACCESS_ERR', 'InvalidAccessError'], ['VALIDATION_ERR'],
    ['TYPE_MISMATCH_ERR', 'TypeMismatchError'], ['SECURITY_ERR', 'SecurityError'],
    ['NETWORK_ERR', 'NetworkError'], ['ABORT_ERR', 'AbortError'],
    ['URL_MISMATCH_ERR', 'URLMismatchError'], ['QUOTA_EXCEEDED_ERR', 'QuotaExceededError'],
    ['TIMEOUT_ERR', 'TimeoutError'], ['INVALID_NODE_TYPE_ERR', 'InvalidNodeTypeError'],
    ['DATA_CLONE_ERR', 'DataCloneError'],
  ];
  const codes = new Map();
  const records = new WeakMap();
  const clone = Symbol('messaging_clone_symbol');
  const deserialize = Symbol('messaging_deserialize_symbol');
  const type = 'internal/worker/clone_dom_exception:DOMException';
  function details(receiver) {
    const record = records.get(receiver);
    if (!record) throw R.codedError(new TypeError('Value of "this" must be of DOMException'), 'ERR_INVALID_THIS');
    return record;
  }
  // DOMException instances carry native Error data without inheriting the
  // static members of Error. A subclass must keep its original new.target.
  globalThis.DOMException = class DOMException {
    constructor(message = '', options = 'Error') {
      const error = Reflect.construct(Error, [], new.target);
      const dictionary = options !== null && typeof options === 'object';
      const name = dictionary ? options.name : options;
      records.set(error, { message: `${message}`, name: `${name}` });
      if (dictionary && 'cause' in options)
        Object.defineProperty(error, 'cause', { value: options.cause, writable: true, configurable: true });
      return error;
    }
    get name() { return details(this).name; }
    get message() { return details(this).message; }
    get code() { return codes.get(details(this).name) ?? 0; }
    [clone]() {
      const { message, name } = details(this);
      return { data: { message, name, stack: this.stack }, deserializeInfo: type };
    }
    [deserialize]({ message, name, stack }) {
      const record = details(this);
      record.message = message;
      record.name = name;
      this.stack = stack;
    }
  };
  Object.setPrototypeOf(DOMException.prototype, Error.prototype);
  Object.defineProperties(DOMException.prototype, {
    name: { enumerable: true }, message: { enumerable: true }, code: { enumerable: true },
    [Symbol.toStringTag]: { value: 'DOMException', configurable: true },
  });
  for (let index = 0; index < constants.length; index++) {
    const [key, name] = constants[index];
    const value = index + 1;
    if (name) codes.set(name, value);
    Object.defineProperty(DOMException, key, { value, enumerable: true });
    Object.defineProperty(DOMException.prototype, key, { value, enumerable: true });
  }
  // Keep dispatch specific to this built-in. Never look up a constructor or
  // load a module from the serialized type name.
  const pack = DOMException.prototype[clone];
  const unpack = DOMException.prototype[deserialize];
  R.packDOMException = value => Reflect.apply(pack, value, []);
  R.unpackDOMException = (value, packet) => {
    if (packet.deserializeInfo !== type) throw new DOMException('Invalid DOMException data', 'DataCloneError');
    Reflect.apply(unpack, value, [packet.data]);
  };
}

const trusted = Symbol('kTrustEvent');
const inspectValue = Symbol.for('nodejs.util.inspect.custom');
function inspectFields(value, fields, depth, options, render) {
  const level = options.depth === undefined ? depth : options.depth;
  return value.constructor.name + ' ' + render(fields, {
    ...options, depth: level === null ? null : level - 1,
  });
}
if (typeof globalThis.EventTarget !== 'function') {
  const records = new WeakMap();
  const eventTarget = Symbol('kTarget');
  const dispatching = Symbol('kIsBeingDispatched');
  function eventRecord(event) {
    const record = records.get(event);
    if (!record) targetError('ERR_INVALID_THIS', 'Value of "this" must be of type Event');
    return record;
  }
  function requireType(count) {
    if (!count) targetError('ERR_MISSING_ARGS', 'The "type" argument must be specified');
  }
  function eventType(type) {
    if (typeof type === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    return String(type);
  }
  setAbortEvent = (event, target, active) => {
    event[eventTarget] = target;
    event[dispatching] = active;
  };
  class Event {
    constructor(type, options = undefined) {
      requireType(arguments.length);
      if (options != null && (typeof options !== 'object' || Array.isArray(options)))
        throw R.invalidArgType('options', 'object', options);
      records.set(this, {
        bubbles: !!options?.bubbles, cancelable: !!options?.cancelable,
        composed: !!options?.composed, type: eventType(type),
        prevented: false, stopped: false, cancelBubble: false, passive: false,
        timeStamp: H.now ? H.now() : Date.now(), trusted: !!options?.[trusted],
      });
      this[eventTarget] = null;
      this[dispatching] = false;
    }
    initEvent(type, bubbles = false, cancelable = false) {
      requireType(arguments.length);
      const record = eventRecord(this);
      if (!this[dispatching]) Object.assign(record, {
        type: eventType(type), bubbles: !!bubbles, cancelable: !!cancelable,
      });
    }
    stopImmediatePropagation() {
      const record = eventRecord(this);
      this.stopPropagation();
      record.stopped = true;
    }
    preventDefault() {
      const record = eventRecord(this);
      if (record.cancelable && !record.passive) record.prevented = true;
    }
    get target() { eventRecord(this); return this[eventTarget]; }
    get currentTarget() { eventRecord(this); return this[dispatching] ? this[eventTarget] : null; }
    get srcElement() { eventRecord(this); return this[eventTarget]; }
    get type() { return eventRecord(this).type; }
    get cancelable() { return eventRecord(this).cancelable; }
    get defaultPrevented() {
      const record = eventRecord(this);
      return record.cancelable && record.prevented;
    }
    get timeStamp() { return eventRecord(this).timeStamp; }
    composedPath() { eventRecord(this); return this[dispatching] ? [this[eventTarget]] : []; }
    get returnValue() {
      const record = eventRecord(this);
      return !record.cancelable || !record.prevented;
    }
    set returnValue(value) {
      const record = eventRecord(this);
      if (!value && record.cancelable && !record.passive) record.prevented = true;
    }
    get bubbles() { return eventRecord(this).bubbles; }
    get composed() { return eventRecord(this).composed; }
    get eventPhase() { eventRecord(this); return this[dispatching] ? 2 : 0; }
    get cancelBubble() { return eventRecord(this).cancelBubble; }
    set cancelBubble(value) {
      const record = eventRecord(this);
      if (value) record.cancelBubble = true;
    }
    stopPropagation() { eventRecord(this).cancelBubble = true; }
    get isTrusted() { return records.get(this)?.trusted === true; }
    get [Symbol.toStringTag]() { return 'Event'; }
    [inspectValue](depth, options, render) {
      eventRecord(this);
      if (depth !== null && depth < 0) return this.constructor.name;
      return inspectFields(this, {
        type: this.type, defaultPrevented: this.defaultPrevented,
        cancelable: this.cancelable, timeStamp: this.timeStamp,
      }, depth, options, render);
    }
  }
  for (const [key, value] of Object.entries({ NONE: 0, CAPTURING_PHASE: 1, AT_TARGET: 2, BUBBLING_PHASE: 3 })) {
    Object.defineProperty(Event, key, { value, enumerable: true });
  }
  for (const key of Object.getOwnPropertyNames(Event.prototype)) {
    if (key !== 'constructor')
      Object.defineProperty(Event.prototype, key, { enumerable: true, configurable: key !== 'isTrusted' });
  }
  class CustomEvent extends Event {
    #detail;
    constructor(type, options = undefined) {
      requireType(arguments.length);
      super(type, options);
      this.#detail = options?.detail ?? null;
    }
    get detail() {
      if (this == null || typeof this !== 'object' || !(#detail in this))
        targetError('ERR_INVALID_THIS', 'Value of "this" must be of type CustomEvent');
      return this.#detail;
    }
    get [Symbol.toStringTag]() { return 'CustomEvent'; }
  }
  Object.defineProperty(CustomEvent.prototype, 'detail', { enumerable: true });
  function targetError(code, message) {
    throw R.codedError(new TypeError(message), code);
  }
  function checkTarget(target, count, required) {
    if (!targetOwner(target))
      targetError('ERR_INVALID_THIS', 'Value of "this" must be of type EventTarget');
    if (count < required)
      targetError('ERR_MISSING_ARGS', required === 1 ? 'The "event" argument must be specified' :
        'The "type" and "listener" arguments must be specified');
  }
  function listenerName(type, fn) {
    // Object listeners may acquire handleEvent after registration. Read
    // the property now for getters, then resolve the method on each call.
    if (typeof fn !== 'function' && typeof fn.handleEvent !== 'function' && typeof fn !== 'object')
      targetError('ERR_INVALID_ARG_TYPE', 'The "listener" argument must be an instance of EventListener. Received ' +
        R.received(fn));
    if (typeof type === 'symbol')
      targetError('ERR_INVALID_ARG_TYPE', 'Value is a Symbol and cannot be converted to a string.');
    return String(type);
  }
  const createEvent = Symbol('kCreateEvent');
  const newListener = Symbol('kNewListener');
  const removeListener = Symbol('kRemoveListener');
  function changed(target, name, list, delta, entry, listener = entry.fn) {
    list.size += delta;
    const count = list.size;
    if (delta < 0 && target[targetEvents].get(name) !== list) return;
    target[countChanged]?.(name, count, count - list.weak);
    if (delta > 0) target[newListener](count, name, listener, entry.once, entry.capture,
      entry.passive, entry.retainer?.deref());
    else target[removeListener](count, name, listener, entry.capture);
  }
  function warnTarget(target, count, name) {
    const max = target[targetMax];
    if (target[targetWarned] || !(max > 0 && count > max)) return;
    target[targetWarned] = true;
    // Inspect the owner even when the registration used a transparent
    // proxy. Keep the actual receiver on the warning object.
    const display = R.builtins.util.inspect(targetOwner(target).deref() ?? target, { depth: -1 });
    const warning = new Error('Possible EventTarget memory leak detected. ' + count + ' ' + name +
      ' listeners added to ' + display + '. MaxListeners is ' + max +
      '. Use events.setMaxListeners() to increase limit');
    process.emitWarning(Object.assign(warning,
      { name: 'MaxListenersExceededWarning', target, type: name, count }));
  }
  function findEntry(list, fn, capture) {
    for (let item = list?.first; item; item = item.next) {
      if (item.fn === fn && item.capture === capture) return item;
    }
  }
  // Weak listeners belong to the retainer (e.g. the original target of
  // an abort registration). Clean up when either endpoint is collected.
  const weakTarget = Symbol('kWeak');
  const retained = new WeakMap();
  const watcherCleanup = new FinalizationRegistry(({ token, source, item, name, retainer }) => {
    const entry = item?.deref();
    // A listener obtained through getEventListeners() can outlive its
    // retainer. Keep the callback registration until that owner lets go.
    if (entry && !entry.removed && entry.fn !== undefined) return;
    watcherCleanup.unregister(token);
    if (retainer) retained.get(retainer.deref())?.delete(token);
    const target = source?.deref();
    const list = target?.[targetEvents].get(name);
    if (list && entry && !entry.removed) unlink(target, name, list, entry, false);
  });
  function weakCallback() { return this.callback.deref(); }
  function watch(target, name, list, entry, retainer) {
    let callbacks = retained.get(retainer);
    if (!callbacks) retained.set(retainer, callbacks = new Map());
    const token = entry.token = {};
    entry.retainer = new WeakRef(retainer);
    entry.callback = new WeakRef(entry.fn);
    callbacks.set(token, entry.fn);
    Object.defineProperty(entry, 'fn', { get: weakCallback });
    const source = targetOwner(target);
    // QuickJS can clear the retainer's WeakMap value a collection before
    // the callback's finalizer runs. Observe both so dead entries are
    // removed promptly from the listener count.
    const cleanup = { token, source, item: new WeakRef(entry), name };
    watcherCleanup.register(retainer, cleanup, token);
    watcherCleanup.register(entry.fn, cleanup, token);
    watcherCleanup.register(source.deref(), { token, retainer: entry.retainer }, token);
    list.weak++;
  }
  function abortListener(owner, listener, name, capture) {
    return () => {
      const fn = listener.deref();
      if (fn) owner.deref()?.removeEventListener(name, fn, capture);
    };
  }
  function detachWatcher(list, entry) {
    if (!entry.token) return;
    watcherCleanup.unregister(entry.token);
    retained.get(entry.retainer.deref())?.delete(entry.token);
    entry.token = undefined;
    list.weak--;
  }
  function unlink(target, name, list, entry, once) {
    if (entry.previous) entry.previous.next = entry.next;
    else list.first = entry.next;
    if (entry.next) entry.next.previous = entry.previous;
    else list.last = entry.previous;
    entry.removed = true;
    const fn = entry.fn;
    detachWatcher(list, entry);
    if (entry.active) changed(target, name, list, -1, entry, fn);
    // Once preserves the event name even when it consumed the last listener.
    if (!once && list.size === 0) target[targetEvents].delete(name);
  }
  function raiseNextTurn(err) { process.nextTick(() => { throw err; }); }
  async function callObjectListener(listener, value) {
    if (listener.handleEvent) await Reflect.apply(listener.handleEvent, listener, [value]);
  }
  function dispatchToTarget(target, name, value, event) {
    let record;
    if (event) {
      record = eventRecord(event);
      event[eventTarget] = target;
      event[dispatching] = true;
    }
    const list = target[targetEvents].get(name);
    try {
      // Cache the successor before each callback. Removal of that entry
      // skips it, while appends beyond an existing successor remain visible.
      let next;
      for (let entry = list?.first; entry; entry = next) {
        next = entry.next;
        if (entry.removed || (record?.stopped && !entry.always)) continue;
        const fn = entry.fn;
        if (entry.once) unlink(target, name, list, entry, true);
        if (fn === undefined) continue;
        try {
          // Native delivery and emit() need an Event only when the first
          // web listener is reached. All raw listeners see the same value.
          if (!entry.raw && !event) {
            event = target[createEvent](value, name);
            record = eventRecord(event);
            event[eventTarget] = target;
            event[dispatching] = true;
          }
          const arg = entry.raw ? value : event;
          if (record) record.passive = !entry.raw && entry.passive;
          const result = typeof fn === 'function'
            ? Reflect.apply(fn, target, [arg])
            : callObjectListener(fn, arg);
          if (!entry.raw) event[dispatching] = false;
          const then = result?.then;
          if (typeof then === 'function') Reflect.apply(then, result, [undefined, raiseNextTurn]);
        } catch (err) { raiseNextTurn(err); }
        finally { if (record) record.passive = false; }
      }
    } finally {
      if (event) event[dispatching] = false;
    }
  }
  const handlers = Symbol('kHandlers');
  function initEventTarget(target) {
    target[targetEvents] = new Map();
    targetOwners.set(target[targetEvents], new WeakRef(target));
    target[targetMax] = defaultMax;
    target[targetWarned] = false;
    target[handlers] = undefined;
  }
  class EventTarget {
    static [targetBrand] = true;
    constructor() { initEventTarget(this); }
    [newListener](size, name, listener, once, capture, passive, weak) { warnTarget(this, size, name); }
    [removeListener](size, name, listener, capture) {}
    [createEvent](value, type) { return new CustomEvent(type, { detail: value }); }
    addEventListener(type, fn, options = undefined) {
      checkTarget(this, arguments.length, 2);
      if (options != null && !['boolean', 'object', 'function'].includes(typeof options))
        throw R.invalidArgType('options', 'object', options);
      const once = !!options?.once;
      const capture = typeof options === 'boolean' ? options : !!options?.capture;
      const passive = !!options?.passive;
      const signal = options?.signal;
      const retainer = options?.[weakTarget];
      const always = !!options?.[uninterruptible];
      const raw = !!options?.[nodeStyle];
      let subscribe;
      if (signal !== undefined) {
        if (signal === null || typeof signal !== 'object' || !('aborted' in signal))
          invalid('options.signal', 'an instance of AbortSignal', signal);
        if (signal.aborted) return;
        subscribe = signal.addEventListener;
        if (typeof subscribe !== 'function') throw new TypeError('signal.addEventListener is not a function');
      }
      if (fn == null) {
        const warning = new Error('addEventListener called with ' + fn + ' which has no effect.');
        process.emitWarning(Object.assign(warning,
          { name: 'AddEventListenerArgumentTypeWarning', target: this, type }));
        return;
      }
      const name = listenerName(type, fn);
      const table = this[targetEvents];
      if (signal) {
        // A duplicate registration can still supply an additional signal.
        const owner = targetOwner(this);
        const abort = abortListener(owner, new WeakRef(fn), name, capture);
        Reflect.apply(subscribe, signal, ['abort', abort, {
          once: true, [uninterruptible]: true, [weakTarget]: owner.deref(),
        }]);
      }
      const existing = table.get(name);
      const list = existing || { first: null, last: null, size: 0, weak: 0 };
      if (findEntry(list, fn, capture)) return;
      const entry = { fn, capture, once, passive, always, raw, active: true, previous: list.last };
      if (retainer) watch(this, name, list, entry, retainer);
      if (list.last) list.last.next = entry;
      else list.first = entry;
      list.last = entry;
      changed(this, name, list, 1, entry);
      // The very first new-listener hook runs before the name is visible.
      if (!existing) table.set(name, list);
    }
    removeEventListener(type, fn, options = undefined) {
      checkTarget(this, arguments.length, 2);
      if (fn == null) return;
      const name = listenerName(type, fn);
      const capture = typeof options === 'boolean' ? options : options?.capture === true;
      const list = this[targetEvents].get(name);
      const entry = findEntry(list, fn, capture);
      if (entry) unlink(this, name, list, entry, false);
    }
    dispatchEvent(event) {
      checkTarget(this, arguments.length, 1);
      if (!records.has(event)) invalid('event', 'an instance of Event', event);
      const name = event.type;
      if (event[dispatching])
        throw R.codedError(new Error('The event "' + name + '" is already being dispatched'), 'ERR_EVENT_RECURSION');
      dispatchToTarget(this, name, event, event);
      return event.defaultPrevented !== true;
    }
    get [Symbol.toStringTag]() { return 'EventTarget'; }
    [inspectValue](depth) {
      return this.constructor.name + (depth !== null && depth < 0 ? '' : ' {}');
    }
  }
  for (const key of ['addEventListener', 'removeEventListener', 'dispatchEvent'])
    Object.defineProperty(EventTarget.prototype, key, { enumerable: true });

  // Event attributes keep their original position and are distinct from
  // registering the same callback via addEventListener().
  function handlerTable(target) {
    if (!targetOwner(target))
      targetError('ERR_INVALID_THIS', 'Value of "this" must be of type EventTarget');
    return target[targetEvents];
  }
  function makeHandler() {
    function eventHandler(event) {
      if (typeof eventHandler.handler === 'function')
        return Reflect.apply(eventHandler.handler, this, [event]);
    }
    return eventHandler;
  }

  // MessagePort shares listener identity, ordering, limits and signal
  // handling with the web API, even for borrowed EventTarget methods.
  R.eventTarget = {
    nodeStyle, countChanged, createEvent, dispatch: dispatchToTarget,
    getMaxListeners: target => target[targetMax],
    eventNames: target => [...target[targetEvents].keys()],
    listenerCount: (target, name) => target[targetEvents].get(String(name))?.size ?? 0,
    getHandler(target, name) {
      handlerTable(target);
      return target[handlers]?.get(name)?.handler ?? null;
    },
    setHandler(target, name, value) {
      const table = handlerTable(target);
      const slots = target[handlers] ??= new Map();
      let wrapper = slots.get(name);
      if (!wrapper) {
        wrapper = makeHandler();
        slots.set(name, wrapper);
      }
      const registered = findEntry(table.get(name), wrapper, false);
      if (registered) this.setActive(target, name, wrapper, false);
      wrapper.handler = typeof value === 'function' || typeof value === 'object' ? value : null;
      if (!registered) target.addEventListener(name, wrapper);
      this.setActive(target, name, wrapper, typeof wrapper.handler === 'function');
    },
    setActive(target, name, fn, active) {
      const list = target[targetEvents].get(name);
      const entry = findEntry(list, fn, false);
      if (entry && entry.active !== active) {
        entry.active = active;
        changed(target, name, list, active ? 1 : -1, entry, fn.handler);
      }
    },
    clear(target, name) {
      const table = target[targetEvents];
      for (const key of name === undefined ? table.keys() : [String(name)]) {
        const list = table.get(key);
        if (!list) continue;
        table.delete(key);
        for (let entry = list.first; entry; entry = entry.next) detachWatcher(list, entry);
        target[countChanged]?.(key, 0);
      }
    },
  };
  function defineEventHandler(target, name, event = name) {
    const key = 'on' + name;
    const descriptor = Object.getOwnPropertyDescriptor({
      get [key]() { return R.eventTarget.getHandler(this, event); },
      set [key](value) { R.eventTarget.setHandler(this, event, value); },
    }, key);
    Object.defineProperty(target, key, descriptor);
  }
  R.internalEventTarget = {
    Event, CustomEvent, EventTarget, defineEventHandler, initEventTarget,
    kCreateEvent: createEvent, kNewListener: newListener, kRemoveListener: removeListener,
    kTrustEvent: trusted, kEvents: targetEvents, kTarget: eventTarget,
    kIsBeingDispatched: dispatching, kWeakHandler: weakTarget,
    kResistStopPropagation: uninterruptible, isEventTarget: target => target?.constructor?.[targetBrand],
  };
  Object.assign(globalThis, { EventTarget, Event, CustomEvent });
}

if (typeof globalThis.AbortController !== 'function') {
  const timeoutSources = new WeakMap();
  const signalInstances = new WeakSet();
  R.isAbortSignal = value => signalInstances.has(value);
  const abortedKey = Symbol('kAborted');
  const reasonKey = Symbol('kReason');
  const compositeKey = Symbol('kComposite');
  const weakKey = Symbol('kWeakRef');
  const dependentsKey = Symbol('kDependantSignals');
  const sourcesKey = Symbol('kSourceSignals');
  const followingKey = Symbol('kFollowing');
  const timeoutKey = Symbol('kTimeout');
  const create = Symbol('create');
  function signalReceiver(value) {
    if (typeof value?.[abortedKey] !== 'boolean') {
      throw Object.assign(new TypeError('Value of "this" must be of type AbortSignal'),
        { code:'ERR_INVALID_THIS' });
    }
    return value;
  }
  const observed = new Set();
  const timerCleanup = new FinalizationRegistry(timer => clearTimeout(timer));
  const linksCleanup = new FinalizationRegistry(disconnect);
  // Default reasons may be long-lived. Avoid capturing the caller when
  // the engine's stack depth can be set, without changing user errors.
  function defaultReason() {
    const descriptor = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
    const writable = descriptor ? descriptor.writable ?? !!descriptor.set : Object.isExtensible(Error);
    if (!writable) return new DOMException('This operation was aborted', 'AbortError');
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    try { return new DOMException('This operation was aborted', 'AbortError'); }
    finally { Error.stackTraceLimit = limit; }
  }
  function timeoutFor(ref, delay) {
    const timer = setTimeout(() => {
      const signal = ref.deref();
      if (signal) {
        timerCleanup.unregister(signal);
        abortWithReason(signal, new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      }
    }, delay);
    timer.unref?.();
    return timer;
  }

  // Composite signals follow the original sources, not their public abort
  // events. The links keep only weak references in either direction.
  function signalRef(signal) {
    return signal[weakKey] ??= targetOwner(signal);
  }
  function disconnect({ ref, peers, fromSource }) {
    for (const link of peers) {
      const peer = link.deref();
      if (!peer) continue;
      const others = peer[fromSource ? sourcesKey : dependentsKey];
      others.delete(ref);
      if (fromSource && !others.size) observed.delete(peer);
    }
  }
  function followSources(signal) {
    const sources = signal[sourcesKey];
    if (!sources?.size || signal[followingKey]) return;
    const child = signalRef(signal);
    linksCleanup.register(signal, { ref: child, peers: sources, fromSource: false });
    const timeouts = [];
    for (const ref of sources) {
      const source = ref.deref();
      if (!source) { sources.delete(ref); continue; }
      if (!source[dependentsKey]) {
        const peers = source[dependentsKey] = new Set();
        linksCleanup.register(source, { ref, peers, fromSource: true });
      }
      source[dependentsKey].add(child);
      // A pending timeout has no controller to keep it alive.
      if (source[timeoutKey]) timeouts.push(source);
    }
    if (timeouts.length) {
      signal[timeoutKey] = true;
      timeoutSources.set(signal, timeouts);
    }
    signal[followingKey] = true;
  }
  // Internal sources can fail with an explicitly thrown undefined. Public
  // AbortController.abort(undefined) still supplies its standard DOMException.
  function abortWithReason(signal, reason) {
    if (signal[abortedKey]) return;
    const queue = [signal];
    const dependents = signal[dependentsKey];
    if (dependents) {
      for (const ref of dependents) {
        const dependent = ref.deref();
        if (dependent && !dependent[abortedKey]) queue.push(dependent);
      }
    }
    // All dependent states change before the first callback. A nested
    // controller.abort() cannot replace a reason or reorder this queue.
    for (const current of queue) {
      current[abortedKey] = true;
      current[reasonKey] = reason;
    }
    for (const current of queue) {
      if (current[targetEvents].get('abort')?.size)
        current.dispatchEvent(new Event('abort', { [trusted]: true }));
      observed.delete(current);
      timeoutSources.delete(current);
    }
  }
  R.abortWithReason = abortWithReason;

  function signalSequence(input) {
    const object = v => v !== null && (typeof v === 'object' || typeof v === 'function');
    function fail() {
      throw R.codedError(new TypeError('signals cannot be converted to sequence.'), 'ERR_INVALID_ARG_TYPE');
    }
    if (!object(input)) fail();
    const method = input[Symbol.iterator];
    if (typeof method !== 'function') fail();
    const iterator = Reflect.apply(method, input, []);
    if (!object(iterator)) fail();
    const next = iterator.next;
    if (typeof next !== 'function') fail();
    const values = [];
    for (;;) {
      const step = Reflect.apply(next, iterator, []);
      if (!object(step)) fail();
      if (step.done) return values;
      const value = step.value;
      if (!R.isAbortSignal(value))
        throw R.codedError(new TypeError('signals[' + values.length + '] is not of type AbortSignal.'),
          'ERR_INVALID_ARG_TYPE');
      values.push(value);
    }
  }
  class AbortSignal extends EventTarget {
    constructor(key = undefined, aborted = false, reason, composite = false) {
      super();
      if (key !== create) throw R.codedError(new TypeError('Illegal constructor'), 'ERR_ILLEGAL_CONSTRUCTOR');
      // Scalar state must remain readable through a read-only Proxy that
      // recursively wraps objects returned by get().
      this[abortedKey] = aborted;
      this[reasonKey] = reason;
      this[compositeKey] = composite;
      this[weakKey] = undefined;
      this[dependentsKey] = undefined;
      if (composite) {
        this[timeoutKey] = false;
        this[followingKey] = false;
        this[sourcesKey] = undefined;
      }
      signalInstances.add(this);
      this[targetMax] = 0;
    }
    [countChanged](name, count, strong = count) {
      if (name !== 'abort' || this[abortedKey]) return;
      const signal = targetOwner(this).deref();
      if (!signal[timeoutKey] && !signal[sourcesKey]?.size) return;
      if (strong) observed.add(signal);
      else observed.delete(signal);
    }
    get aborted() { return signalReceiver(this)[abortedKey]; }
    get reason() { return signalReceiver(this)[reasonKey]; }
    throwIfAborted() { if (signalReceiver(this)[abortedKey]) throw this[reasonKey]; }
    get onabort() { return R.eventTarget.getHandler(this, 'abort'); }
    set onabort(fn) { R.eventTarget.setHandler(this, 'abort', fn); }
    static abort(reason = defaultReason()) { return new AbortSignal(create, true, reason); }
    static timeout(ms) {
      if (typeof ms !== 'number') throw R.invalidArgType('delay', 'number', ms);
      if (!Number.isInteger(ms) || ms < 0 || ms > 0xffffffff) {
        const range = Number.isInteger(ms) ? '>= 0 && <= 4294967295' : 'an integer';
        throw R.codedError(new RangeError('The value of "delay" is out of range. It must be ' +
          range + '. Received ' + ms), 'ERR_OUT_OF_RANGE');
      }
      const signal = new AbortSignal(create);
      signal[timeoutKey] = true;
      timerCleanup.register(signal, timeoutFor(signalRef(signal), ms), signal);
      return signal;
    }
    static any(signals) {
      // Complete sequence conversion even if its first member has aborted.
      const values = signalSequence(signals);
      const signal = new AbortSignal(create, false, undefined, true);
      if (!values.length) return signal;
      const sources = signal[sourcesKey] = new Set();
      for (const source of values) {
        if (source[abortedKey]) {
          abortWithReason(signal, source[reasonKey]);
          return signal;
        }
        if (!source[compositeKey]) sources.add(signalRef(source));
        else if (source[sourcesKey]) {
          for (const ref of source[sourcesKey]) if (ref.deref()) sources.add(ref);
        }
      }
      followSources(signal);
      return signal;
    }
    get [Symbol.toStringTag]() { return 'AbortSignal'; }
    [inspectValue](depth, options, render) {
      if (depth !== null && depth < 0) return options.stylize('[AbortSignal]', 'special');
      return inspectFields(this, { aborted: this.aborted }, depth, options, render);
    }
  }
  class AbortController {
    #signal;
    get signal() { return this.#signal ??= new AbortSignal(create); }
    abort(reason = defaultReason()) { abortWithReason(this.#signal ??= new AbortSignal(create), reason); }
    get [Symbol.toStringTag]() { return 'AbortController'; }
    [inspectValue](depth, options, render) {
      if (depth !== null && depth < 0) return 'AbortController {}';
      return inspectFields(this, { signal: this.signal }, depth, options, render);
    }
  }
  for (const key of ['aborted', 'onabort'])
    Object.defineProperty(AbortSignal.prototype, key, { enumerable: true });
  for (const key of ['signal', 'abort'])
    Object.defineProperty(AbortController.prototype, key, { enumerable: true });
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
