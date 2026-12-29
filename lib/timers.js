// The MoonBit scheduler owns deadlines, FIFO dispatch and ref counts.
// Each JS timer keeps its own public identity across queue replacements.
const refed = Symbol('refed');
const hasPrimitive = Symbol('kHasPrimitive');
const asyncId = Symbol('asyncId');
const triggerId = Symbol('triggerId');
const frame = Symbol('kAsyncContextFrame');
const legacy = Symbol('kAsyncLocalStorageContext');
const tasks = new WeakMap();
// A primitive is registered on first coercion. A refresh of an expired
// Timeout assigns a fresh async ID, not a fresh coercion. In particular,
// coercing a completed Timeout must not keep it alive indefinitely.
const numeric = new Map();
const expiredNumeric = new FinalizationRegistry(id => numeric.delete(id));
function forgetNumber(handle, state) {
  if (state.primitive === undefined) return;
  numeric.delete(state.primitive);
  expiredNumeric.unregister(handle);
  state.primitive = undefined;
}
const lists = new Map();
const immediateQueue = { head: null, tail: null };
let firing;
// Resuming a batch after a handled exception runs its next callback before
// draining ticks. The native loop still checkpoints at the end of the batch.
let interrupted = false;
R.timerInterrupted = () => {
  const result = interrupted;
  interrupted = false;
  return result;
};

R.timerTask = handle => tasks.get(handle)?.id;
R.timerIds = (handle, id, trigger) => {
  handle[asyncId] = id;
  handle[triggerId] = trigger;
  handle[frame] = R.contextFrame.current();
  if (!R.contextFrame.enabled) handle[legacy] = R.legacyStoreSnapshot();
};
function releaseFrame(handle) {
  handle[frame] = undefined;
  if (Object.hasOwn(handle, legacy)) handle[legacy] = undefined;
}
R.timerSymbols = { async_id_symbol: asyncId, trigger_async_id_symbol: triggerId,
  async_local_storage_context_symbol: legacy };
R.firingTimerRef = () => firing?.[refed] && firing._onTimeout && !tasks.get(firing)?.id ? 1 : 0;

// Maintain the observable, per-delay intrusive lists independently of the
// scheduler's priority queue. A detached timer does not retain its siblings.
function init(list) { list._idlePrev = list._idleNext = list; }
function peek(list) { return list._idlePrev === list ? null : list._idlePrev; }
function remove(item) {
  if (item._idleNext) item._idleNext._idlePrev = item._idlePrev;
  if (item._idlePrev) item._idlePrev._idleNext = item._idleNext;
  item._idlePrev = item._idleNext = null;
}
function append(list, item) {
  if (item._idleNext || item._idlePrev) remove(item);
  item._idleNext = list._idleNext;
  item._idlePrev = list;
  list._idleNext._idlePrev = item;
  list._idleNext = item;
}
function isEmpty(list) { return list._idleNext === list; }
R.timerLinks = { init, peek, remove, append, isEmpty };
class TimersList {
  constructor(ms) {
    init(this);
    this.msecs = ms;
  }
}
function detach(handle, state) {
  if (state.queue) {
    const list = state.queue;
    state.queue = undefined;
    if (list === immediateQueue) {
      if (list.head === handle) list.head = handle._idleNext;
      if (list.tail === handle) list.tail = handle._idlePrev;
    }
    remove(handle);
    if (list !== immediateQueue && isEmpty(list)) lists.delete(list.msecs);
  }
}
function retire(handle, state) {
  if (state.id) R.cancel(state.id);
  state.id = 0;
  detach(handle, state);
  releaseFrame(handle);
  forgetNumber(handle, state);
  handle._destroyed = true;
}
function setRef(handle, value) {
  const state = tasks.get(handle);
  if (state?.immediate && handle._destroyed) return handle;
  handle[refed] = value;
  if (state?.id) R.reference(state.id, value);
  return handle;
}
function runTimeout(handle, state) {
  state.id = 0;
  detach(handle, state);
  const before = firing;
  firing = handle;
  const started = now();
  try {
    if (handle._onTimeout)
      Reflect.apply(handle._onTimeout, handle, handle._timerArgs ?? []);
  } catch (error) {
    interrupted = true;
    throw error;
  } finally {
    firing = before;
    if (handle._repeat && handle._idleTimeout !== -1 && handle._onTimeout) {
      handle._idleTimeout = handle._repeat;
      arm(handle, state, started);
    } else if (!state.id) {
      handle._destroyed = true;
      releaseFrame(handle);
      forgetNumber(handle, state);
    }
  }
}
function now() { return Math.floor(H.now() - H.processStart); }
function arm(handle, state, started = now()) {
  if (state.id) {
    R.cancel(state.id);
    detach(handle, state);
  }
  handle._idleStart = started;
  const delay = Math.trunc(handle._idleTimeout);
  let list = lists.get(delay);
  if (!list) lists.set(delay, list = new TimersList(delay));
  state.queue = list;
  append(list, handle);
  handle._destroyed = false;
  state.id = R.schedule(() => runTimeout(handle, state),
    started + delay + H.processStart, handle[refed], handle);
}
class Timeout {
  constructor(callback, delay, args, repeat, referenced) {
    this._idleTimeout = delay;
    this._idlePrev = null;
    this._idleNext = null;
    this._idleStart = null;
    this._onTimeout = callback;
    this._timerArgs = args.length ? args : undefined;
    this._repeat = repeat ? delay : null;
    this._destroyed = false;
    this[refed] = referenced;
    this[hasPrimitive] = false;
    const state = {id: 0, immediate: false};
    tasks.set(this, state);
    arm(this, state);
  }
  refresh() {
    if (this._idleTimeout >= 0 && this._onTimeout) arm(this, tasks.get(this));
    return this;
  }
  unref() { return setRef(this, false); }
  ref() { return setRef(this, true); }
  hasRef() { return this[refed]; }
  close() { clearTimeout(this); return this; }
  [Symbol.for('nodejs.util.inspect.custom')](depth, options, inspect) {
    return inspect(this, { ...options, customInspect: false, depth: 0 });
  }
  [Symbol.dispose]() { clearTimeout(this); }
  [Symbol.toPrimitive]() {
    if (!this[hasPrimitive]) {
      this[hasPrimitive] = true;
      const id = this[asyncId];
      numeric.set(id, new WeakRef(this));
      tasks.get(this).primitive = id;
      expiredNumeric.register(this, id, this);
    }
    return this[asyncId];
  }
}
function runImmediate(handle, state) {
  state.id = 0;
  detach(handle, state);
  handle._destroyed = true;
  handle[refed] = false;
  try {
    if (handle._onImmediate)
      Reflect.apply(handle._onImmediate, handle, handle._argv ?? []);
  } catch (error) {
    interrupted = true;
    throw error;
  } finally {
    releaseFrame(handle);
    handle._onImmediate = undefined;
    handle._argv = undefined;
  }
}
class Immediate {
  constructor(callback, args) {
    this._idleNext = null;
    this._idlePrev = immediateQueue.tail;
    this._onImmediate = callback;
    this._argv = args.length ? args : undefined;
    this._destroyed = false;
    this[refed] = true;
    if (immediateQueue.tail) immediateQueue.tail._idleNext = this;
    else immediateQueue.head = this;
    immediateQueue.tail = this;
    const state = {id: 0, immediate: true, queue: immediateQueue};
    tasks.set(this, state);
    state.id = R.schedule(() => runImmediate(this, state), -1, true, this);
  }
  ref() { return setRef(this, true); }
  unref() { return setRef(this, false); }
  hasRef() { return this[refed]; }
  [Symbol.dispose]() { clearImmediate(this); }
}
function duration(value) {
  if (value === undefined) return 1;
  let delay;
  try { delay = +value; }
  catch (error) {
    if (typeof value === 'bigint')
      throw new TypeError('Cannot mix BigInt and other types, use explicit conversions');
    if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a number');
    throw error;
  }
  if (delay >= 1 && delay <= R.timeoutMax) return delay;
  const warning = R.durationWarning(delay);
  if (warning) {
    const reason = warning === 'TimeoutOverflowWarning' ? ' does not fit into a 32-bit signed integer.'
      : warning === 'TimeoutNegativeWarning' ? ' is a negative number.' : ' is not a number.';
    process.emitWarning(delay + reason + '\nTimeout duration was set to 1.', warning);
  }
  return 1;
}
function check(callback) {
  if (typeof callback !== 'function') throw R.invalidArgType('callback', 'function', callback);
}
function setTimeout(callback, delay, ...args) {
  check(callback);
  return new Timeout(callback, duration(delay), args, false, true);
}
function setUnrefTimeout(callback, delay, ...args) {
  check(callback);
  return new Timeout(callback, duration(delay), args, false, false);
}
function setInterval(callback, delay, ...args) {
  check(callback);
  return new Timeout(callback, duration(delay), args, true, true);
}
// When a handled exception interrupts a checkpoint, a referenced check
// callback ensures that ticks resume even if the last handle just closed.
R.resumeTicks = () => { setImmediate(() => {}); };
function setImmediate(callback, ...args) {
  check(callback);
  return new Immediate(callback, args);
}
function clearTimeout(timer) {
  if (typeof timer === 'number') timer = numeric.get(timer)?.deref();
  else if (typeof timer === 'string' && String(+timer) === timer) timer = numeric.get(+timer)?.deref();
  const state = tasks.get(timer);
  if (!state || state.immediate || !timer._onTimeout) return;
  timer._onTimeout = undefined;
  timer._timerArgs = undefined;
  if (!timer._destroyed) {
    retire(timer, state);
    timer._idleTimeout = -1;
  }
}
function clearInterval(timer) { clearTimeout(timer); }
function clearImmediate(immediate) {
  const state = tasks.get(immediate);
  if (!state?.immediate || immediate._destroyed) return;
  retire(immediate, state);
  immediate[refed] = false;
  immediate._onImmediate = undefined;
  immediate._argv = undefined;
}
const timers = R.builtins.timers = { setTimeout, clearTimeout, setImmediate, clearImmediate, setInterval, clearInterval };
Object.assign(globalThis, timers);
R.timeBinding = { getLibuvNow: now };
R.internalTimers = {
  TIMEOUT_MAX: R.timeoutMax, setUnrefTimeout, Timeout, Immediate,
  async_context_frame: frame, kTimeout: Symbol('timeout'),
};

class AbortError extends Error {
  constructor(signal) {
    super('The operation was aborted', { cause: signal.reason });
    this.code = 'ABORT_ERR';
    this.name = 'AbortError';
  }
}
function checkSignal(signal) {
  if (signal === null || typeof signal !== 'object' || !('aborted' in signal))
    throw R.codedError(new TypeError('The "options.signal" property must be an instance of AbortSignal. Received ' +
      R.received(signal)), 'ERR_INVALID_ARG_TYPE');
}
function checkRef(ref) {
  if (typeof ref !== 'boolean') throw R.invalidArgType('options.ref', 'boolean', ref);
}
function optionsFor(delay, options) {
  if (delay !== undefined && typeof delay !== 'number') throw R.invalidArgType('delay', 'number', delay);
  if (options === undefined) return { ref: true };
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw R.invalidArgType('options', 'object', options);
  // Node validates presence and type before reading the effective values.
  if (options.signal !== undefined) checkSignal(options.signal);
  if (options.ref !== undefined) checkRef(options.ref);
  const { signal, ref = true } = options;
  if (signal?.aborted) throw new AbortError(signal);
  return { signal, ref };
}
function later(immediate, delay, value, options) {
  let settings;
  try { settings = optionsFor(delay, options); }
  catch (error) { return Promise.reject(error); }
  const { signal, ref } = settings;
  let abort;
  const promise = new Promise((resolve, reject) => {
    const handle = immediate ? setImmediate(resolve, value) : setTimeout(resolve, delay, value);
    if (!ref) handle.unref();
    if (!signal) return;
    const clear = immediate ? clearImmediate : clearTimeout;
    abort = () => {
      clear(handle);
      reject(new AbortError(signal));
    };
    try {
      signal.addEventListener('abort', abort, {
        [R.internalEventTarget.kResistStopPropagation]: true,
      });
    } catch (error) {
      clear(handle);
      abort = undefined;
      reject(error);
    }
  });
  return abort ? promise.finally(() => signal.removeEventListener('abort', abort)) : promise;
}

// Count elapsed ticks so a slow consumer does not lose intervals. When the
// signal aborts, yield queued ticks before reporting the abort to next().
function intervalIterator(schedule, clear) {
  return async function* setInterval(delay, value, options = undefined) {
    const { signal, ref } = optionsFor(delay, options);
    let ready = 0, pending;
    const notify = () => {
      if (pending) { pending(); pending = undefined; }
    };
    const timer = schedule(() => { ready++; notify(); }, delay === undefined ? 1 : delay);
    const abort = () => { clear(timer); notify(); };
    try {
      if (!ref) timer.unref();
      signal?.addEventListener('abort', abort, {
        once: true, [R.internalEventTarget.kResistStopPropagation]: true,
      });
      for (;;) {
        if (ready) {
          ready--;
          yield value;
        } else if (signal?.aborted) {
          throw new AbortError(signal);
        } else {
          await new Promise(resolve => { pending = resolve; });
        }
      }
    } finally {
      clear(timer);
      signal?.removeEventListener('abort', abort);
    }
  };
}
R.promiseInterval = (schedule, clear, delay, value, options) =>
  intervalIterator(schedule, clear)(delay, value, options);

const kScheduler = Symbol('kScheduler');
function checkScheduler(receiver) {
  if (!receiver?.[kScheduler])
    throw R.codedError(new TypeError('Value of "this" must be of type Scheduler'), 'ERR_INVALID_THIS');
}
class Scheduler {
  constructor(token) {
    if (token !== kScheduler)
      throw R.codedError(new TypeError('Illegal constructor'), 'ERR_ILLEGAL_CONSTRUCTOR');
    this[kScheduler] = true;
  }
  yield() { checkScheduler(this); return later(true); }
  wait(delay, options) { checkScheduler(this); return later(false, delay, undefined, options); }
}
const promises = timers.promises = R.builtins['timers/promises'] = {
  setTimeout: function setTimeout(delay, value, options = undefined) {
    return later(false, delay, value, options);
  },
  setImmediate: function setImmediate(value, options = undefined) {
    return later(true, undefined, value, options);
  },
  setInterval: intervalIterator(setInterval, clearInterval),
  scheduler: new Scheduler(kScheduler),
};
setTimeout[Symbol.for('nodejs.util.promisify.custom')] = promises.setTimeout;
setImmediate[Symbol.for('nodejs.util.promisify.custom')] = promises.setImmediate;
