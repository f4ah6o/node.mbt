const { events: EventEmitter, path } = R.builtins;
const Process = class process extends EventEmitter {};
const process = new Process();
Object.defineProperty(process, Symbol.toStringTag, {value:'process', writable:true});
globalThis.global = globalThis;
globalThis.process = R.builtins.process = process;
const start = H.processStart;
R.timeOrigin = start;
const argv = H.argv.slice();
const executable = H.realpath('/proc/self/exe');
let exitCode, warningHint = false;
function applyReference(value, operation) {
  if (value == null) return;
  const method = value[Symbol.for('nodejs.' + operation)] || value[operation];
  if (typeof method === 'function') Reflect.apply(method, value, []);
}
function validateCallback(fn) {
  if (typeof fn !== 'function') {
    throw Object.assign(new TypeError('The "callback" argument must be of type function'),
                        { code: 'ERR_INVALID_ARG_TYPE' });
  }
}
Object.assign(process, {
  argv, argv0: argv[0], execArgv: [], execPath: executable, env: H.env,
  pid: H.pid, ppid: H.ppid, platform: 'linux', arch: 'x64', _exiting: false,
  title: 'node-mbt', version: 'v26.15.0',
  versions: { node: '26.15.0', quickjs: '2026-06-04', uv: H.uvVersion, node_mbt: '0.1.0',
    ...(H.opensslVersion ? { openssl: H.opensslVersion.split(' ')[1] } : {}) },
  release: { name: 'node-mbt' },
  cwd: H.cwd, uptime: () => (H.now() - start) / 1000,
  ref(value) { applyReference(value, 'ref'); },
  unref(value) { applyReference(value, 'unref'); },
  nextTick(fn, ...args) {
    validateCallback(fn);
    if (!process._exiting) R.enqueue(() => fn(...args));
  },
  hrtime(previous) {
    const t = H.now();
    let seconds = Math.floor(t / 1000);
    let ns = Math.floor((t - seconds * 1000) * 1e6);
    if (previous !== undefined) {
      seconds -= previous[0];
      ns -= previous[1];
      if (ns < 0) { ns += 1e9; seconds--; }
    }
    return [seconds, ns];
  },
  emitWarning(message, options, code, ctor) {
    const warning = message instanceof Error ? message : new Error(message);
    if (!(message instanceof Error))
      warning.name = typeof options === 'string' ? options : options?.type || 'Warning';
    if (!(message instanceof Error)) {
      warning.code = (typeof code === 'string' ? code : options?.code);
      if (typeof options?.detail === 'string') warning.detail = options.detail;
      const constructor = typeof options === 'function' ? options :
        typeof code === 'function' ? code : options?.ctor || ctor;
      if (Error.captureStackTrace)
        Error.captureStackTrace(warning, typeof constructor === 'function' ? constructor : process.emitWarning);
    }
    process.nextTick(() => {
      process.emit('warning', warning);
      const deprecated = warning.name === 'DeprecationWarning';
      if (process.noWarnings || process.env.NODE_NO_WARNINGS === '1' ||
          R.warningFilter?.has(warning.name) || R.warningFilter?.has(warning.code) ||
          (deprecated && process.noDeprecation)) return;
      const tag = warning.code ? '[' + warning.code + '] ' : '';
      const traced = process.traceProcessWarnings || (deprecated && process.traceDeprecation);
      console.error('(node:' + process.pid + ') ' + tag +
                    (traced && warning.stack ? warning.stack : String(warning)));
      if (warning.detail) console.error(warning.detail);
      if (!warningHint && !traced) {
        warningHint = true;
        const flag = deprecated ? '--trace-deprecation' : '--trace-warnings';
        console.error('(Use `node ' + flag + ' ...` to show where the warning was created)');
      }
    });
  },
  exit(code) {
    if (code !== undefined) process.exitCode = code;
    if (!process._exiting) {
      process._exiting = true;
      process.emit('exit', process.exitCode ?? 0);
    }
    R.flushTraces?.();
    H.exit(process.exitCode ?? 0);
  },
  getBuiltinModule(name) { return R.builtins[name.replace(/^node:/, '')]; },
});
process.hrtime.bigint = () => BigInt(Math.floor(H.now() * 1e6));
Object.defineProperty(process, 'exitCode', {
  enumerable: true,
  get() { return exitCode; },
  set(v) {
    if (v == null) { exitCode = undefined; return; }
    if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(+v)) v = +v;
    if (typeof v !== 'number')
      throw Object.assign(new TypeError('Invalid exit code'), { code: 'ERR_INVALID_ARG_TYPE' });
    if (!Number.isInteger(v))
      throw Object.assign(new RangeError('Invalid exit code'), { code: 'ERR_OUT_OF_RANGE' });
    exitCode = v;
  }
});
function output(fd) {
  const out = new EventEmitter();
  out.fd = fd;
  out.writable = true;
  out.write = (chunk, encoding, callback) => {
    if (typeof encoding === 'function') callback = encoding;
    H.write(fd, chunk);
    if (callback) process.nextTick(callback);
    return true;
  };
  return out;
}
process.stdout = output(1);
process.stderr = output(2);
function format(...args) {
  return R.builtins.util?.format ? R.builtins.util.format(...args) :
    args.map(x => x !== null && typeof x === 'object' ? JSON.stringify(x) : String(x)).join(' ');
}
function log(...args) { process.stdout.write(format(...args) + '\n'); }
function error(...args) { process.stderr.write(format(...args) + '\n'); }
globalThis.console = R.builtins.console = {
  log, info: log, debug: log, error, warn: error, dir: log,
  assert(value, ...args) { if (!value) error('Assertion failed' + (args.length ? ': ' + format(...args) : '')); },
  trace(...args) { error('Trace: ' + format(...args) + '\n' + new Error().stack); }
};
globalThis.queueMicrotask = fn => {
  validateCallback(fn);
  H.microtask(fn);
};
globalThis.performance = { now: () => H.now() - start, timeOrigin: H.processEpoch };

R.timeoutMax = 2147483647;
const handles = new Map();
const resources = new Set();
const requests = new Set();
const completed = [];
const hasTicks = R.needsTicks;
// A request stays active across microtasks spawned by its completion.
// Only internal release functions are registered here.
R.afterCheckpoint = release => { completed.push(release); };
R.needsTicks = () => {
  if (hasTicks()) return true;
  while (completed.length) completed.pop()();
  return false;
};
let firing;
// A wrapper can already be visible during argument validation, before
// there is any native operation keeping its owner alive. Reporting those
// handles must not retain abandoned owners after a synchronous exception.
const collectedHandles = new FinalizationRegistry(resource => resources.delete(resource));
function weakHandle(ref, type, isReferenced) {
  return {
    type,
    get owner() { return ref.deref(); },
    referenced() {
      const owner = ref.deref();
      return owner !== undefined && isReferenced(owner);
    },
  };
}
function trackedHandle(resource, weak) {
  const release = () => {
    if (weak) collectedHandles.unregister(resource);
    return resources.delete(resource);
  };
  // When a port moves to another realm, retain its position in the active
  // list without making the old JS wrapper immortal. Reuse the same weak
  // descriptor as wrappers awaiting native initialization.
  release.weaken = isReferenced => {
    if (weak || !resources.has(resource)) return;
    const owner = resource.owner;
    const replacement = weakHandle(new WeakRef(owner), resource.type, isReferenced);
    Object.defineProperties(resource, Object.getOwnPropertyDescriptors(replacement));
    collectedHandles.register(owner, resource, resource);
    weak = true;
  };
  return release;
}
R.trackHandle = (owner, type, referenced, options) => {
  const weak = !!options?.weak;
  const resource = weak ? weakHandle(new WeakRef(owner), type, referenced) : {owner, type, referenced};
  resources.add(resource);
  if (weak) collectedHandles.register(owner, resource, resource);
  return trackedHandle(resource, weak);
};
R.trackRequest = (request, type) => {
  const item = {request, type};
  requests.add(item);
  return () => requests.delete(item);
};
process._getActiveHandles = () => {
  const result = R.fsActiveHandles?.() ?? [];
  for (const h of resources) if (h.referenced()) result.push(h.owner);
  return result;
};
process._getActiveRequests = () => {
  const result = R.fsActiveRequests?.() ?? [];
  for (const item of requests) result.push(item.request);
  return result;
};
process.getActiveResourcesInfo = function getActiveResourcesInfo() {
  const result = R.fsActiveResources?.() ?? [];
  for (const item of requests) result.push(item.type);
  for (const h of resources) if (h.referenced()) result.push(h.type);
  const immediates = R.immediateRefs();
  const timers = R.refs() - immediates + (firing?._ref && firing._onTimeout ? 1 : 0);
  for (let i = 0; i < timers; i++) result.push('Timeout');
  for (let i = 0; i < immediates; i++) result.push('Immediate');
  return result;
};
class Handle {
  constructor(fn, delay, args, repeat, immediate) {
    validateCallback(fn);
    this._onTimeout = fn;
    this._timerArgs = args;
    this._idleTimeout = delay;
    this._repeat = repeat;
    this._immediate = immediate;
    this._ref = true;
    this._destroyed = false;
    this._arm();
  }
  _arm() {
    const deadline = this._immediate ? -1 : H.now() + this._idleTimeout;
    this._destroyed = false;
    this._id = R.schedule(() => {
      handles.delete(this._id);
      if (this._repeat) this._arm();
      else this._destroyed = true;
      const previous = firing;
      if (!this._immediate && !this._repeat) firing = this;
      try { this._onTimeout.apply(this, this._timerArgs); }
      finally { firing = previous; }
    }, deadline, this._ref, this);
    handles.set(this._id, this);
  }
  ref() { this._ref = true; R.reference(this._id, true); return this; }
  unref() { this._ref = false; R.reference(this._id, false); return this; }
  hasRef() { return this._ref; }
  refresh() {
    if (this._onTimeout) {
      R.cancel(this._id);
      handles.delete(this._id);
      this._arm();
    }
    return this;
  }
  close() {
    R.cancel(this._id);
    handles.delete(this._id);
    this._onTimeout = null;
    this._destroyed = true;
    return this;
  }
  [Symbol.toPrimitive]() { return this._id; }
}
if (Symbol.dispose) Handle.prototype[Symbol.dispose] = function() { this.close(); };
function duration(ms) {
  ms = Number(ms);
  if (ms > R.timeoutMax) {
    // Emit TimeoutOverflowWarning when clamping timers above INT32_MAX to 1ms,
    // matching Node.js timers and async child_process timeout behavior.
    process.emitWarning(
      ms + ' does not fit into a 32-bit signed integer.\nTimeout duration was set to 1.',
      'TimeoutOverflowWarning'
    );
    return 1;
  }
  return ms >= 1 ? Math.trunc(ms) : 1;
}
function cancel(timer) {
  if (timer instanceof Handle) timer.close();
  else if (typeof timer === 'number' || typeof timer === 'string') handles.get(+timer)?.close();
}
const timers = R.builtins.timers = {
  setTimeout(fn, ms, ...args) { return new Handle(fn, duration(ms), args, false, false); },
  setInterval(fn, ms, ...args) { return new Handle(fn, duration(ms), args, true, false); },
  setImmediate(fn, ...args) { return new Handle(fn, 0, args, false, true); },
  clearTimeout: cancel, clearInterval: cancel, clearImmediate: cancel
};
Object.assign(globalThis, timers);
function later(schedule, value, { signal, ref = true } = {}) {
  return new Promise((resolve, reject) => {
    function abort() {
      cancel(handle);
      const e = new Error('The operation was aborted', { cause: signal.reason });
      e.name = 'AbortError';
      e.code = 'ABORT_ERR';
      reject(e);
    }
    const handle = schedule(() => {
      signal?.removeEventListener('abort', abort);
      resolve(value);
    });
    if (!ref) handle.unref();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}
const promises = timers.promises = R.builtins['timers/promises'] = {
  setTimeout(ms, value, opts) { return later(cb => setTimeout(cb, ms), value, opts); },
  setInterval(ms, value, opts) { return R.promiseInterval(setInterval, clearInterval, ms, value, opts); },
  setImmediate(value, opts) { return later(setImmediate, value, opts); },
  scheduler: {
    wait(ms, opts) { return promises.setTimeout(ms, undefined, opts); },
    yield() { return promises.setImmediate(); }
  }
};
setTimeout[Symbol.for('nodejs.util.promisify.custom')] = promises.setTimeout;
setImmediate[Symbol.for('nodejs.util.promisify.custom')] = promises.setImmediate;
R.formatUncaught = error => {
  const prefix = R.typeScript?.diagnostic?.(error) ?? '';
  let text = R.builtins.util.inspect(error, {colors:false, customInspect:false, depth:4});
  if (R.isCodedError?.(error) && typeof error.code === 'string' &&
      text.startsWith(error.name + ': ')) {
    text = error.name + ' [' + error.code + ']' + text.slice(error.name.length);
  }
  return prefix + text;
};
let captureCallback = null;
process.hasUncaughtExceptionCaptureCallback = () => captureCallback !== null;
process.setUncaughtExceptionCaptureCallback = fn => {
  if (fn !== null && typeof fn !== 'function')
    throw R.invalidArgType('fn', 'function or null', fn);
  if (fn && captureCallback) throw R.codedError(
    new Error('`process.setupUncaughtExceptionCapture()` was called while a capture callback was already active'),
    'ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET');
  captureCallback = fn;
};
process._fatalException = (err, fromPromise) => {
  const origin = fromPromise ? 'unhandledRejection' : 'uncaughtException';
  process.emit('uncaughtExceptionMonitor', err, origin);
  if (captureCallback) {
    captureCallback(err);
    return true;
  }
  if (process.emit('uncaughtException', err, origin)) return true;
  if (!process._exiting) {
    process._exiting = true;
    process.exitCode = 1;
    try { process.emit('exit', 1); } catch {}
  }
  return false;
};
R.uncaught = (err, origin) => process._fatalException(err, origin === 'unhandledRejection');
R.beforeExit = () => { process.emit('beforeExit', process.exitCode ?? 0); };
const pendingUnhandled = new WeakMap();
const rejectionCause = 'This error originated either by throwing inside of an async function without a catch block, ' +
  'or by rejecting a promise which was not handled with .catch().';
// Do not coerce arbitrary guest objects or read a custom toString getter
// while reporting a failed promise.
function describeReason(reason) {
  if (reason === null || !['object', 'function'].includes(typeof reason)) return String(reason);
  try {
    if (R.builtins.util.types.isProxy(reason)) return '#<Object>';
    if (Array.isArray(reason)) return '[object Array]';
    if (reason instanceof RegExp) return '[object RegExp]';
    const prototype = Object.getPrototypeOf(reason);
    if (!prototype) return '[object Object]';
    const ctor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
    const name = typeof ctor === 'function' && Object.getOwnPropertyDescriptor(ctor, 'name')?.value;
    if (name && typeof name === 'string') return '#<' + name + '>';
  } catch {}
  return '#<Object>';
}
R.rejection = (reason, promise, id) => {
  pendingUnhandled.set(promise, id);
  const warn = () => {
    const type = 'UnhandledPromiseRejectionWarning';
    let detail;
    try { if (typeof reason?.stack === 'string') detail = reason.stack; } catch {}
    process.emitWarning(detail ?? describeReason(reason), type);
    process.emitWarning('Unhandled promise rejection. ' + rejectionCause +
      ' To terminate the node process on unhandled promise rejection, use the CLI flag ' +
      '`--unhandled-rejections=strict` (see https://nodejs.org/api/cli.html#cli_unhandled_rejections_mode). ' +
      '(rejection id: ' + id + ')', type);
  };
  const escalate = () => {
    let error;
    try {
      if (reason && (typeof reason === 'object' || typeof reason === 'function') && 'stack' in reason)
        error = reason;
    } catch {}
    error ??= Object.assign(new Error(rejectionCause + ' The promise rejected with the reason "' +
      describeReason(reason) + '".'), {name:'UnhandledPromiseRejection', code:'ERR_UNHANDLED_REJECTION'});
    try {
      if (R.uncaught(error, 'unhandledRejection')) return true;
    } catch (failed) {
      H.fatal(failed, true);
      return false;
    }
    H.fatal(error, false);
    return false;
  };
  const notify = () => process.emit('unhandledRejection', reason, promise);
  if (R.rejectionPolicy.dispatch(R.rejectionMode || 'throw', notify, escalate, warn)) process.exitCode = 1;
};
R.rejectionHandled = promise => {
  if (!pendingUnhandled.has(promise)) return;
  const id = pendingUnhandled.get(promise);
  pendingUnhandled.delete(promise);
  if (!process.emit('rejectionHandled', promise)) process.emitWarning(Object.assign(
    new Error('Promise rejection was handled asynchronously (rejection id: ' + id + ')'),
    {name:'PromiseRejectionHandledWarning', id}));
};
R.exit = () => {
  R.loopExit = H.now() - start;
  if (R.entryPending && !process.exitCode) {
    process.exitCode = 13;
    if (!process.noWarnings && process.env.NODE_NO_WARNINGS !== '1') {
      for (const [name, source, line, col] of H.pendingModules(R.entryPending)) {
        const text = source.split(/\r\n?|\n|\u2028|\u2029/)[line-1] ?? '';
        const pad = text.slice(0, Math.max(0, col-1)).replace(/[^\t]/g,' ');
        process.stderr.write('Warning: Detected unsettled top-level await at ' + name + ':' + line +
          '\n' + text + '\n' + pad + '^\n\n\n\n');
      }
    }
  }
  process.exit();
};

// The first read starts libuv work. Merely obtaining the stream (for
// example to inspect isTTY) must not keep a command alive.
let stdin;
Object.defineProperty(process, 'stdin', { enumerable: true, configurable: true,
  get() {
    if (!stdin) stdin = R.builtins.tty.isatty(0) ? new R.builtins.tty.ReadStream(0)
      : R.builtins.fs.createReadStream(null, { fd: 0, autoClose: false });
    return stdin;
  }
});
process.openStdin = () => { process.stdin.resume(); return process.stdin; };
