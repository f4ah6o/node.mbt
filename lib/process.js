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
let exitCode;
function outOfRange(name, constraint, received) {
  const text = R.builtins.util.inspect(received, {
    numericSeparator: Number.isInteger(received) && Math.abs(received) > 2 ** 32,
  });
  return R.codedError(new RangeError('The value of "' + name +
    '" is out of range. It must be ' + constraint + '. Received ' + text), 'ERR_OUT_OF_RANGE');
}
function writeExitTrace(code, boundary) {
  // Write directly to fd 2 even when a Worker has its own stderr stream.
  // Capture actual frames without invoking user-defined Error formatters.
  try {
    const id = H.threadId ? ', thread:' + H.threadId : '';
    let warning = '(node:' + H.pid + id + ') WARNING: Exited the environment with code ' + code + '\n';
    const frames = H.callSites(boundary, Math.max(0, R.exitTraceLimit ?? 10));
    for (const frame of frames) {
      const location = frame.scriptName + ':' + frame.lineNumber + ':' + frame.columnNumber;
      warning += '    at ' + (frame.functionName ? frame.functionName + ' (' + location + ')' : location) + '\n';
    }
    H.write(2, warning + '\n');
  } catch { /* Diagnostics must not prevent an explicit exit. */ }
}
function emitExit() {
  if (process._exiting) return;
  process._exiting = true;
  process.emit('exit', exitCode ?? 0);
}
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
  version: 'v26.15.0',
  versions: { node: '26.15.0', quickjs: '2026-06-04', uv: H.uvVersion, node_mbt: '0.1.0',
    ...(H.opensslVersion ? { openssl: H.opensslVersion.split(' ')[1] } : {}) },
  release: { name: 'node-mbt' },
  cwd: H.cwd, uptime: () => (H.now() - start) / 1000,
  ref(value) { applyReference(value, 'ref'); },
  unref(value) { applyReference(value, 'unref'); },
  nextTick(fn, ...args) {
    validateCallback(fn);
    if (!process._exiting) R.enqueue(() => Reflect.apply(fn, undefined, args));
  },
  hrtime(previous) {
    const t = H.now();
    let seconds = Math.floor(t / 1000);
    let ns = Math.floor((t - seconds * 1000) * 1e6);
    if (previous !== undefined) {
      if (!Array.isArray(previous))
        throw R.codedError(new TypeError('The "time" argument must be an instance of Array. Received ' +
          R.received(previous)), 'ERR_INVALID_ARG_TYPE');
      if (previous.length !== 2) throw outOfRange('time', 2, previous.length);
      seconds -= previous[0];
      ns -= previous[1];
      if (ns < 0) { ns += 1e9; seconds--; }
    }
    return [seconds, ns];
  },
  exit(code) {
    if (arguments.length) process.exitCode = code;
    emitExit();
    process.reallyExit(exitCode ?? 0);
  },
  reallyExit(code) {
    R.flushTraces?.();
    if (R.optionsParsed && R.traceExit) {
      code |= 0;
      writeExitTrace(code, exitBoundary);
    }
    H.exit(code);
  },
  getBuiltinModule(name) { return R.builtins[name.replace(/^node:/, '')]; },
});
const exitBoundary = process.reallyExit;
function titlePrimitive(value) {
  const primitive = arg => arg === null || (typeof arg !== 'object' && typeof arg !== 'function');
  if (primitive(value)) return value;
  const convert = value[Symbol.toPrimitive];
  if (convert != null) {
    const result = Reflect.apply(convert, value, ['string']);
    if (primitive(result)) return result;
  } else {
    for (const key of ['toString', 'valueOf']) {
      const method = value[key];
      if (typeof method !== 'function') continue;
      const result = Reflect.apply(method, value, []);
      if (primitive(result)) return result;
    }
  }
  throw new TypeError('Cannot convert object to primitive value');
}
Object.defineProperty(process, 'title', {
  enumerable: true, configurable: true,
  get() { return H.processTitle() ?? H.argv[0]; },
  set(value) {
    // A Worker reads the live process title until its first local assignment.
    if (H.threadId) {
      Object.defineProperty(process, 'title', { value, writable: true, enumerable: true, configurable: true });
    } else {
      try {
        value = titlePrimitive(value);
        if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
      } catch (error) {
        // A failed conversion clears the OS title, even if a conversion
        // hook assigned its own title before throwing.
        H.processTitle('');
        throw error;
      }
      H.processTitle(value);
    }
  },
});
process.hrtime.bigint = () => BigInt(Math.floor(H.now() * 1e6));
Object.defineProperty(process, 'exitCode', {
  enumerable: true,
  get() { return exitCode; },
  set(v) {
    if (v == null) { exitCode = undefined; return; }
    if (typeof v === 'string' && v !== '' && !Number.isNaN(+v)) v = +v;
    if (typeof v !== 'number') throw R.invalidArgType('code', 'number', v);
    if (!Number.isInteger(v)) throw outOfRange('code', 'an integer', v);
    if (!Number.isSafeInteger(v))
      throw outOfRange('code', '>= -9007199254740991 && <= 9007199254740991', v);
    // Node stores the public value in a signed 32-bit exit-status field.
    exitCode = v | 0;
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
  const timers = R.refs() - immediates + (R.firingTimerRef?.() ?? 0);
  for (let i = 0; i < timers; i++) result.push('Timeout');
  for (let i = 0; i < immediates; i++) result.push('Immediate');
  return result;
};
R.formatUncaught = error => {
  const prefix = R.moduleDiagnostic?.(error) ?? R.typeScript?.diagnostic?.(error) ?? '';
  let text = R.builtins.util.inspect(error, {colors:false, customInspect:false, depth:4});
  if (R.isCodedError?.(error) && typeof error.code === 'string' &&
      text.startsWith(error.name + ': ')) {
    text = error.name + ' [' + error.code + ']' + text.slice(error.name.length);
  }
  return prefix + text + (R.extraFatalInfo ? '\n\nNode.js ' + process.version : '');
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
    R.resumeTicks();
    return true;
  }
  if (process.emit('uncaughtException', err, origin)) {
    R.resumeTicks();
    return true;
  }
  if (!process._exiting) {
    process._exiting = true;
    process.exitCode = 1;
    try { process.emit('exit', 1); } catch {}
  }
  return false;
};
let missingFatalHandler = false;
R.uncaught = (err, origin) => {
  const handler = process._fatalException;
  missingFatalHandler = typeof handler !== 'function';
  return !missingFatalHandler && Reflect.apply(handler, process, [err, origin === 'unhandledRejection']);
};
R.uncaughtStatus = () => missingFatalHandler ? 6 : exitCode ?? 1;
// Startup ticks and Promise reactions finish before this boundary. Trace
// diagnostics go straight to fd 2, independent of emitWarning and stdio hooks.
R.enterLoop = () => {
  if (R.enableSyncIOTrace) R.traceSyncIO = R.printSyncIOTrace;
};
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
  R.traceSyncIO = undefined;
  R.loopExit = H.now() - start;
  if (R.entryPending && !process.exitCode) {
    process.exitCode = 13;
    if (!R.noWarnings && process.env.NODE_NO_WARNINGS !== '1') {
      for (const [name, source, line, col] of H.moduleLocations(R.entryPending)) {
        const text = source.split(/\r\n?|\n|\u2028|\u2029/)[line-1] ?? '';
        const pad = text.slice(0, Math.max(0, col-1)).replace(/[^\t]/g,' ');
        process.stderr.write('Warning: Detected unsettled top-level await at ' + name + ':' + line +
          '\n' + text + '\n' + pad + '^\n\n\n\n');
      }
    }
  }
  // Natural shutdown must not re-enter a patched reallyExit hook.
  emitExit();
  R.flushTraces?.();
  H.exit(exitCode ?? 0);
};

// The first read starts libuv work. Merely obtaining the stream (for
// example to inspect isTTY) must not keep a command alive.
let stdin;
Object.defineProperty(process, 'stdin', { enumerable: true, configurable: true,
  get() {
    if (!stdin) {
      if (R.builtins.tty.isatty(0)) {
        stdin = new R.builtins.tty.ReadStream(0);
        stdin.fd = 0;
        stdin._handle.reading = false;
        // A pause that survives the current turn must release libuv's read
        // request. A synchronous pause/resume pair must not lose the read.
        stdin.on('pause', () => process.nextTick(() => {
          const handle = stdin._handle;
          if (!handle?.reading || stdin.readableFlowing) return;
          stdin._readableState.reading = false;
          handle.reading = false;
          handle.readStop();
        }));
      } else stdin = R.builtins.fs.createReadStream(null, { fd: 0, autoClose: false });
    }
    return stdin;
  }
});
process.openStdin = () => { process.stdin.resume(); return process.stdin; };
