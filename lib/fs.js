// The MoonBit transfer protocol owns open/read/write/flush/close transitions.
// Keep byte views, callbacks and error objects inside this JS context.
const F = R.fsCore;
const nativeSync = H.fsSync;
const nativeAsync = H.fsAsync;
const nativePromise = H.fsPromise;
const promiseCallbacks = new WeakSet();
const { AsyncResource } = R.builtins.async_hooks;
// A request remains visible through the callback's entire microtask
// checkpoint. The next host completion must see only unfinished requests.
class FSReqCallback {
  constructor(oncomplete) { this.oncomplete = oncomplete; }
}
class FSReqPromise {
  constructor(promise) { this.promise = promise; }
}
class FileHandleCloseReq {}
const requests = R.fsRequests;
const needsTicks = R.needsTicks;
R.needsTicks = () => {
  if (needsTicks()) return true;
  requests.drain();
  return false;
};
function dispatchRequest(dispatch, name, callback, args, request, signal) {
  const type = request instanceof FSReqCallback ? 'FSReqCallback' :
    request instanceof FSReqPromise ? 'FSReqPromise' : '';
  const ticket = requests.start(request, type);
  let id, subscription;
  const cancel = () => {
    if (!requests.cancel(ticket)) return;
    if (id !== undefined) H.fsCancel(id);
    callback(abortError(signal));
  };
  try {
    if (signal) subscription = R.builtins.events.addAbortListener(signal, cancel);
    id = dispatch(name, (error, result) => {
      subscription?.[Symbol.dispose]();
      if (!requests.finish(ticket)) return;
      callback(error, result);
    }, ...args);
  } catch (error) {
    requests.discard(ticket);
    subscription?.[Symbol.dispose]();
    throw error;
  }
}
R.fsActiveRequests = () => {
  const result = [];
  requests.visit(request => result.push(request));
  return result;
};
const constants = H.fsConstants;
const fs = {};
const promises = {};
for (const name of ['COPYFILE_EXCL', 'COPYFILE_FICLONE', 'COPYFILE_FICLONE_FORCE']) {
  constants[name] = constants['UV_FS_' + name];
}
Object.freeze(constants);
fs.constants = promises.constants = constants;
fs.promises = promises;

if (H.threadId) H.fsTrackDescriptors(true, (fd, duplicate) => {
  const reason = duplicate ? 'opened in unmanaged mode twice' : 'closed but not opened in unmanaged mode';
  process.emitWarning('File descriptor ' + fd + ' ' + reason);
});

function coded(error, code) {
  error.code = code;
  return error;
}
function invalid(name, expected) {
  return coded(new TypeError('The "' + name + '" argument must be ' + expected), 'ERR_INVALID_ARG_TYPE');
}
function bad(name) {
  return coded(new TypeError('Invalid value for "' + name + '"'), 'ERR_INVALID_ARG_VALUE');
}
function outOfRange(name, allowed, value) {
  const grouped = (typeof value === 'bigint' || Number.isInteger(value)) &&
    (value > 0x100000000 || value < -0x100000000);
  const given = grouped ? R.builtins.util.inspect(value, { numericSeparator: true }) :
    typeof value === 'bigint' ? value + 'n' : String(value);
  return coded(new RangeError('The value of "' + name + '" is out of range. It must be ' +
    allowed + '. Received ' + given), 'ERR_OUT_OF_RANGE');
}
function integer(value, name, min = 0, max = 0x7fffffff) {
  if (typeof value !== 'number') throw R.invalidArgType(name, 'number', value);
  if (!Number.isInteger(value)) throw outOfRange(name, 'an integer', value);
  if (value < min || value > max) throw outOfRange(name, '>= ' + min + ' && <= ' + max, value);
  return value;
}
function validateCallback(cb, name = 'cb') {
  if (typeof cb !== 'function') throw R.invalidArgType(name, 'function', cb);
  return cb;
}
function validateSignal(signal) {
  if (signal !== undefined && (signal === null || typeof signal !== 'object' || !('aborted' in signal))) {
    throw coded(new TypeError('The "options.signal" property must be an instance of AbortSignal. Received ' +
      R.received(signal)), 'ERR_INVALID_ARG_TYPE');
  }
}
function abortError(signal) {
  const err = coded(new Error('The operation was aborted'), 'ABORT_ERR');
  err.name = 'AbortError';
  if (signal && signal.reason !== undefined) err.cause = signal.reason;
  return err;
}
function pathOf(value, name = 'path') {
  if (typeof value === 'string') {
    if (value.includes('\0')) throw bad(name);
  } else if (value instanceof Uint8Array) {
    if (value.includes(0)) throw bad(name);
  } else if (R.builtins.url?.URL && value instanceof R.builtins.url.URL) {
    return pathOf(R.builtins.url.fileURLToPath(value), name);
  } else {
    throw R.invalidArgType(name, 'string or an instance of Buffer or URL', value);
  }
  return value;
}
const descriptor = fd => integer(fd, 'fd');
function fdOrPath(value) {
  return Number.isInteger(value) ? descriptor(value) : pathOf(value);
}
function flags(value = 'r') {
  if (value === null) value = 'r';
  if (typeof value === 'number') return integer(value, 'flags', -2147483648);
  const mask = typeof value === 'string' ? F.flags(value, key => constants[key]) : -1;
  if (mask < 0) {
    throw coded(new TypeError("The argument 'flags' is invalid. Received " +
      R.builtins.util.inspect(value)), 'ERR_INVALID_ARG_VALUE');
  }
  return mask;
}
function mode(value, fallback) {
  if (value == null && fallback !== undefined) return fallback;
  if (typeof value === 'string') {
    if (!/^[0-7]+$/.test(value)) {
      throw coded(new TypeError("The argument 'mode' must be a 32-bit unsigned integer or an octal string. Received " +
        R.builtins.util.inspect(value)), 'ERR_INVALID_ARG_VALUE');
    }
    value = parseInt(value, 8);
  }
  return integer(value, 'mode', 0, 0xffffffff);
}
function objectOptions(opts) {
  if (opts === undefined) return {};
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw R.invalidArgType('options', 'object', opts);
  }
  return opts;
}
function options(value) {
  if (value == null) return {};
  if (typeof value === 'string') return { encoding: value };
  if (typeof value !== 'object') throw invalid('options', 'a string or object');
  return value;
}
function encoding(value, fallback) {
  if (value == null || value === '') return fallback;
  if (value !== 'buffer' && !Buffer.isEncoding(value)) {
    const received = R.builtins.util.inspect(value);
    throw coded(new TypeError("The argument 'encoding' is invalid encoding. Received " +
      received), 'ERR_INVALID_ARG_VALUE');
  }
  return value;
}
function bytes(value) {
  if (!ArrayBuffer.isView(value)) throw invalid('buffer', 'an ArrayBufferView');
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}
function dataBytes(value, codec) {
  if (typeof value === 'string') return Buffer.from(value, codec || 'utf8');
  if (!ArrayBuffer.isView(value)) throw invalid('data', 'a string or ArrayBufferView');
  return bytes(value);
}
function decode(value, codec) {
  const buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return !codec || codec === 'buffer' ? buffer : buffer.toString(codec);
}
function timestamp(value, name) {
  if (value instanceof Date) return value.getTime() / 1000;
  if (typeof value === 'string' && value.trim()) value = Number(value);
  if (!Number.isFinite(value)) throw invalid(name, 'a finite number, string or Date');
  return value < 0 ? Date.now() / 1000 : value;
}
fs._toUnixTimestamp = function toUnixTimestamp(value) { return timestamp(value, 'time'); };
// Linux has no lchmod syscall. The Promise API reports that explicitly.
fs.lchmod = fs.lchmodSync = undefined;
promises.lchmod = async (path, permissions) => {
  throw coded(new Error('The lchmod() method is not implemented'), 'ERR_METHOD_NOT_IMPLEMENTED');
};

// Errors re-enter the generator so a failed operation can still close an owned
// descriptor. Never catch an exception from the final user callback.
function syncRequest(request) {
  if (request[0] === 'flushFile') return fs.fsyncSync(request[1]);
  if (request[0] === 'opendir') return makeCursor(nativeSync(...request));
  if (request[0] !== 'predicate') return nativeSync(...request);
  const [, fn, ...args] = request;
  const result = fn(...args);
  if (result && typeof result.then === 'function') {
    throw coded(new TypeError('Expected boolean to be returned from the "filter" function' +
      ' but got an instance of Promise.'), 'ERR_INVALID_RETURN_VALUE');
  }
  return result;
}
function sync(task) {
  let step = task.next();
  while (!step.done) {
    let result;
    try {
      result = syncRequest(step.value);
    } catch (err) {
      step = task.throw(err);
      continue;
    }
    step = task.next(result);
  }
  return step.value;
}
function asyncRequest([name, ...args], advance, promised = false, aggregate = false, signal) {
  if (name === 'retryDelay') {
    setTimeout(advance, args[0]);
    return;
  }
  if (name === 'predicate') {
    const fn = args.shift();
    Promise.resolve().then(() => fn(...args)).then(value => advance(null, value), advance);
    return;
  }
  try {
    if (name === 'flushFile') {
      if (!promised) return fs.fsync(args[0], advance);
      name = 'fsync';
    }
    if (aggregate) return R.fsDispatch(name, advance, ...args);
    if (name === 'opendir') {
      const done = R.captureAsync(advance, 'FSREQCALLBACK');
      return dispatchRequest(R.fsDispatch, name, (err, id) => {
        done(err, err ? undefined : makeCursor(id));
      }, args, new FSReqCallback(done));
    }
    if (promised) {
      const { promise, resolve, reject } = Promise.withResolvers();
      dispatchRequest(nativePromise, name, (error, result) => {
        if (error) reject(error);
        else resolve(result);
      }, args, new FSReqPromise(promise), signal);
      promise.then(value => advance(null, value), advance);
    } else {
      dispatchRequest(nativeAsync, name, advance, args, new FSReqCallback(advance), signal);
    }
  } catch (err) {
    process.nextTick(advance, err);
  }
}
const snapshotWrite = Symbol('snapshot write');
function submit(task, cb, includeUndefined = false, promised = promiseCallbacks.has(cb)) {
  validateCallback(cb);
  let initial = true, aggregate = false;
  function advance(error, result) {
    let step;
    try {
      step = error ? task.throw(error) : task.next(result);
    } catch (err) {
      if (initial) {
        if (err.code === 'ABORT_ERR') process.nextTick(cb, err);
        else throw err;
      } else cb(err);
      return;
    }
    if (step.done) {
      const args = step.value === undefined && !includeUndefined ? [null] : [null, step.value];
      if (initial) process.nextTick(cb, ...args);
      else cb(...args);
      return;
    }
    if (initial) step.value[snapshotWrite]?.();
    if (initial && step.value.aggregate) {
      // One whole-file operation has one observable request. Its individual
      // open, stat, transfer and close completions stay inside the adapter.
      aggregate = true;
      cb = R.captureAsync(cb, 'FSREQCALLBACK');
    }
    initial = false;
    const signal = step.value.abortable?.signal;
    if (signal !== undefined) {
      validateSignal(signal);
      if (signal.aborted) return cb(abortError(signal));
    }
    asyncRequest(step.value, advance, step.value.promised ?? promised, aggregate, signal);
  }
  advance();
}
function asPromise(fn, ...args) {
  return new Promise((resolve, reject) => {
    const done = (err, result) => err ? reject(err) : resolve(result);
    promiseCallbacks.add(done);
    fn(...args, done);
  });
}
// Keep the formal arity visible to callback adapters. A signature with an
// optional first option (stat, ftruncate) ends before its callback argument.
function arity(fn, count) {
  Object.defineProperty(fn, 'length', { value: count, configurable: true });
  return fn;
}
function define(name, create, promise = true, count = create.length, callbackCount = count + 1) {
  fs[name + 'Sync'] = (...args) => sync(create(...args));
  fs[name] = (...args) => {
    if (name === 'close' && (args.length < 2 || args[1] === undefined)) {
      args = [args[0], error => { if (error) throw error; }];
    }
    // Node validates mode and length before checking for a callback.
    if ((name === 'chmod' || name === 'fchmod') && typeof args[args.length - 1] !== 'function') {
      mode(args[1]);
    }
    if ((name === 'truncate' || name === 'ftruncate') && args[1] !== undefined &&
        typeof args[1] !== 'function' && typeof args[args.length - 1] !== 'function') {
      integer(args[1], 'len', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    }
    if (name === 'opendir' && args.length < 3 && typeof args[1] !== 'function') {
      throw R.invalidArgType('callback', 'function', undefined);
    }
    const cb = validateCallback(args.pop(), name === 'opendir' ? 'callback' : 'cb');
    if ((name === 'stat' || name === 'lstat' || name === 'fstat') && promiseCallbacks.has(cb)) {
      objectOptions(args[1]);
    }
    const include = name === 'stat' || name === 'lstat' ||
      (name === 'mkdir' && args[1]?.recursive === true);
    submit(create(...args), cb, include);
  };
  arity(fs[name + 'Sync'], count);
  arity(fs[name], callbackCount);
  if (promise) {
    const width = name === 'opendir' ? callbackCount :
      name === 'access' || name === 'truncate' ? 1 : count;
    promises[name] = arity((...args) => asPromise(fs[name], ...args), width);
  }
}
function simple(name, operation, convert, promise = true, callbackCount) {
  define(name, function* (...args) {
    return yield [operation, ...convert(...args)];
  }, promise, convert.length, callbackCount);
}

function transferOptions(opts, read = false) {
  const signal = opts.signal;
  validateSignal(signal);
  if (!read && opts.flush != null && typeof opts.flush !== 'boolean') {
    throw R.invalidArgType('options.flush', 'boolean', opts.flush);
  }
  return signal;
}
function readTarget(value, fromFactory) {
  if (ArrayBuffer.isView(value)) return bytes(value);
  const suffix = fromFactory ? '()' : '';
  const factory = fromFactory ? '' : 'of type function or ';
  throw coded(new TypeError('The "options.buffer' + suffix + '" property must be ' + factory +
    'an instance of Buffer, TypedArray, or DataView. Received ' + R.received(value)),
    'ERR_INVALID_ARG_TYPE');
}
function targetTooSmall(length, size, factory) {
  const name = factory ? 'options.buffer().byteLength' : 'options.buffer.byteLength';
  const reason = size ? 'is smaller than the file size of ' + size + ' bytes' :
    'is too small to contain the entire file';
  return coded(new TypeError("The property '" + name + "' " + reason + '. Received ' + length),
    'ERR_INVALID_ARG_VALUE');
}
function* whole(read, append, file, data, value, callKind) {
  const input = fdOrPath(file);
  const opts = options(value);
  const codec = encoding(opts.encoding, read ? null : 'utf8');
  const own = typeof input !== 'number';
  const mask = flags(opts.flag ?? (read ? 'r' : append ? 'a' : 'w'));
  const permissions = read ? 0o666 : mode(opts.mode, 0o666);
  const supplied = transferOptions(opts, read);
  // Sync APIs validate the signal but do not subscribe to cancellation.
  const signal = callKind === 'sync' ? undefined : supplied;
  const requested = read ? opts.buffer : undefined;
  const factory = typeof requested === 'function';
  if (requested !== undefined && !factory && !ArrayBuffer.isView(requested)) readTarget(requested, false);
  let target;
  let payload = read ? null : dataBytes(data, codec);
  const task = F.transfer(read, own, payload?.byteLength || 0, !read && opts.flush === true);
  const chunks = [];
  let fd = own ? -1 : input;
  let result = 0;
  let failed = false, failure;
  for (;;) {
    // Accessors supplied by the caller can throw after a successful open.
    // Treat those as cancellation, not a failed open, to release our fd.
    let aborted = false, signalError = false, reason;
    if (!failed && signal) {
      try { aborted = signal.aborted === true; }
      catch (error) { signalError = aborted = true; reason = error; }
    }
    const action = F.step(task, result, failed, aborted);
    if (action === 'done') {
      if (failed) throw failure;
      if (!read) return;
      const data = target ? target.subarray(0, F.position(task)) :
        chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      return decode(data, codec);
    }
    try {
      switch (action) {
        case 'open': {
          const open = ['open', input, mask, permissions];
          // The caller may transfer or resize the backing ArrayBuffer while
          // open is pending. Snapshot just the view submitted for writing.
          // Synchronous calls and already-encoded strings need no extra copy.
          if (!read && typeof data !== 'string') {
            open[snapshotWrite] = () => { payload = new Uint8Array(payload); };
          }
          open.aggregate = read ? requested === undefined : !opts.flush;
          fd = yield open;
          break;
        }
        case 'fstat': {
          const st = yield ['fstat', fd];
          result = F.fileType(st.mode) === constants.UV_DIRENT_FILE ? st.size : 0;
          if (requested !== undefined && result <= 0x7fffffff) {
            target = readTarget(factory ? requested.call(opts, result) : requested, factory);
            if (target.byteLength < result) throw targetTooSmall(target.byteLength, result, factory);
            if (!result) F.boundRead(task, Math.min(0x7fffffff, target.byteLength), callKind === 'callback');
          } else if (!codec || codec === 'buffer') {
            const storage = F.readStorage(result, own, callKind === 'sync', Buffer.poolSize >>> 1);
            if (storage === 'pooled') target = Buffer.allocUnsafe(result);
            else if (storage === 'dedicated') target = Buffer.allocUnsafeSlow(result);
          }
          break;
        }
        case 'probe':
          result = (yield ['read', fd, F.amount(task), -1]).byteLength;
          break;
        case 'overflow':
          throw targetTooSmall(target.byteLength, 0, factory);
        case 'read': {
          const part = yield ['read', fd, F.amount(task), -1];
          result = part.byteLength;
          // An empty FileHandle read returns a zero-length view of its
          // unknown-size buffer, whereas path reads return an empty buffer.
          if (!target && !result && !chunks.length && callKind === 'handle' && !codec) {
            target = Buffer.allocUnsafeSlow(F.amount(task));
          }
          if (target) {
            const start = F.position(task);
            if (start + result > target.byteLength) throw targetTooSmall(target.byteLength, 0, factory);
            target.set(part, start);
          } else if (result) chunks.push(part);
          break;
        }
        case 'write': {
          const start = F.position(task);
          result = yield ['write', fd, payload.subarray(start, start + F.amount(task)), -1];
          break;
        }
        case 'fsync': yield ['flushFile', fd]; break;
        case 'close': yield ['close', fd]; break;
        case 'abort': throw signalError ? reason : abortError(signal);
        case 'tooLarge': throw coded(new RangeError('File is too large for this engine'), 'ERR_FS_FILE_TOO_LARGE');
        case 'noProgress': throw coded(new Error('Write made no progress'), 'EIO');
        default: throw new Error('Unknown fs transfer step ' + action);
      }
    } catch (err) {
      if (!failed) failure = err;
      failed = true;
    }
  }
}
fs.readFileSync = (file, opts) => sync(whole(true, false, file, null, opts, 'sync'));
fs.readFile = (file, opts, cb) => {
  if (cb === undefined) { cb = opts; opts = undefined; }
  submit(whole(true, false, file, null, opts, 'callback'), validateCallback(cb));
};
function readFromHandle(fd, opts) {
  return asPromise(cb => submit(whole(true, false, fd, null, opts, 'handle'), cb, false, true));
}
for (const name of ['writeFile', 'appendFile']) {
  const append = name === 'appendFile';
  fs[name + 'Sync'] = (file, data, opts) => sync(whole(false, append, file, data, opts, 'sync'));
  fs[name] = (file, data, opts, cb) => {
    if (cb === undefined) { cb = opts; opts = undefined; }
    submit(whole(false, append, file, data, opts), validateCallback(cb));
  };
}

simple('open', 'open', (p, flag, permissions) => [pathOf(p), flags(flag), mode(permissions, 0o666)], false);
simple('close', 'close', fd => [descriptor(fd)], false, 1);
simple('fsync', 'fsync', fd => [descriptor(fd)], false);
simple('fdatasync', 'fdatasync', fd => [descriptor(fd)], false);
simple('ftruncate', 'ftruncate', (fd, size = 0) => [descriptor(fd),
  Math.max(0, integer(size, 'len', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER))], false, 1);
define('truncate', function* (p, size) {
  if (size === undefined) size = 0;
  const input = fdOrPath(p);
  const length = Math.max(0, integer(size, 'len', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER));
  if (typeof input === 'number') return yield ['ftruncate', input, length];
  const fd = yield ['open', input, flags('r+'), 0o666];
  try {
    return yield ['ftruncate', fd, length];
  } finally {
    yield ['close', fd];
  }
});
simple('access', 'access', (p, mask) => [pathOf(p), mask === undefined ? constants.F_OK : integer(mask, 'mode', 0, 7)]);
simple('unlink', 'unlink', p => [pathOf(p)]);
simple('rmdir', 'rmdir', (p, value) => {
  const opts = objectOptions(value);
  if (opts.recursive !== undefined) {
    throw coded(new TypeError("The property 'options.recursive' is no longer supported. Received " +
      R.builtins.util.inspect(opts.recursive)), 'ERR_INVALID_ARG_VALUE');
  }
  return [pathOf(p)];
});
simple('rename', 'rename', (a, b) => [pathOf(a, 'oldPath'), pathOf(b, 'newPath')]);
simple('link', 'link', (a, b) => [pathOf(a, 'existingPath'), pathOf(b, 'newPath')]);
simple('symlink', 'symlink', (target, p, type) => {
  const flag = type === 'dir' ? constants.UV_FS_SYMLINK_DIR :
    type === 'junction' ? constants.UV_FS_SYMLINK_JUNCTION : 0;
  return [pathOf(target, 'target'), pathOf(p), flag];
});
simple('copyFile', 'copyfile', (a, b, mask) => [pathOf(a, 'src'), pathOf(b, 'dest'),
  mask === undefined ? 0 : integer(mask, 'mode')]);
simple('chmod', 'chmod', (p, permissions) => [pathOf(p), mode(permissions)]);
simple('fchmod', 'fchmod', (fd, permissions) => [descriptor(fd), mode(permissions)], false);
for (const prefix of ['', 'l', 'f']) {
  const normalize = prefix === 'f' ? descriptor : pathOf;
  simple(prefix + 'chown', prefix + 'chown', (input, uid, gid) => [
    normalize(input), integer(uid, 'uid', -1, 0xffffffff), integer(gid, 'gid', -1, 0xffffffff)
  ], prefix !== 'f');
  simple(prefix + 'utimes', prefix + 'utime', (input, a, m) => [
    normalize(input), timestamp(a, 'atime'), timestamp(m, 'mtime')
  ], prefix !== 'f');
}
fs.existsSync = p => {
  try { fs.accessSync(p); return true; } catch { return false; }
};
fs.exists = (p, cb) => {
  validateCallback(cb);
  try { fs.access(p, err => cb(!err)); }
  catch { process.nextTick(cb, false); }
};
fs.exists[Symbol.for('nodejs.util.promisify.custom')] = p => new Promise(resolve => fs.exists(p, resolve));

const kinds = ['File', 'Directory', 'SymbolicLink', 'FIFO', 'Socket', 'CharacterDevice', 'BlockDevice'];
const kind = Symbol('type');
const entryStats = Symbol('stats');
const times = ['atime', 'mtime', 'ctime', 'birthtime'];
class StatsBase {
  constructor(raw) {
    if (!raw) return;
    for (const key of Object.keys(raw)) if (!times.includes(key)) this[key] = raw[key];
    const big = typeof raw.mode === 'bigint';
    for (const key of times) {
      const [sec, ns] = raw[key];
      this[key + 'Ms'] = big ? BigInt(sec) * 1000n + BigInt(ns) / 1000000n : sec * 1000 + ns / 1e6;
    }
    if (big) for (const key of times) {
      const [sec, ns] = raw[key];
      this[key + 'Ns'] = BigInt(sec) * 1000000000n + BigInt(ns);
    }
  }
}
for (const key of times) {
  Object.defineProperty(StatsBase.prototype, key, {
    configurable: true,
    get() {
      const date = new Date(Math.round(Number(this[key + 'Ms'])));
      this[key] = date;
      return date;
    },
    set(value) {
      Object.defineProperty(this, key, { value, writable: true, configurable: true, enumerable: true });
    }
  });
}
class Dirent {
  constructor(name, type, parentPath) {
    this.name = name;
    this.parentPath = parentPath;
    this[kind] = type;
  }
}
class DirentFromStats extends Dirent {
  constructor(file, stats) {
    super(posix.basename(file) || '/', null, posix.dirname(file));
    this[entryStats] = stats;
  }
}
for (let index = 0; index < kinds.length; ++index) {
  const name = 'is' + kinds[index];
  StatsBase.prototype[name] = function() { return F.fileType(Number(this.mode)) === index + 1; };
  Dirent.prototype[name] = function() { return this[kind] === index + 1; };
  DirentFromStats.prototype[name] = function() { return this[entryStats][name](); };
}
class Stats extends StatsBase {}
class BigIntStats extends StatsBase {}
class StatFs {}
function statsFor(raw) {
  return typeof raw.mode === 'bigint' ? new BigIntStats(raw) : new Stats(raw);
}
function publicStats(...args) {
  if (!new.target) return;
  const keys = ['dev', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'blksize', 'ino', 'size', 'blocks'];
  const raw = {};
  for (let i = 0; i < keys.length; ++i) raw[keys[i]] = args[i];
  for (let i = 0; i < times.length; ++i) raw[times[i]] = [args[10 + i * 2], args[11 + i * 2]];
  return Reflect.construct(Stats, [raw], new.target);
}
publicStats.prototype = Stats.prototype;
Object.defineProperty(publicStats, 'length', { value: 18 });
fs.Stats = R.builtins.util.deprecate(publicStats, 'fs.Stats constructor is deprecated.', 'DEP0180');
fs.Dirent = Dirent;
for (const op of ['stat', 'lstat', 'fstat', 'statfs']) {
  define(op, function* (input, value) {
    const opts = value && typeof value === 'object' ? value : {};
    const target = op === 'fstat' ? descriptor(input) : pathOf(input);
    try {
      const request = [op, target, opts.bigint === true];
      if (op !== 'statfs') request.abortable = opts;
      const raw = yield request;
      return op === 'statfs' ? Object.assign(new StatFs(), raw) : statsFor(raw);
    } catch (err) {
      if (opts.throwIfNoEntry === false && err.code === 'ENOENT' && (op === 'stat' || op === 'lstat')) return;
      throw err;
    }
  }, op !== 'fstat', 1, 1);
}

function concatPath(a, b) {
  if (typeof a === 'string' && typeof b === 'string') return a + b;
  return Buffer.concat([Buffer.from(a), Buffer.from(b)]);
}
function join(a, b) {
  const slash = typeof a === 'string' ? a.endsWith('/') : a[a.length - 1] === 47;
  return concatPath(slash ? a : concatPath(a, '/'), b);
}
function nameOptions(value) {
  const opts = options(value);
  const codec = encoding(opts.encoding, 'utf8');
  return { ...opts, codec, raw: codec !== 'utf8' && codec !== 'utf-8' };
}
function outputName(value, opts) {
  return opts.raw ? decode(value, opts.codec) : value;
}
function* resolvePath(op, p, value) {
  const opts = nameOptions(value);
  return outputName(yield [op, pathOf(p), opts.raw], opts);
}
define('readlink', (p, opts) => resolvePath('readlink', p, opts));
define('realpath', (p, opts) => resolvePath('realpath', p, opts));
fs.realpath.native = fs.realpath;
fs.realpathSync.native = fs.realpathSync;
let warnedTemplate = false;
function temporaryTemplate(prefix) {
  const name = pathOf(prefix, 'prefix');
  if (!warnedTemplate && (typeof name === 'string' ? name.endsWith('X') : name.at(-1) === 88)) {
    warnedTemplate = true;
    process.emitWarning('mkdtemp() and mkstemp() templates ending with X are not portable. ' +
      'For details see: https://nodejs.org/api/fs.html');
  }
  return concatPath(name, 'XXXXXX');
}
define('mkdtemp', function* (prefix, value) {
  const opts = nameOptions(value);
  const template = temporaryTemplate(prefix);
  return outputName(yield ['mkdtemp', template, opts.raw], opts);
});
function fileTemplate(prefix, value) {
  const opts = nameOptions(value);
  const template = temporaryTemplate(prefix);
  if (Buffer.isBuffer(prefix)) {
    opts.raw = true;
    opts.codec = 'buffer';
  }
  return { template, opts };
}
define('mkstemp', function* (prefix, value) {
  const { template, opts } = fileTemplate(prefix, value);
  const file = yield ['mkstemp', template, opts.raw];
  return { path: outputName(file.path, opts), fd: file.fd };
}, false);

function* makeDirectory(p, value) {
  const opts = typeof value === 'object' && value ? value : { mode: value };
  if (opts.recursive !== undefined && typeof opts.recursive !== 'boolean') {
    throw R.invalidArgType('options.recursive', 'boolean', opts.recursive);
  }
  const permissions = mode(opts.mode, 0o777);
  const pending = [pathOf(p)];
  let first;
  while (pending.length) {
    const path = pending.pop();
    try {
      yield ['mkdir', path, permissions];
      first ??= path;
    } catch (err) {
      if (!opts.recursive) throw err;
      if (err.code === 'ENOENT') {
        const end = F.parentEnd(typeof path === 'string' ? path : Buffer.from(path).toString('latin1'));
        if (!end || end === path.length) throw err;
        pending.push(path, path.slice(0, end));
      } else if (err.code === 'EEXIST') {
        const stat = yield ['stat', path];
        if (F.fileType(stat.mode) !== constants.UV_DIRENT_DIR) throw err;
      } else throw err;
    }
  }
  if (opts.recursive) return first;
}
define('mkdir', makeDirectory);
define('readdir', function* (p, value) {
  const opts = nameOptions(value);
  const root = pathOf(p);
  const dirs = [[root, '']];
  const result = [];
  for (let i = 0; i < dirs.length; ++i) {
    const [path, prefix] = dirs[i];
    const entries = yield ['scandir', path, opts.raw];
    for (let j = 0; j < entries.length; j += 2) {
      const raw = entries[j];
      const name = outputName(raw, opts);
      let type = entries[j + 1];
      if (type === constants.UV_DIRENT_UNKNOWN && (opts.withFileTypes || opts.recursive)) {
        type = F.fileType((yield ['lstat', join(path, raw)]).mode);
      }
      const relative = prefix.length ? join(prefix, name) : name;
      if (opts.recursive) {
        let descend = type === constants.UV_DIRENT_DIR;
        if (type === constants.UV_DIRENT_LINK) {
          // Keep the entry a link. Only the traversal decision follows it.
          try { descend = F.fileType((yield ['stat', join(path, raw)]).mode) === constants.UV_DIRENT_DIR; }
          catch (err) {
            if (!['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES'].includes(err.code)) throw err;
          }
        }
        if (descend) dirs.push([join(path, raw), relative]);
      }
      result.push(opts.withFileTypes ? new Dirent(name, type, path) : relative);
    }
  }
  return result;
});

H.fsSync = (op, ...args) => op === 'readFile' ? fs.readFileSync(...args) : nativeSync(op, ...args);
H.fsAsync = (op, cb, ...args) => op === 'readFile' ? fs.readFile(...args, cb) : nativeAsync(op, cb, ...args);
R.builtins.fs = fs;
R.builtins['fs/promises'] = promises;

// Descriptor operations return the original view to callers. The host only
// receives the selected bytes and an explicit offset, or -1 for the file cursor.
function position(value, readLength) {
  if (value == null) return -1;
  if (typeof value === 'bigint') {
    // Positioned reads address the entire span. Keep the check in bigint so
    // rounding to a double cannot admit a span past the signed off_t range.
    const limit = 0x7fffffffffffffffn - BigInt(readLength ?? 0);
    if (value < -1n || value > limit) throw outOfRange('position', '>= -1 && <= ' + limit, value);
    return value;
  }
  if (typeof value !== 'number') throw R.invalidArgType('position', 'bigint or integer', value);
  if (Number.isInteger(value) && (value < -1 || value > Number.MAX_SAFE_INTEGER)) {
    throw outOfRange('position', '>= -1 && <= ' + Number.MAX_SAFE_INTEGER, value);
  }
  return integer(value, 'position', -1, Number.MAX_SAFE_INTEGER);
}
function span(view, offset, length, pos, reading = false) {
  const data = bytes(view);
  if (offset && typeof offset === 'object') {
    pos = offset.position;
    length = offset.length;
    offset = offset.offset;
  }
  const start = integer(offset ?? 0, 'offset', 0, Number.MAX_SAFE_INTEGER);
  if (reading && length != null) length |= 0;
  const count = length ?? data.byteLength - start;
  if (reading && count !== 0 && data.byteLength === 0) {
    throw coded(new TypeError("The argument 'buffer' is empty and cannot be written. Received " +
      R.builtins.util.inspect(view)), 'ERR_INVALID_ARG_VALUE');
  }
  if (typeof count !== 'number' || !Number.isInteger(count)) integer(count, 'length');
  if (count < 0) throw outOfRange('length', '>= 0', count);
  if (count && count > data.byteLength - start) {
    throw outOfRange('length', '<= ' + (data.byteLength - start), count);
  }
  return { data: data.subarray(start, start + count), pos: position(pos, reading ? count : 0) };
}
function readView(style, fd, buffer, offset, length, pos) {
  descriptor(fd);
  if (!ArrayBuffer.isView(buffer) && style !== 'sync' && (style === 'handle' || arguments.length <= 3)) {
    if (buffer != null && (typeof buffer !== 'object' || Array.isArray(buffer))) {
      throw R.invalidArgType('options', 'object', buffer);
    }
    const opts = buffer ?? {};
    buffer = opts.buffer ?? Buffer.alloc(16384);
    offset = opts;
  }
  if (!ArrayBuffer.isView(buffer)) {
    throw invalid('buffer', 'an instance of Buffer, TypedArray, or DataView. Received ' + R.received(buffer));
  }
  if (style !== 'handle' && arguments.length === 4 && offset != null &&
      (typeof offset !== 'object' || Array.isArray(offset))) {
    throw R.invalidArgType('options', 'object', offset);
  }
  const range = span(buffer, offset, length, pos, true);
  function* read() {
    if (range.data.length === 0) return 0;
    const data = yield ['read', fd, range.data.length, range.pos];
    range.data.set(data);
    return data.byteLength;
  }
  return [read(), buffer];
}
function writeView(fd, buffer, offset, length, pos) {
  descriptor(fd);
  let range;
  if (typeof buffer === 'string') {
    const codec = typeof offset === 'string' ? offset : length;
    range = {
      data: Buffer.from(buffer, codec || 'utf8'),
      pos: position(typeof offset === 'string' ? null : offset)
    };
  } else range = span(buffer, offset, length, pos);
  function* write() { return yield ['write', fd, range.data, range.pos]; }
  return [write(), buffer];
}
function vector(read, fd, buffers, pos) {
  descriptor(fd);
  function invalidArray() {
    return invalid('buffers', 'an ArrayBufferView[]. Received ' + R.received(buffers));
  }
  if (!Array.isArray(buffers)) throw invalidArray();
  const views = [];
  let length = 0;
  for (let i = 0; i < buffers.length; i++) {
    const view = buffers[i];
    if (!ArrayBuffer.isView(view)) throw invalidArray();
    views.push(bytes(view));
    length += views[i].length;
  }
  integer(length, 'length');
  // Vector operations accept a numeric position. Other values use the cursor.
  const at = Number.isSafeInteger(pos) && pos >= 0 ? pos : -1;
  function* transfer() {
    if (!read && !views.length) return 0;
    const payload = yield [read ? 'read' : 'write', fd, length, at, views];
    if (!read) return payload;
    let start = 0;
    for (const view of views) {
      if (start >= payload.length) break;
      view.set(payload.subarray(start, start + view.length));
      start += view.length;
    }
    return payload.length;
  }
  return [transfer(), buffers];
}
const custom = Symbol.for('nodejs.util.promisify.custom');
const handleViews = {};
function viewMethod(name, prepare, sizeKey, viewKey) {
  function operation(style, args) {
    return name === 'read' ? prepare(style, ...args) : prepare(...args);
  }
  fs[name + 'Sync'] = (...args) => sync(operation('sync', args)[0]);
  fs[name] = (...args) => {
    const cb = validateCallback(args.pop());
    const [task, original] = operation('callback', args);
    submit(task, (err, size) => cb(err, size ?? 0, original));
  };
  const count = name === 'read' ? prepare.length - 1 : prepare.length;
  arity(fs[name], count + 1);
  arity(fs[name + 'Sync'], count);
  fs[name][custom] = (...args) => new Promise((resolve, reject) => {
    fs[name](...args, (err, size, original) => {
      if (err) reject(err);
      else resolve({ [sizeKey]: size, [name === 'writev' ? 'buffer' : viewKey]: original });
    });
  });
  handleViews[name] = (...args) => new Promise((resolve, reject) => {
    const [task, original] = operation('handle', args);
    submit(task, (err, size) => {
      if (err) reject(err);
      else resolve({ __proto__: null, [sizeKey]: size, [viewKey]: original });
    }, false, true);
  });
}
viewMethod('read', readView, 'bytesRead', 'buffer');
viewMethod('write', writeView, 'bytesWritten', 'buffer');
viewMethod('readv', (fd, buffers, position) => vector(true, fd, buffers, position), 'bytesRead', 'buffers');
viewMethod('writev', (fd, buffers, position) => vector(false, fd, buffers, position), 'bytesWritten', 'buffers');

const L = R.fsHandleCore;
const handleSecret = Symbol('file handle');
let pinFileStream;
let warnedHandleGC = false;
const fileCleanup = new FinalizationRegistry(({ fd, lease }) => {
  try { nativeSync('close', fd, lease); }
  catch (error) {
    if (error.code !== 'EBADF') process.emitWarning(error);
    return;
  }
  process.emitWarning('Closing file descriptor ' + fd + ' on garbage collection');
  if (!warnedHandleGC) {
    warnedHandleGC = true;
    process.emitWarning('Closing a FileHandle object on garbage collection is deprecated. ' +
      'Please make sure to close FileHandle objects explicitly using FileHandle.prototype.close().',
      'DeprecationWarning', 'DEP0137');
  }
});
function handleRequest(name, ...args) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const opening = name !== 'close';
  const settle = R.captureAsync((err, result) => err ? reject(err) : resolve(result),
    opening ? 'FSREQPROMISE' : 'FILEHANDLECLOSEREQ');
  try {
    dispatchRequest(R.fsDispatch, name, (err, result) => {
      if (!err && opening) result.resource = new AsyncResource('FILEHANDLE');
      settle(err, result);
    }, args, opening ? new FSReqPromise(promise) : new FileHandleCloseReq());
  } catch (err) { process.nextTick(settle, err); }
  return promise;
}
// Archive readers need both positional I/O and synchronous disposal. Keep the
// descriptor generation private and reject cleanup after an fd was reused.
// The final host flag requests component-wise O_NOFOLLOW for existing paths.
R.fsLease = {
  open: (path, mask) => handleRequest('open', pathOf(path), flags(mask), 0o600, true, true),
  openSync: (path, mask) => nativeSync('open', pathOf(path), flags(mask), 0o600, true, true),
  async openFile(path, mask) { return new FileHandle(handleSecret, await this.open(path, mask)); },
  close: file => handleRequest('close', file.fd, file.lease),
  closeSync: file => nativeSync('close', file.fd, file.lease),
};
// --experimental-stream-iter uses the same reference and exclusive lock as a
// web reader. The MoonBit cursor owns the offset, byte reservation and phase.
const iterState = R.fsIterCore;
function iterOptions(opts = {}, withSignal) {
  const { autoClose = false, chunkSize = 131072, start = -1, limit = -1 } = opts;
  const signal = withSignal ? opts.signal : undefined;
  if (typeof autoClose !== 'boolean') throw R.invalidArgType('options.autoClose', 'boolean', autoClose);
  if (start !== -1) integer(start, 'options.start', 0, Number.MAX_SAFE_INTEGER);
  if (limit !== -1) integer(limit, 'options.limit', 1, Number.MAX_SAFE_INTEGER);
  integer(chunkSize, 'options.chunkSize', 1);
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw invalid('options.signal', 'an instance of AbortSignal');
  }
  return { cursor: iterState.create(start, limit, chunkSize), autoClose, signal };
}
function iterIO(...request) {
  return new Promise((resolve, reject) => {
    asyncRequest(request, (err, result) => err ? reject(err) : resolve(result), true);
  });
}
function iterChunk(value) {
  if (ArrayBuffer.isView(value)) return bytes(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === 'symbol') throw R.invalidArgType('chunk', 'string', value);
  return Buffer.from(String(value));
}
function iterChunks(values) {
  if (values == null || typeof values[Symbol.iterator] !== 'function') {
    throw invalid('chunks', 'an iterable');
  }
  return Array.from(values, iterChunk);
}
function writeSignal(options) {
  if (options == null) return undefined;
  if (typeof options !== 'object' && typeof options !== 'function') {
    throw R.invalidArgType('options', 'object', options);
  }
  const signal = options.signal;
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw invalid('options.signal', 'an instance of AbortSignal');
  }
  return signal;
}
// Both stream adapters retry the exact unwritten suffix of a short write.
function writeTail(task, chunks) {
  const remaining = chunks.slice(S.index(task));
  const skip = S.offset(task);
  if (skip) remaining[0] = remaining[0].subarray(skip);
  return remaining;
}
function fileWriter(lease, cursor) {
  const state = iterState;
  const pending = new Set();
  let tail = Promise.resolve(), end, failure, released = false;
  function release(sync) {
    if (released) return;
    released = true;
    return lease.release(sync);
  }
  function fail(reason) {
    if (!state.fail(cursor)) return;
    failure = reason;
    for (const request of pending) request.reject(reason);
    pending.clear();
    end?.reject(reason);
    if (state.idle(cursor)) Promise.resolve(release(false)).catch(() => {});
  }
  function finish() {
    const closing = Promise.resolve(release(false));
    if (state.status(cursor) === 'failed') closing.catch(() => {});
    else closing.then(() => end.resolve(state.written(cursor)), end.reject);
  }
  function abortCheck(signal) {
    if (state.status(cursor) === 'failed') throw failure;
    signal?.throwIfAborted();
  }
  function* writeBatch(chunks, size, signal) {
    abortCheck(signal);
    if (!size) return;
    integer(size, 'length');
    const task = S.create(chunks.map(chunk => chunk.byteLength));
    for (;;) {
      const parts = writeTail(task, chunks);
      const at = state.position(cursor);
      const count = yield parts.length === 1
        ? ['write', lease.fd, parts[0], at]
        : ['write', lease.fd, size, at, parts];
      abortCheck(signal);
      const action = S.advance(task, count, '');
      if (action === 'noProgress') {
        throw coded(new Error('write failed after retries'), 'ERR_OPERATION_FAILED');
      }
      state.advance(cursor, count, false);
      if (action === 'done') return;
      size -= count;
    }
  }
  async function writeAll(chunks, size, signal) {
    const task = writeBatch(chunks, size, signal);
    let step = task.next();
    while (!step.done) step = task.next(await iterIO(...step.value));
  }
  function queue(chunks, options, name) {
    const signal = writeSignal(options);
    const status = state.status(cursor);
    if (status === 'failed') return Promise.reject(failure);
    if (status) {
      return Promise.reject(coded(new TypeError('Invalid state: The writer is ' + status), 'ERR_INVALID_STATE'));
    }
    if (signal?.aborted) return Promise.reject(signal.reason);
    const size = chunks.reduce((total, value) => total + value.byteLength, 0);
    if (state.reserve(cursor, size, false)) {
      return Promise.reject(outOfRange(name, '<= ' + state.remaining(cursor) + ' bytes', size));
    }
    // Start on a microtask and serialize the complete write, including short
    // write retries. Same-turn fail() can then stop every queued operation.
    const request = Promise.withResolvers();
    pending.add(request);
    tail = tail.then(async () => {
      try {
        await writeAll(chunks, size, signal);
        request.resolve();
      } catch (error) {
        fail(error);
      } finally {
        pending.delete(request);
        if (state.settle(cursor)) finish();
      }
    });
    return request.promise;
  }
  function writeSync(chunks) {
    const size = chunks.reduce((total, value) => total + value.byteLength, 0);
    if (state.reserve(cursor, size, true)) return false;
    const start = state.written(cursor);
    try {
      sync(writeBatch(chunks, size));
      return true;
    } catch (err) {
      const completed = state.written(cursor) - start;
      state.restore(cursor, size - completed);
      // A false result invites a retry with the whole chunk. Only permit
      // that when none of it has reached the descriptor.
      if (!completed) return false;
      fail(err);
      throw err;
    }
  }
  return Object.assign(Object.create(null), {
    write(chunk, options = {}) { return queue([iterChunk(chunk)], options, 'write'); },
    writev(chunks, options = {}) { return queue(iterChunks(chunks), options, 'writev'); },
    writeSync(chunk) { return writeSync([iterChunk(chunk)]); },
    writevSync(chunks) { return writeSync(iterChunks(chunks)); },
    end(options = {}) {
      const signal = writeSignal(options);
      const status = state.status(cursor);
      if (status === 'failed') return Promise.reject(failure);
      if (status === 'closed') return Promise.resolve(state.written(cursor));
      if (status === 'closing') return end.promise;
      if (signal?.aborted) return Promise.reject(signal.reason);
      end = Promise.withResolvers();
      if (state.end(cursor, false) === 'finish') finish();
      return end.promise;
    },
    endSync() {
      const status = state.end(cursor, true);
      if (status === 'finish') release(true);
      else if (status !== 'closed') return -1;
      return state.written(cursor);
    },
    fail,
    [Symbol.asyncDispose]() {
      if (state.status(cursor) === 'closing') return end.promise;
      fail();
      return Promise.resolve();
    },
    [Symbol.dispose]() { fail(); },
  });
}

class FileHandle extends R.builtins.events {
  static {
    R.enableFsIter = api => {
      function check(handle, expected = handle.fd) {
        const status = L.webStatus(handle.#state);
        if (status || expected !== handle.fd) {
          throw coded(new Error('Invalid state: The FileHandle is ' + (status || 'closed')),
            'ERR_INVALID_STATE');
        }
        return expected;
      }
      function acquire(handle, expected, autoClose) {
        check(handle, expected);
        const fd = iterState.claim(handle.#state);
        if (fd < 0) throw coded(new Error('Invalid state: The FileHandle is closed'), 'ERR_INVALID_STATE');
        return {
          fd,
          release(sync) {
            if (iterState.unlock(handle.#state)) handle.#drained?.();
            if (!autoClose) return;
            if (!sync || handle.#closing || L.transferStatus(handle.#state) !== 'ready') {
              return handle.close();
            }
            fileCleanup.unregister(handle);
            handle.#closing = Promise.resolve();
            L.close(handle.#state);
            try { nativeSync('close', L.release(handle.#state), handle.#lease); }
            finally {
              L.closed(handle.#state);
              handle.emit('close');
            }
          },
        };
      }
      function pullFile(handle, sync, args) {
        const expected = check(handle);
        const last = args.at(-1);
        const hasOptions = args.length && typeof last !== 'function' && typeof last?.transform !== 'function';
        const options = hasOptions ? args.pop() : undefined;
        const { cursor, autoClose, signal } = iterOptions(options, !sync);
        const acquireOnce = () => acquire(handle, expected, autoClose);
        const source = Object.create(null);
        if (sync) {
          source[Symbol.iterator] = function* () {
            const lease = acquireOnce();
            try {
              for (let count; (count = iterState.amount(cursor)) > 0;) {
                const data = nativeSync('read', lease.fd, count, iterState.position(cursor));
                if (!data.length) break;
                iterState.advance(cursor, data.length, true);
                yield [Buffer.from(data.buffer, data.byteOffset, data.byteLength)];
              }
            } finally { lease.release(true); }
          };
          return args.length ? api.pullSync(source, ...args) : source;
        }
        source[Symbol.asyncIterator] = async function* () {
          const lease = acquireOnce();
          try {
            for (let count; (count = iterState.amount(cursor)) > 0;) {
              signal?.throwIfAborted();
              const data = await iterIO('read', lease.fd, count, iterState.position(cursor));
              if (!data.length) break;
              iterState.advance(cursor, data.length, true);
              yield [Buffer.from(data.buffer, data.byteOffset, data.byteLength)];
            }
          } finally { await lease.release(false); }
        };
        if (!args.length) return source;
        return signal ? api.pull(source, ...args, { signal }) : api.pull(source, ...args);
      }
      Object.assign(FileHandle.prototype, {
        pull(...args) { return pullFile(this, false, args); },
        pullSync(...args) { return pullFile(this, true, args); },
        writer(options = {}) {
          const expected = check(this);
          const { cursor, autoClose } = iterOptions(options, false);
          return fileWriter(acquire(this, expected, autoClose), cursor);
        },
      });
    };
  }
  #state;
  #resource;
  #lease;
  #closing;
  #drained;
  static {
    R.isFileHandle = value => value !== null && typeof value === 'object' && #state in value;
    R.fileHandlePrepare = handle => {
      const status = L.transferStatus(handle.#state);
      if (status === 'ready') return [L.number(handle.#state), handle.#lease];
      if (status === 'transferred') throw new TypeError('The FileHandle has been transferred');
      throw new DOMException(status === 'closed' ? 'Cannot clone object of unsupported type.' :
        'Cannot transfer FileHandle while in use', 'DataCloneError');
    };
    R.fileHandleDetach = handle => {
      fileCleanup.unregister(handle);
      L.detach(handle.#state);
      handle.#lease = 0;
    };
    R.fileHandleAdopt = (fd, lease) => new FileHandle(handleSecret, { fd, lease });
    pinFileStream = (handle, attach) => L.stream(handle.#state, attach);
  }
  constructor(key, file) {
    super();
    if (key !== handleSecret) throw invalid('handle', 'an open file');
    this.#state = L.create(file.fd);
    this.#lease = file.lease;
    this.#resource = file.resource ?? new AsyncResource('FILEHANDLE');
    this.close = this.close.bind(this);
    fileCleanup.register(this, { fd: file.fd, lease: file.lease }, this);
  }
  get fd() { return L.number(this.#state); }
  getAsyncId() { return this.#resource.asyncId(); }
  async #use(name, fn, args) {
    const fd = L.begin(this.#state);
    if (fd < 0) {
      const message = L.transferStatus(this.#state) === 'transferred'
        ? 'The FileHandle has been transferred' : 'file closed';
      throw Object.assign(coded(new Error(message), 'EBADF'), { syscall: name });
    }
    try { return await fn(fd, ...args); }
    finally {
      if (L.finish(this.#state)) this.#drained();
    }
  }
  async #release() {
    fileCleanup.unregister(this);
    if (L.close(this.#state)) await new Promise(resolve => { this.#drained = resolve; });
    this.#drained = undefined;
    try { await handleRequest('close', L.release(this.#state), this.#lease); }
    finally { L.closed(this.#state); }
  }
  close() {
    if (L.transferStatus(this.#state) === 'transferred') return Promise.resolve();
    if (!this.#closing) {
      this.#closing = this.#release();
      // Notify streams before their next read can start. The returned Promise
      // remains pending until outstanding operations and the close complete.
      this.emit('close');
    }
    return this.#closing;
  }
  read(...args) { return this.#use('read', handleViews.read, args); }
  write(...args) { return this.#use('write', handleViews.write, args); }
  readv(...args) { return this.#use('readv', handleViews.readv, args); }
  writev(...args) { return this.#use('writev', handleViews.writev, args); }
  readFile(...args) { return this.#use('readFile', readFromHandle, args); }
  writeFile(...args) { return this.#use('writeFile', writeContents, args); }
  appendFile(...args) { return this.#use('appendFile', writeContents, args); }
  stat(...args) { return this.#use('fstat', asPromise.bind(null, fs.fstat), args); }
  truncate(...args) { return this.#use('ftruncate', asPromise.bind(null, fs.ftruncate), args); }
  sync() { return this.#use('fsync', asPromise.bind(null, fs.fsync), []); }
  datasync() { return this.#use('fdatasync', asPromise.bind(null, fs.fdatasync), []); }
  chmod(...args) { return this.#use('fchmod', asPromise.bind(null, fs.fchmod), args); }
  chown(...args) { return this.#use('fchown', asPromise.bind(null, fs.fchown), args); }
  utimes(...args) { return this.#use('futimes', asPromise.bind(null, fs.futimes), args); }
  createReadStream(opts) { return fs.createReadStream(null, { ...opts, fd: this }); }
  createWriteStream(opts) { return fs.createWriteStream(null, { ...opts, fd: this }); }
  readLines(opts = {}) {
    return R.builtins['readline/promises'].createInterface({
      input: this.createReadStream(opts), crlfDelay: Infinity, terminal: false,
    });
  }
  readableWebStream(opts = {}) {
    const reason = L.webLock(this.#state);
    if (reason) {
      throw coded(new Error('Invalid state: The FileHandle is ' + reason), 'ERR_INVALID_STATE');
    }
    const { type = 'bytes', autoClose: auto = false } = objectOptions(opts);
    if (typeof auto !== 'boolean') {
      throw R.invalidArgType('options.autoClose', 'boolean', auto);
    }
    if (type !== 'bytes') {
      process.emitWarning('A non-"bytes" options.type has no effect. A byte-oriented steam is always created.',
        'ExperimentalWarning');
    }
    const handle = this;
    let closed = false;
    let onClose;
    const stop = async () => {
      if (closed) return;
      closed = true;
      L.stream(handle.#state, false);
      handle.removeListener('close', onClose);
      if (auto) await handle.close();
    };
    const stream = new ReadableStream({
      type: 'bytes',
      start(controller) {
        onClose = () => {
          if (!closed) {
            closed = true;
            L.stream(handle.#state, false);
            controller.close();
            controller.byobRequest?.respond(0);
          }
        };
        handle.once('close', onClose);
      },
      async pull(controller) {
        const request = controller.byobRequest;
        const view = request ? request.view : new Uint8Array(16384);
        try {
          const { bytesRead } = await handle.read(view);
          if (closed) return;
          if (bytesRead === 0) {
            controller.close();
            controller.byobRequest?.respond(0);
            await stop();
          } else if (request) request.respond(bytesRead);
          else controller.enqueue(view.subarray(0, bytesRead));
        } catch (err) {
          await stop();
          throw err;
        }
      },
      cancel: stop,
    });
    L.stream(this.#state, true);
    return stream;
  }
}
if (Symbol.asyncDispose) FileHandle.prototype[Symbol.asyncDispose] = FileHandle.prototype.close;
promises.open = async (path, flag, permissions) => {
  const file = await handleRequest('open', pathOf(path), flags(flag), mode(permissions, 0o666), true);
  return new FileHandle(handleSecret, file);
};
promises.mkstemp = async (prefix, value) => {
  const { template, opts } = fileTemplate(prefix, value);
  const file = await handleRequest('mkstemp', template, opts.raw, true);
  const handle = new FileHandle(handleSecret, file);
  try { return { path: outputName(file.path, opts), handle }; }
  catch (err) { await handle.close(); throw err; }
};
function iterableData(data) {
  return data != null && typeof data !== 'string' && !ArrayBuffer.isView(data) &&
    (typeof data[Symbol.iterator] === 'function' || typeof data[Symbol.asyncIterator] === 'function');
}
async function writeContents(fd, data, opts) {
  const config = options(opts);
  if (!iterableData(data)) {
    if (config.flush !== true) return asPromise(fs.writeFile, fd, data, opts);
    await asPromise(fs.writeFile, fd, data, { __proto__: config, flush: false });
    return asPromise(fs.fsync, fd);
  }
  const signal = transferOptions(config);
  const codec = encoding(config.encoding, 'utf8');
  if (signal?.aborted) throw abortError(signal);
  for await (const chunk of data) {
    if (signal?.aborted) throw abortError(signal);
    const bytes = ArrayBuffer.isView(chunk) ? chunk : Buffer.from(chunk, codec);
    await asPromise(fs.writeFile, fd, bytes, { signal });
  }
  if (config.flush) await asPromise(fs.fsync, fd);
}
for (const op of ['readFile', 'writeFile', 'appendFile']) {
  promises[op] = async (file, ...args) => {
    if (file instanceof FileHandle) return file[op](...args);
    if (op !== 'readFile' && (iterableData(args[0]) || args[1]?.flush === true)) {
      const opts = options(args[1]);
      const signal = transferOptions(opts);
      const codec = encoding(opts.encoding, 'utf8');
      // Validate before opening with truncation.
      if (!iterableData(args[0])) {
        const view = dataBytes(args[0], codec);
        args[0] = typeof args[0] === 'string' ? view : new Uint8Array(view);
      }
      if (signal?.aborted) throw abortError(signal);
      const handle = await promises.open(file, opts.flag ?? (op === 'appendFile' ? 'a' : 'w'), opts.mode);
      try { await handle[op](...args); }
      finally { await handle.close(); }
      return;
    }
    return asPromise(fs[op], pathOf(file), ...args);
  };
  arity(promises[op], fs[op + 'Sync'].length);
}

function* removeTree(root, opts) {
  const stack = [[root, false]];
  while (stack.length) {
    const [path, visited] = stack.pop();
    try {
      if (visited) {
        yield ['rmdir', path];
        continue;
      }
      const st = yield ['lstat', path];
      if (F.fileType(st.mode) !== constants.UV_DIRENT_DIR) {
        yield ['unlink', path];
        continue;
      }
      if (!opts.recursive) {
        throw Object.assign(coded(new Error('Path is a directory: rm returned EISDIR (is a directory) ' +
          path), 'ERR_FS_EISDIR'), { path, syscall: 'rm', errno: 21 });
      }
      // Raw bytes avoid addressing a different path when a name is not UTF-8.
      const entries = yield ['scandir', path, true];
      stack.push([path, true]);
      for (let i = 0; i < entries.length; i += 2) stack.push([join(path, entries[i]), false]);
    } catch (err) {
      if (err.code !== 'ENOENT' || (!opts.force && path === root)) throw err;
    }
  }
}
define('rm', function* (p, value) {
  const root = pathOf(p);
  const opts = objectOptions(value);
  for (const prop of ['recursive', 'force']) {
    if (opts[prop] !== undefined && typeof opts[prop] !== 'boolean') {
      throw R.invalidArgType('options.' + prop, 'boolean', opts[prop]);
    }
  }
  const limit = integer(opts.maxRetries ?? 0, 'options.maxRetries', 0, 0xffffffff);
  const wait = integer(opts.retryDelay ?? 100, 'options.retryDelay', 0, 0xffffffff);
  for (let retry = 0; ; ++retry) {
    try {
      yield* removeTree(root, opts);
      return;
    } catch (err) {
      if (!opts.recursive || retry >= limit || !F.retryable(err.code)) throw err;
      yield ['retryDelay', wait * (retry + 1)];
    }
  }
});
function* temporaryDirectory(prefix, value, async) {
  const opts = nameOptions(value);
  const template = temporaryTemplate(prefix);
  if (opts.codec === 'buffer') {
    throw invalid('paths[1]', 'of type string. Received an instance of Buffer');
  }
  // Capture the absolute path before dispatch. A later chdir or the display
  // encoding of the returned name must not redirect recursive deletion.
  const absolute = typeof template === 'string' ? template.startsWith('/') : template[0] === 47;
  const base = absolute ? null : join(process.cwd(), '');
  const raw = yield ['mkdtemp', absolute ? template : concatPath(base, template), true];
  const target = Buffer.from(raw);
  const path = decode(absolute ? target : target.subarray(Buffer.byteLength(base)), opts.codec);
  const options = { recursive: true, force: true };
  const remove = async ? () => promises.rm(target, options) : () => fs.rmSync(target, options);
  const result = { path, remove };
  const dispose = async ? Symbol.asyncDispose : Symbol.dispose;
  if (dispose) result[dispose] = remove;
  return result;
}
fs.mkdtempDisposableSync = (prefix, value) => sync(temporaryDirectory(prefix, value, false));
promises.mkdtempDisposable = (prefix, value) => {
  return asPromise(cb => submit(temporaryDirectory(prefix, value, true), cb));
};

// A pending libuv read or write must finish before close. Otherwise a reused
// fd could receive the old operation. Only the host completion resumes I/O.
const { Readable, Writable } = R.builtins.stream;
const streamState = Symbol('fs.stream');
const S = R.fsStreamCore;
function handleIO(handle) {
  // Keep FileHandle's pending count in sync with stream operations. An
  // independent close() must not release an fd during a native read/write.
  return {
    read(fd, view, offset, length, pos, done) {
      handle.read(view, offset, length, pos).then(r => done(null, r.bytesRead, r.buffer), done);
    },
    write(fd, view, offset, length, pos, done) {
      handle.write(view, offset, length, pos).then(r => done(null, r.bytesWritten, r.buffer), done);
    },
    writev(fd, views, pos, done) {
      handle.writev(views, pos).then(r => done(null, r.bytesWritten, r.buffers), done);
    },
    fsync(fd, done) { handle.sync().then(() => done(), done); },
    close(fd, done) { handle.close().then(() => done(), done); }
  };
}
function streamMethod(api, name) {
  if (typeof api[name] !== 'function') {
    throw R.invalidArgType('options.fs.' + name, 'function', api[name]);
  }
}
function initializeStream(stream, file, opts, reading) {
  const handle = opts.fd instanceof FileHandle ? opts.fd : null;
  if (handle && opts.fs != null) {
    throw coded(new Error('The FileHandle with fs method is not implemented'), 'ERR_METHOD_NOT_IMPLEMENTED');
  }
  if (opts.signal !== undefined && typeof opts.signal?.aborted !== 'boolean') {
    throw invalid('options.signal', 'an instance of AbortSignal');
  }
  if (!reading && opts.flush != null && typeof opts.flush !== 'boolean') {
    throw R.invalidArgType('options.flush', 'boolean', opts.flush);
  }
  const fd = handle ? handle.fd : opts.fd;
  const api = handle ? handleIO(handle) : opts.fs || fs;
  const start = opts.start === undefined ? undefined :
    integer(opts.start, 'start', 0, Number.MAX_SAFE_INTEGER);
  const end = opts.end == null || opts.end === Infinity ? Infinity :
    integer(opts.end, 'end', 0, Number.MAX_SAFE_INTEGER);
  if (reading && start !== undefined && start > end) {
    throw outOfRange('start', '<= "end" (here: ' + end + ')', start);
  }
  if (fd == null) streamMethod(api, 'open');
  if (opts.autoClose !== false) streamMethod(api, 'close');
  if (reading) streamMethod(api, 'read');
  else {
    if (api.write != null || api.writev == null) streamMethod(api, 'write');
    if (api.writev != null) streamMethod(api, 'writev');
    else stream._writev = null;
    if (opts.flush) streamMethod(api, 'fsync');
  }
  stream[streamState] = { api, handle, active: false, release: null, flush: !reading && !!opts.flush };
  stream.fd = fd == null ? null : descriptor(fd);
  if (fd == null) {
    stream.path = pathOf(file);
    stream.flags = opts.flags ?? (reading ? 'r' : 'w');
    stream.mode = mode(opts.mode, 0o666);
  }
  stream.start = stream.pos = start;
  if (reading) {
    stream.end = end;
    stream.bytesRead = 0;
  } else stream.bytesWritten = 0;
}
function attachFileStream(stream) {
  const state = stream[streamState];
  const handle = state.handle;
  if (!handle) return;
  pinFileStream(handle, true);
  state.onClose = () => {
    if (stream.fd !== null && !stream.destroyed) {
      stream.fd = null;
      stream.destroy();
    }
  };
  handle.once('close', state.onClose);
}
function constructFile(done) {
  if (this.fd != null || this[streamState].handle) return done();
  if (typeof this.open === 'function') {
    // Existing subclasses can supply an event-based open() instead of
    // _construct(callback). Consume only its initial failure, so the stream
    // lifecycle delivers one error after teardown. The subclass owns ready.
    const emit = this.emit;
    const original = Object.getOwnPropertyDescriptor(this, 'emit');
    const restore = () => {
      if (original) Object.defineProperty(this, 'emit', original);
      else delete this.emit;
    };
    this.emit = function (name, ...args) {
      if (name === 'open' || name === 'error') {
        restore();
        if (name === 'error') {
          done(args[0]);
          return false;
        }
        done();
      }
      return Reflect.apply(emit, this, [name, ...args]);
    };
    try { this.open(); }
    catch (err) { restore(); throw err; }
    return;
  }
  this[streamState].api.open(this.path, this.flags, this.mode, (err, fd) => {
    if (err) return done(err);
    this.fd = fd;
    done();
    this.emit('open', fd);
    this.emit('ready');
  });
}
function destroyFile(error, done) {
  const state = this[streamState];
  if (state?.onClose) {
    state.handle.removeListener('close', state.onClose);
    pinFileStream(state.handle, false);
    state.onClose = undefined;
  }
  if (!state || this.fd == null) return done(error);
  const release = () => {
    const fd = this.fd;
    const close = flushError => {
      const finish = closeError => {
        this.fd = null;
        done(error || flushError || closeError);
      };
      if (state.handle) state.handle.close().then(() => finish(), finish);
      else state.api.close(fd, finish);
      this.fd = null;
    };
    if (state.flush) state.api.fsync(fd, close);
    else close();
  };
  if (state.active) state.release = release;
  else release();
}
function streamPrototype(type, base, side) {
  Object.setPrototypeOf(type, base);
  Object.setPrototypeOf(type.prototype, base.prototype);
  type.prototype._construct = constructFile;
  type.prototype._destroy = destroyFile;
  Object.defineProperties(type.prototype, {
    pending: { get() { return this.fd == null; } },
    autoClose: {
      get() {
        if (!this[side]) throw coded(new TypeError('Invalid stream receiver'), 'ERR_INVALID_THIS');
        return this[side].autoDestroy;
      },
      set(value) {
        if (!this[side]) throw coded(new TypeError('Invalid stream receiver'), 'ERR_INVALID_THIS');
        this[side].autoDestroy = !!value;
      }
    }
  });
}
function streamCloseCallback(stream, cb) {
  if (cb) {
    validateCallback(cb);
    if (stream.closed) process.nextTick(cb);
    else stream.once('close', cb);
  }
}

function ReadStream(path, value) {
  if (!(this instanceof ReadStream)) return new ReadStream(path, value);
  const opts = options(value);
  encoding(opts.encoding, 'utf8');
  initializeStream(this, path, opts, true);
  Readable.call(this, {
    __proto__: opts,
    highWaterMark: opts.highWaterMark ?? 64 * 1024,
    autoDestroy: opts.autoClose !== false
  });
  attachFileStream(this);
}
streamPrototype(ReadStream, Readable, '_readableState');
ReadStream.prototype._read = function (size) {
  const state = this[streamState];
  const count = F.readSize(this.pos ?? this.bytesRead, this.end, Math.max(1, size));
  if (!count) return this.push(null);
  // A byte-oriented Web Stream can transfer the backing ArrayBuffer.
  // Neither a full read nor a short read may expose a shared pool slab.
  const buffer = Buffer.allocUnsafeSlow(count);
  state.active = true;
  state.api.read(this.fd, buffer, 0, count, this.pos, (err, n, data) => {
    state.active = false;
    if (this.destroyed) {
      state.release?.();
      return;
    }
    if (err) return R.streamErrorOrDestroy(this, err);
    if (!n) return this.push(null);
    this.bytesRead += n;
    if (this.pos !== undefined) this.pos += n;
    const payload = data || buffer;
    if (n === payload.length) return this.push(payload);
    const chunk = Buffer.allocUnsafeSlow(n);
    chunk.set(payload.subarray(0, n));
    this.push(chunk);
  });
};
ReadStream.prototype.close = function (cb) {
  if (typeof cb === 'function') R.builtins.stream.finished(this, cb);
  this.destroy();
};

function WriteStream(path, value) {
  if (!(this instanceof WriteStream)) return new WriteStream(path, value);
  const opts = options(value);
  encoding(opts.encoding, 'utf8');
  initializeStream(this, path, opts, false);
  Writable.call(this, {
    __proto__: opts,
    defaultEncoding: opts.encoding || 'utf8',
    decodeStrings: true,
    autoDestroy: opts.autoClose !== false
  });
  attachFileStream(this);
}
streamPrototype(WriteStream, Writable, '_writableState');
function streamWrite(stream, chunks, vector, done) {
  const state = stream[streamState];
  const task = S.create(chunks.map(chunk => chunk.length));
  state.active = true;
  function next(error, written = 0) {
    const action = S.advance(task, written, error ? error.code || 'EIO' : '');
    if (!error && written > 0) {
      stream.bytesWritten += written;
      if (stream.pos !== undefined) stream.pos += written;
    }
    if (action === 'write' && !stream.destroyed) return issue();
    if (action === 'noProgress') error = coded(new Error('Write made no progress'), 'ERR_SYSTEM_ERROR');
    state.active = false;
    done(error);
    state.release?.();
  }
  function issue() {
    if (vector || !state.api.write) {
      state.api.writev(stream.fd, writeTail(task, chunks), stream.pos, next);
    } else {
      const skip = S.offset(task);
      const first = skip ? chunks[0].subarray(skip) : chunks[0];
      state.api.write(stream.fd, first, 0, first.length, stream.pos, next);
    }
  }
  issue();
}
WriteStream.prototype._write = function (chunk, codec, done) {
  streamWrite(this, [chunk], false, done);
};
WriteStream.prototype._writev = function (entries, done) {
  streamWrite(this, entries.map(item => item.chunk), true, done);
};
WriteStream.prototype.close = function (cb) {
  streamCloseCallback(this, cb);
  if (this.writableFinished) return this.destroy();
  if (!this.autoClose) this.once('finish', () => this.destroy());
  if (!this.writableEnded) this.end();
};
WriteStream.prototype.destroySoon = WriteStream.prototype.end;
fs.ReadStream = fs.FileReadStream = ReadStream;
fs.WriteStream = fs.FileWriteStream = WriteStream;
fs.createReadStream = (path, opts) => new ReadStream(path, opts);
fs.createWriteStream = (path, opts) => new WriteStream(path, opts);

const W = R.fsWatchCore;
const activeWatches = new Map();
const closingWatches = [];
const beginTimers = R.beginTimers;
R.beginTimers = () => {
  // Event watches disappear after the check phase. Polling stops at once.
  while (closingWatches.length) activeWatches.delete(closingWatches.pop());
  return beginTimers();
};
R.fsActiveHandles = () => [...activeWatches.values()].filter(w => w.ref).map(w => w.owner);
R.fsActiveResources = () => {
  const names = [];
  requests.visit((owner, type) => { if (type) names.push(type); });
  for (const w of activeWatches.values()) if (w.ref) names.push(w.type);
  return names;
};
function watchStart(owner, path, callback, interval = 0, bigint = false) {
  const type = interval ? 'StatWatcher' : 'FSEventWrap';
  const resource = new AsyncResource(type.toUpperCase(), { requireManualDestroy: true });
  try {
    const id = R.fsWatchDispatch(path, (...args) => {
      resource.runInAsyncScope(callback, owner, ...args);
    }, interval, bigint);
    activeWatches.set(id, { owner, type, resource, ref: true });
    return id;
  } catch (error) {
    resource.emitDestroy();
    throw error;
  }
}
function watchControl(id, state) {
  const active = activeWatches.get(id);
  if (!active || !active.resource) return;
  H.fsWatchControl(id, state < 0 ? null : state > 0);
  if (state >= 0) {
    active.ref = state > 0;
    return;
  }
  active.resource.emitDestroy();
  active.resource = undefined;
  if (active.ref && active.type === 'FSEventWrap') closingWatches.push(id);
  else activeWatches.delete(id);
}

function watchIgnore(ignore) {
  if (ignore == null) return () => false;
  const array = Array.isArray(ignore);
  const rules = Array.from(array ? ignore : [ignore], (rule, index) => {
    const label = array ? 'options.ignore[' + index + ']' : 'options.ignore';
    if (typeof rule === 'string') {
      if (!rule) throw coded(new TypeError("The property '" + label +
        "' must be a non-empty string. Received ''"), 'ERR_INVALID_ARG_VALUE');
      const basename = !rule.includes('/');
      return name => matchComponent(basename ? posix.basename(name) : name, rule);
    }
    if (R.builtins.util.types.isRegExp(rule)) return name => RegExp.prototype.exec.call(rule, name) !== null;
    if (typeof rule === 'function') return rule;
    throw coded(new TypeError('The "' + label +
      '" property must be one of type string or function or an instance of RegExp. Received ' +
      R.received(rule)), 'ERR_INVALID_ARG_TYPE');
  });
  return bytes => {
    const name = Buffer.from(bytes).toString();
    return rules.some(rule => rule(name));
  };
}

const watchIDs = new WeakMap();
class FSWatcher extends R.builtins.events {
  #handles;
  constructor(file, opts) {
    super();
    this.#handles = W.create(opts.persistent === undefined || !!opts.persistent, watchControl);
    const ignore = watchIgnore(opts.ignore);
    const codec = opts.codec;
    try {
      const id = watchStart(this, file, (error, mask, raw) => {
        if (!W.owns(this.#handles, '', id)) return;
        if (error) {
          this.close();
          this.emit('error', error);
          return;
        }
        if (raw && ignore(raw)) return;
        this.emit('change', mask & 1 ? 'rename' : 'change', raw && decode(raw, codec));
      });
      watchIDs.set(this, id);
      W.attach(this.#handles, '', id);
    } catch (error) {
      if (error.code !== 'ENOENT' || opts.throwIfNoEntry !== false) throw error;
    }
  }
  ref() { W.ref(this.#handles, true); return this; }
  unref() { W.ref(this.#handles, false); return this; }
  close() {
    if (W.close(this.#handles)) process.nextTick(() => this.emit('close'));
  }
}

// Inotify supplies the child name on its directory watch. Keep a separate
// watch on a link's target, but never walk through it into another tree.
function childControl(id, state) {
  const child = activeWatches.get(id)?.owner;
  if (state < 0) child?.close();
  else if (state > 0) child?.ref();
  else child?.unref();
}
const SingleWatcher = FSWatcher;
const RecursiveWatcher = class FSWatcher extends R.builtins.events {
  #handles;
  #ignore;
  #closed = false;
  constructor(file, opts) {
    super();
    for (const prop of ['recursive', 'persistent', 'throwIfNoEntry']) {
      if (opts[prop] != null && typeof opts[prop] !== 'boolean') {
        throw R.invalidArgType('options.' + prop, 'boolean', opts[prop]);
      }
    }
    this.#ignore = watchIgnore(opts.ignore);
    this.#handles = W.create(opts.persistent !== false, childControl);
    const path = posix.resolve(typeof file === 'string' ? file : Buffer.from(file).toString());
    try {
      this.#update(path, '', fs.statSync(path), true);
    } catch (error) {
      if (error.code === 'ENOENT' && opts.throwIfNoEntry === false) return;
      this.close();
      error.filename = path;
      throw error;
    }
  }
  #arm(path, name, type) {
    const child = new SingleWatcher(path, { codec: 'utf8' });
    const id = watchIDs.get(child);
    W.attach(this.#handles, name, id);
    child.on('error', err => this.emit('error', err));
    child.on('change', (event, filename) => {
      if (!W.owns(this.#handles, name, id)) return;
      if (type === 3) {
        this.emit('change', 'rename', name);
        return;
      }
      if (type !== 2) {
        if (fs.statSync(path, { throwIfNoEntry: false })) {
          this.emit('change', 'change', posix.basename(path));
        } else this.#update(path, name, undefined, false);
        return;
      }
      if (filename == null) {
        this.#update(path, name, fs.statSync(path, { throwIfNoEntry: false }), false);
        return;
      }
      const relative = name ? name + '/' + filename : filename;
      if (!W.known(this.#handles, relative) && this.#ignore(relative)) return;
      const target = join(path, filename);
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat && !name && !fs.statSync(path, { throwIfNoEntry: false })) {
        this.#update(path, name, undefined, false);
      } else this.#update(target, relative, stat, false);
    });
  }
  #update(path, name, entry, initial) {
    const type = !entry ? 0 : entry.isDirectory() ? 2 : entry.isSymbolicLink() ? 3 : 1;
    const action = W.observe(this.#handles, name, type, initial);
    if (action === 'skip') return;
    if (action === 'rename' || action === 'change') this.emit('change', action, name);
    if (!type || this.#closed) return;
    if ((type !== 1 || !name) && !W.armed(this.#handles, name)) {
      try { this.#arm(path, name, type); }
      catch (error) {
        if (error.code !== 'ENOENT' || (!name && initial)) throw error;
        W.detach(this.#handles, name);
        return;
      }
    }
    if (type !== 2) return;
    // Arm before reading. A folder may already contain files by the time
    // the parent's creation event is delivered.
    let children;
    try { children = fs.readdirSync(path, { withFileTypes: true }); }
    catch (error) {
      if ((error.code !== 'ENOENT' && error.code !== 'ENOTDIR') || (!name && initial)) throw error;
      if (!initial) this.emit('change', 'rename', name);
      W.detach(this.#handles, name);
      return;
    }
    for (const child of children) {
      if (this.#closed) break;
      const relative = name ? name + '/' + child.name : child.name;
      if (!W.known(this.#handles, relative) && !this.#ignore(relative)) {
        this.#update(join(path, child.name), relative, child, initial);
      }
    }
  }
  ref() { W.ref(this.#handles, true); }
  unref() { W.ref(this.#handles, false); }
  close() {
    if (!W.close(this.#handles)) return;
    this.#closed = true;
    this.emit('close');
  }
};
fs.watch = (p, value, listener) => {
  if (typeof value === 'function') { listener = value; value = undefined; }
  if (listener !== undefined) validateCallback(listener);
  const opts = nameOptions(value);
  const { signal } = opts;
  if (signal != null && typeof signal.addEventListener !== 'function') {
    throw invalid('options.signal', 'an AbortSignal');
  }
  const Watcher = opts.recursive ? RecursiveWatcher : FSWatcher;
  const watcher = new Watcher(pathOf(p), opts);
  if (listener) watcher.on('change', listener);
  if (signal) {
    const abort = () => watcher.close();
    if (signal.aborted) process.nextTick(abort);
    else {
      const subscription = R.builtins.events.addAbortListener(signal, abort);
      watcher.once('close', () => subscription[Symbol.dispose]());
    }
  }
  return watcher;
};
promises.watch = async function* _watch(p, value = {}) {
  const opts = { ...objectOptions(value) };
  const { signal, recursive = false, overflow = 'ignore', maxQueue = 2048 } = opts;
  if (typeof recursive !== 'boolean') throw R.invalidArgType('options.recursive', 'boolean', recursive);
  if (!recursive) {
    pathOf(p);
    if (opts.persistent !== undefined && typeof opts.persistent !== 'boolean') {
      throw R.invalidArgType('options.persistent', 'boolean', opts.persistent);
    }
    integer(maxQueue, 'options.maxQueue', Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    if (overflow !== 'ignore' && overflow !== 'error') {
      throw coded(new TypeError("The property 'options.overflow' must be one of: 'ignore', 'error'. Received " +
        R.builtins.util.inspect(overflow)), 'ERR_INVALID_ARG_VALUE');
    }
    // The promise API accepts string encodings, unlike the callback API
    // which also accepts 'buffer'. throwIfNoEntry applies only to fs.watch.
    if (opts.encoding && !Buffer.isEncoding(opts.encoding)) {
      throw coded(new TypeError("The argument 'encoding' is invalid encoding. Received " +
        R.builtins.util.inspect(opts.encoding)), 'ERR_INVALID_ARG_VALUE');
    }
    opts.throwIfNoEntry = true;
  }
  if (!(recursive && signal === null)) validateSignal(signal);
  if (signal?.aborted) throw abortError(signal);
  // Only the native watcher buffers while the consumer is suspended. The
  // recursive watcher receives one notification per pending next() call.
  const limit = recursive ? 1 : Math.max(0, Math.min(maxQueue, 0x7fffffff));
  const queue = W.backlog(limit, !recursive && overflow === 'error');
  let wake, failure, closed = false;
  function notify() { wake?.(); wake = undefined; }
  const watcher = fs.watch(p, opts, (eventType, filename) => {
    // Overflow replaces pending events with a single error. Keep the
    // watcher alive until next() observes it or return() closes it.
    if (failure || (recursive && !wake)) return;
    const event = recursive ? { eventType, filename } : { __proto__: null, eventType, filename };
    const status = W.enqueue(queue, event);
    if (status === 'error') {
      failure = coded(new Error('fs.watch() queued more than ' + maxQueue + ' events'),
        'ERR_FS_WATCH_QUEUE_OVERFLOW');
    } else if (status === 'drop') process.emitWarning('fs.watch maxQueue exceeded');
    notify();
  });
  watcher.on('error', err => { failure = err; notify(); });
  watcher.on('close', () => { closed = true; notify(); });
  try {
    for (;;) {
      const next = W.take(queue, null);
      if (next) yield next;
      else if (failure) throw failure;
      else if (signal?.aborted) throw abortError(signal);
      else if (closed) return;
      else await new Promise(resolve => { wake = resolve; });
    }
  } finally {
    watcher.close();
  }
};

const pollers = new Map();
const pollState = new WeakMap();
class StatWatcher extends R.builtins.events {
  #handles;
  #path;
  constructor(file, opts) {
    super();
    this.#path = file;
    this.#handles = W.create(opts.persistent === undefined || !!opts.persistent, watchControl);
    pollState.set(this, W.poll(this.#handles));
    const interval = Math.max(1, integer(opts.interval ?? 5007, 'interval', 0, 0xffffffff));
    const id = watchStart(this, file, (err, current, previous) => {
      if (!W.owns(this.#handles, '', id)) return;
      if (err) this.emit('error', err);
      else this.emit('change', statsFor(current), statsFor(previous));
    }, interval, opts.bigint === true);
    W.attach(this.#handles, '', id);
  }
  ref() { W.hold(pollState.get(this), true); return this; }
  unref() { W.hold(pollState.get(this), false); return this; }
  stop() {
    if (!W.close(this.#handles)) return;
    pollers.delete(this.#path);
    process.nextTick(() => this.emit('stop'));
  }
}
const pollPath = p => R.builtins.path.resolve(Buffer.from(pathOf(p)).toString());
fs.watchFile = (p, value, listener) => {
  const path = pollPath(p);
  if (value === null || typeof value !== 'object') { listener = value; value = undefined; }
  validateCallback(listener, 'listener');
  let watcher = pollers.get(path);
  if (watcher) W.subscribe(pollState.get(watcher), true);
  else {
    watcher = new StatWatcher(path, options(value));
    pollers.set(path, watcher);
  }
  watcher.on('change', listener);
  return watcher;
};
fs.unwatchFile = (p, listener) => {
  const watcher = pollers.get(pollPath(p));
  if (!watcher) return;
  if (typeof listener === 'function') {
    const before = watcher.listenerCount('change');
    watcher.removeListener('change', listener);
    if (watcher.listenerCount('change') < before) W.subscribe(pollState.get(watcher), false);
  } else watcher.removeAllListeners('change');
  if (!watcher.listenerCount('change')) watcher.stop();
};

// uv_dir_t is an opaque native cursor. MoonBit orders concurrent read/close
// requests, including the choice to reject a synchronous call during a read.
const D = R.fsDirCore;
const directoryState = new WeakMap();
const dirSecret = Symbol('directory');
function makeCursor(id) {
  return { id, resource: new AsyncResource('DIRHANDLE') };
}
const directoryCleanup = new FinalizationRegistry(state => {
  const release = () => {
    try { sync(closeDir(state)); }
    catch (err) { process.emitWarning(err); }
    finally { D.finish(state.order); }
  };
  // An async read may still be using a cursor. Reserve the close behind it
  // just like an explicit close(), without keeping the Dir object alive.
  if (D.reserve(state.order, true, false, release) === 'ready') release();
});
function dirState(dir) {
  const state = directoryState.get(dir);
  if (!state) throw coded(new TypeError('Expected a Dir receiver'), 'ERR_INVALID_THIS');
  return state;
}
function* nextDirEntry(state) {
  const { frames, opts } = state;
  for (;;) {
    const frame = frames[frames.length - 1];
    if (frame.index === frame.entries.length) {
      frame.entries = yield ['readdir', frame.id, opts.bufferSize, opts.raw];
      frame.index = 0;
      if (!frame.entries.length) {
        if (frames.length === 1) return null;
        frames.pop();
        yield ['closedir', frame.id];
        continue;
      }
    }
    const name = frame.entries[frame.index++];
    let type = frame.entries[frame.index++];
    if (type === constants.UV_DIRENT_UNKNOWN) {
      type = F.fileType((yield ['lstat', join(frame.path, name)]).mode);
    }
    if (opts.recursive && type === constants.UV_DIRENT_DIR) {
      const path = join(frame.path, name);
      const cursor = yield ['opendir', path];
      frames.push({ ...cursor, path, entries: [], index: 0 });
    }
    return new Dirent(outputName(name, opts), type, frame.path);
  }
}
function* closeDir(state) {
  let error;
  while (state.frames.length) {
    const frame = state.frames.pop();
    try { yield ['closedir', frame.id]; }
    catch (err) { error ||= err; }
  }
  if (error) throw error;
}
function dirRun(dir, close, synchronous, callback) {
  const state = dirState(dir);
  const task = close ? closeDir(state) : nextDirEntry(state);
  const run = () => {
    submit(task, (err, entry) => {
      D.finish(state.order);
      if (err || close) callback(err);
      else callback(null, entry);
    });
  };
  switch (D.reserve(state.order, close, synchronous, run)) {
    case 'closed': {
      const error = coded(new Error('Directory handle was closed'), 'ERR_DIR_CLOSED');
      if (close && !synchronous) return process.nextTick(callback, error);
      throw error;
    }
    case 'busy':
      throw coded(new Error('Concurrent directory operation'), 'ERR_DIR_CONCURRENT_OPERATION');
    case 'queued':
      if (close) directoryCleanup.unregister(dir);
      return;
  }
  if (close) directoryCleanup.unregister(dir);
  if (!synchronous) return run();
  try { return sync(task); }
  finally { D.finish(state.order); }
}
class Dir {
  constructor(key, cursor, path, opts = undefined) {
    if (key !== dirSecret) throw invalid('handle', 'an open directory');
    const order = D.create();
    const frames = [{ ...cursor, path, entries: [], index: 0 }];
    directoryState.set(this, { path, opts, order, frames });
    directoryCleanup.register(this, { order, frames }, this);
  }
  get path() { return dirState(this).path; }
  readSync() { return dirRun(this, false, true); }
  closeSync() { return dirRun(this, true, true); }
  read(cb) {
    if (cb === undefined) return asPromise(this.read.bind(this));
    return dirRun(this, false, false, validateCallback(cb, 'callback'));
  }
  close(cb) {
    if (cb === undefined) return asPromise(this.close.bind(this));
    return dirRun(this, true, false, validateCallback(cb, 'callback'));
  }
  async *entries() {
    try {
      for (;;) {
        const entry = await this.read();
        if (entry === null) return;
        yield entry;
      }
    } finally {
      await this.close();
    }
  }
}
Object.defineProperty(Dir.prototype, Symbol.asyncIterator, {
  value: Dir.prototype.entries, writable: true, configurable: true,
});
if (Symbol.dispose) Dir.prototype[Symbol.dispose] = function dispose() {
  try { this.closeSync(); }
  catch (err) { if (err.code !== 'ERR_DIR_CLOSED') throw err; }
};
if (Symbol.asyncDispose) Dir.prototype[Symbol.asyncDispose] = async function asyncDispose() {
  try { await this.close(); }
  catch (err) { if (err.code !== 'ERR_DIR_CLOSED') throw err; }
};
fs.Dir = Dir;
define('opendir', function* (p, value) {
  const path = pathOf(p);
  const opts = nameOptions(value);
  const size = opts.bufferSize === undefined ? 32 :
    integer(opts.bufferSize, 'options.bufferSize', 1, 0xffffffff);
  opts.bufferSize = Math.min(size, 4096);
  const request = ['opendir', path];
  request.promised = false;
  const cursor = yield request;
  return new Dir(dirSecret, cursor, path, opts);
});

// File-backed blobs keep a path and an identity snapshot. Each materialization
// checks that the descriptor still names the same file before and after I/O.
function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}
function* blobSegment(path, snapshot, start, size) {
  function verify(raw) {
    const st = statsFor(raw);
    if (!sameFile(st, snapshot) || st.size !== snapshot.size || st.mtimeNs !== snapshot.mtimeNs) {
      throw new Error('File changed');
    }
  }
  try {
    const fd = yield ['open', path, constants.O_RDONLY, 0];
    try {
      verify(yield ['fstat', fd, true]);
      const output = new Uint8Array(size);
      let pos = 0;
      while (pos < size) {
        const chunk = yield ['read', fd, Math.min(size - pos, 524288), start + pos];
        if (!chunk.length) throw new Error('File ended early');
        output.set(chunk, pos);
        pos += chunk.length;
      }
      verify(yield ['fstat', fd, true]);
      return output;
    } finally {
      yield ['close', fd];
    }
  } catch {
    throw new DOMException('The blob could not be read', 'NotReadableError');
  }
}
function fileBlob(path, snapshot, start, size, type, sliced) {
  // Blob.slice has already converted both arguments to clamped integers.
  const bound = n => n < 0 ? Math.max(0, size + n) : Math.min(n, size);
  function read(offset, length) {
    return new Promise((resolve, reject) => {
      submit(blobSegment(path, snapshot, start + offset, length), (err, bytes) =>
        err ? reject(err) : resolve(bytes));
    });
  }
  return R.fileBlob({
    size, type,
    readSync: () => sync(blobSegment(path, snapshot, start, size)),
    read: () => read(0, size),
    slice(from, to, contentType) {
      const first = bound(from);
      const length = Math.max(0, bound(to) - first);
      const mime = new Blob([], { type: contentType }).type;
      return fileBlob(path, snapshot, start + first, length, mime, true);
    },
    stream() {
      let offset = 0;
      let canceled = false;
      return new ReadableStream({
        type: 'bytes',
        async pull(controller) {
          const n = Math.min(65536, size - offset);
          const bytes = await read(offset, n);
          if (canceled) return;
          offset += n;
          if (n) controller.enqueue(bytes);
          if (offset === size) {
            controller.close();
            controller.byobRequest?.respond(0);
          }
        },
        cancel() { canceled = true; }
      });
    }
  }, sliced);
}
function openAsBlobSync(file, opts = {}) {
  const { type = '' } = objectOptions(opts);
  if (typeof type !== 'string') throw R.invalidArgType('options.type', 'string', type);
  const path = pathOf(file);
  const snapshot = fs.statSync(path, { bigint: true });
  const source = typeof path === 'string' ? path : Buffer.from(path);
  return fileBlob(source, snapshot, 0, Number(snapshot.size), type, false);
}
fs.openAsBlobSync = openAsBlobSync;
fs.openAsBlob = (path, opts = {}) => Promise.resolve(openAsBlobSync(path, opts));

const tree = R.fsTreeCore;
const posix = R.builtins.path.posix;
function printablePath(path) {
  return typeof path === 'string' ? path : Buffer.from(path).toString();
}
function parentPath(path) {
  if (typeof path === 'string') return posix.dirname(path);
  return Buffer.from(posix.dirname(Buffer.from(path).toString('latin1')), 'latin1');
}
function copyError(reason, source, destination, synchronous, pathOverride) {
  const src = printablePath(source);
  const dest = printablePath(destination);
  const descriptions = {
    same: ['EINVAL', 22, 'Invalid src or dest', 'src and dest cannot be the same', 'EINVAL'],
    descendant: ['EINVAL', 22, 'Invalid src or dest',
      'cannot copy ' + src + ' to a subdirectory of self ' + dest, 'EINVAL'],
    linkInside: ['EINVAL', 22, 'Invalid src or dest',
      'cannot copy ' + src + ' to a subdirectory of self ' + dest, 'EINVAL'],
    linkOutside: ['SYMLINK_TO_SUBDIRECTORY', 22, 'Cannot overwrite symlink in subdirectory of self',
      'cannot overwrite ' + dest + ' with ' + src, 'EINVAL'],
    isDirectory: ['EISDIR', 21, 'Path is a directory', src + ' is a directory (not copied)', 'EISDIR'],
    directoryToFile: ['DIR_TO_NON_DIR', 21, 'Cannot overwrite non-directory with directory',
      'cannot overwrite non-directory ' + dest + ' with directory ' + src, 'EISDIR'],
    fileToDirectory: ['NON_DIR_TO_DIR', 20, 'Cannot overwrite directory with non-directory',
      'cannot overwrite directory ' + dest + ' with non-directory ' + src, 'ENOTDIR'],
    exists: ['EEXIST', 17, 'Target already exists', dest + ' already exists', 'EEXIST'],
    fifo: ['FIFO_PIPE', 22, 'Cannot copy a FIFO pipe', src + ' is a FIFO pipe', 'EINVAL'],
    socket: ['SOCKET', 22, 'Cannot copy a socket', src + ' is a socket', 'EINVAL'],
    unsupported: ['UNKNOWN', 22, 'Cannot copy unknown file type', src, 'EINVAL'],
  };
  const [suffix, errno, label, message, code] = descriptions[reason];
  const name = reason === 'isDirectory' ? 'ERR_FS_EISDIR' : 'ERR_FS_CP_' + suffix;
  if (synchronous && reason !== 'exists') {
    const details = {
      same: message + ' ' + dest,
      descendant: 'Cannot copy ' + src + '/ to a subdirectory of self ' + dest,
      isDirectory: 'Recursive option not enabled, cannot copy a directory: ' + src + '/',
      linkOutside: message,
    };
    return coded(new Error(details[reason] || message[0].toUpperCase() + message.slice(1)), name);
  }
  const path = pathOverride ?? (reason === 'isDirectory' ? src : dest);
  const info = { message, path, syscall: 'cp', errno, code };
  return Object.assign(coded(new Error(label + ': cp returned ' + code + ' (' + message + ') ' + path), name),
    { name: 'SystemError', info, errno, syscall: 'cp', path });
}
function* maybeStat(path, follow) {
  try { return statsFor(yield [follow ? 'stat' : 'lstat', path, true]); }
  catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return undefined;
  }
}
function* includesParent(directory, target) {
  // A parent symlink may point back into the input even when absolute paths
  // have distinct lexical prefixes. Do not start copying into that directory.
  let parent = parentPath(target);
  for (;;) {
    const st = yield* maybeStat(parent, true);
    if (st && sameFile(st, directory)) return true;
    const next = parentPath(parent);
    if (printablePath(next) === printablePath(parent)) return false;
    parent = next;
  }
}
function linkTarget(file, target) {
  if (target[0] === 47) return Buffer.from(target);
  // Path operations on Latin-1 strings preserve all POSIX filename bytes.
  const work = Buffer.from(process.cwd()).toString('latin1');
  const dir = Buffer.from(parentPath(file)).toString('latin1');
  return Buffer.from(posix.resolve(work, dir, Buffer.from(target).toString('latin1')), 'latin1');
}
function* copyLink(from, to, output, verbatim, syncCheck) {
  const raw = yield ['readlink', from, true];
  const target = linkTarget(from, raw);
  if (output?.isSymbolicLink()) {
    const previous = linkTarget(to, yield ['readlink', to, true]);
    const sourceDir = syncCheck ? (yield* maybeStat(from, true))?.isDirectory() === true :
      statsFor(yield ['stat', from]).isDirectory();
    const destDir = syncCheck ? statsFor(yield ['stat', to]).isDirectory() : sourceDir;
    const action = tree.link(target.toString('latin1'), previous.toString('latin1'), sourceDir, destDir);
    if (action !== 'replace') throw copyError(action, target, previous, syncCheck, printablePath(to));
    yield ['unlink', to];
  }
  // Let symlink report EEXIST when a regular file already occupies 'to'.
  yield ['symlink', verbatim ? raw : target, to, 0];
}
function* copyTimes(from, to) {
  const current = statsFor(yield ['stat', from]);
  yield ['utime', to, current.atimeMs / 1000, current.mtimeMs / 1000];
}
function* copyTree(source, destination, opts = {}, synchronous) {
  objectOptions(opts);
  for (const key of ['dereference', 'errorOnExist', 'force', 'preserveTimestamps',
                    'recursive', 'verbatimSymlinks']) {
    if (key in opts && typeof opts[key] !== 'boolean') {
      throw R.invalidArgType('options.' + key, 'boolean', opts[key]);
    }
  }
  const {
    dereference = false, errorOnExist = false, force = true, preserveTimestamps = false,
    recursive = false, verbatimSymlinks = false, filter,
  } = opts;
  if (filter !== undefined && typeof filter !== 'function') {
    throw R.invalidArgType('options.filter', 'function', filter);
  }
  const mode = integer(opts.mode ?? 0, 'mode', 0, 7);
  if (dereference && verbatimSymlinks) {
    throw coded(new TypeError('Option "dereference" cannot be used in combination with option "verbatimSymlinks"'),
      'ERR_INCOMPATIBLE_OPTION_PAIR');
  }
  const src = pathOf(source, 'src');
  const dst = pathOf(destination, 'dest');
  const stack = [{ from: src, to: dst, root: true }];
  const active = new Set();
  while (stack.length) {
    const item = stack.pop();
    const { from, to, root } = item;
    if (item.leaving) {
      active.delete(item.leaving);
      if (preserveTimestamps) yield* copyTimes(from, to);
      if (item.permissions !== undefined) yield ['chmod', to, item.permissions];
      continue;
    }
    if (filter && !(yield ['predicate', filter, from, to])) continue;
    const input = statsFor(yield [dereference ? 'stat' : 'lstat', from, true]);
    const output = yield* maybeStat(to, dereference);
    const sourceType = F.fileType(Number(input.mode));
    let ownType = sourceType;
    let otherType = output ? F.fileType(Number(output.mode)) : 0;
    const id = input.dev + ':' + input.ino;
    let same = !!output && sameFile(input, output);
    // Synchronous top-level validation also compares the physical targets.
    // Nested links in the walk keep their independent link identities.
    if (synchronous && root && !dereference && (input.isSymbolicLink() || output?.isSymbolicLink())) {
      let actual = input;
      if (input.isSymbolicLink()) {
        try { actual = statsFor(yield ['stat', from, true]); }
        catch (err) {
          err.syscall = 'lstat';
          err.message = err.message.replace(', stat ', ', lstat ');
          throw err;
        }
        if (actual.isDirectory()) ownType = constants.UV_DIRENT_DIR;
      }
      const existing = output?.isSymbolicLink() ? yield* maybeStat(to, true) : output;
      same = same || !!existing && sameFile(actual, existing);
    }
    if (active.has(id)) {
      const path = printablePath(from);
      throw Object.assign(coded(new Error("ELOOP: too many symbolic links encountered, stat '" + path + "'"),
        'ELOOP'), { syscall: 'stat', errno: -R.builtins.os.constants.errno.ELOOP, path });
    }
    let inside = false;
    if (!same && root && input.isDirectory()) {
      inside = tree.descendant(posix.resolve(printablePath(from)), posix.resolve(printablePath(to))) ||
        (yield* includesParent(input, to));
    }
    let replaceDirectory = false;
    if (!root && synchronous && !filter && dereference && input.isFile() && output?.isDirectory()) {
      const sourceLink = statsFor(yield ['lstat', from]);
      if (sourceLink.isSymbolicLink()) {
        replaceDirectory = !statsFor(yield ['lstat', to]).isSymbolicLink();
        otherType = constants.UV_DIRENT_FILE;
      }
    }
    const action = tree.step(ownType, otherType, same, inside, recursive, force, errorOnExist);
    if (action === 'skip') continue;
    if (!['mkdir', 'merge', 'copy', 'symlink'].includes(action)) {
      throw copyError(action, from, to, synchronous);
    }
    if (root && !output) yield* makeDirectory(parentPath(to), { recursive: true });
    const permissions = Number(input.mode & 0o7777n);
    if (sourceType === constants.UV_DIRENT_LINK) {
      yield* copyLink(from, to, output, verbatimSymlinks, synchronous && (root || !!filter));
      continue;
    }
    if (action === 'mkdir' || action === 'merge') {
      if (action === 'mkdir') {
        const make = ['mkdir', to, permissions | 0o700];
        // The unfiltered asynchronous tree copy starts its callback-based
        // directory job after promise-based validation has completed.
        if (!filter && !dereference) make.promised = false;
        yield make;
      }
      active.add(id);
      stack.push({ leaving: id, from, to, permissions: action === 'mkdir' ? permissions : undefined });
      const names = yield ['scandir', from, true];
      for (let i = names.length - 2; i >= 0; i -= 2) {
        const raw = Buffer.from(names[i]);
        const decoded = raw.toString();
        const name = Buffer.from(decoded).equals(raw) ? decoded : raw;
        stack.push({ from: join(from, name), to: join(to, name) });
      }
      continue;
    }
    if (output) yield [replaceDirectory ? 'rmdir' : 'unlink', to];
    yield ['copyfile', from, to, mode];
    if (preserveTimestamps) yield* copyTimes(from, to);
    yield ['chmod', to, permissions];
  }
}
fs.cpSync = (src, dest, opts) => sync(copyTree(src, dest, opts, true));
fs.cp = (src, dest, opts, callback) => {
  if (typeof opts === 'function') { callback = opts; opts = undefined; }
  submit(copyTree(src, dest, opts, false), callback, false, true);
};
promises.cp = (src, dest, opts) => asPromise(cb => submit(copyTree(src, dest, opts, false), cb));

// Consume paths one directory at a time. A literal prefix is opened directly,
// so absolute globs do not scan every directory between "/" and the prefix.
const G = R.fsGlobCore;
const matchComponent = (name, token) => R.pathCore.matchesGlob(name, token, false);
function globPatterns(pattern, name) {
  if (!Array.isArray(pattern)) {
    if (name === 'options.exclude') throw R.invalidArgType(name, 'function or string[]', pattern);
    if (typeof pattern !== 'object') throw R.invalidArgType(name, 'string', pattern);
    throw invalid(name, 'an instance of Array. Received ' + R.received(pattern));
  }
  for (let i = 0; i < pattern.length; ++i) {
    if (typeof pattern[i] !== 'string') {
      throw R.invalidArgType(name + '[' + i + ']', 'string', pattern[i]);
    }
  }
  return pattern;
}
function* globWalk(pattern, opts = {}, asynchronous = false) {
  const { withFileTypes, exclude } = objectOptions(opts);
  const followSymlinks = opts.followSymlinks ?? false;
  const maxDepth = opts.maxDepth ?? Infinity;
  if (typeof followSymlinks !== 'boolean') {
    throw R.invalidArgType('options.followSymlinks', 'boolean', followSymlinks);
  }
  if (maxDepth !== Infinity) integer(maxDepth, 'options.maxDepth', 0, Number.MAX_SAFE_INTEGER);
  const base = pathOf(opts.cwd ?? '.', 'options.cwd');
  if (typeof base !== 'string') throw invalid('options.cwd', 'a string or URL');
  const root = posix.resolve(base);
  const cwd = asynchronous ? root : base;
  const exclusions = exclude == null || typeof exclude === 'function' ? [] :
    globPatterns(exclude, 'options.exclude').map(item => posix.resolve(root, item));
  const patterns = typeof pattern === 'string' ? [pattern] : globPatterns(pattern, 'patterns');
  function matchesExclusion(label, directory) {
    if (exclusions.length === 0) return false;
    const target = posix.resolve(root, label) + (directory ? '/' : '');
    return exclusions.some(item => matchComponent(target, item));
  }
  const results = new Set();
  const depthOf = file => {
    if (maxDepth === Infinity) return 0;
    const relative = posix.relative(root, posix.resolve(file));
    return relative ? relative.split('/').length : 0;
  };
  // Array exclusions apply to paths. Function exclusions participate in
  // traversal, visiting globstar children and prospective subdirectories.
  const filter = typeof exclude === 'function' ? exclude : null;
  function branchExcluded(label) {
    if (matchesExclusion(label, true)) return true;
    if (!filter) return false;
    if (!withFileTypes) return !!filter(label);
    // Traversal candidates are reported against the search root. For a
    // subpattern callback Node instead uses the displayed relative path.
    // Inspect that name without walking the second directory tree.
    const local = posix.resolve(label);
    if (local !== root && !tree.descendant(root, local) &&
        !tree.descendant(posix.resolve('.'), local)) return false;
    let stat;
    try { stat = fs.lstatSync(label); }
    catch { return false; }
    return !!filter(new DirentFromStats(label, stat));
  }
  function skipPrefix(label, directory) {
    if (!filter && !exclusions.length) return false;
    // Literal prefixes skip directory enumeration but their parents still
    // participate in filtering. Leave the final literal filename untouched.
    const branches = [];
    for (let part = directory ? label : posix.dirname(label);
         part !== '.' && part !== '/'; part = posix.dirname(part)) {
      branches.push(part);
    }
    while (branches.length) {
      const current = branches.pop();
      if (matchesExclusion(current, false)) return true;
      if (branchExcluded(current)) return true;
    }
    return false;
  }
  const pending = [];
  for (const group of patterns) {
    for (const item of R.pathCore.expandGlob(group)) {
      if (!item || item === '.' || item === './') continue;
      const absolute = posix.isAbsolute(item);
      const segments = posix.normalize(item).split('/').filter(Boolean);
      const first = segments.findIndex(part => /[*?\[({]/.test(part));
      const count = first < 0 ? segments.length : first;
      const prefix = segments.slice(0, count).join('/');
      const label = absolute ? '/' + prefix : prefix || '.';
      const file = absolute ? label : posix.join(cwd, label);
      const task = {
        file, label, cursor: G.create(segments.slice(count)), directoriesOnly: item.endsWith('/'),
        ancestors: new Set(), explicit: true,
      };
      if (first < 0) pending.unshift(task);
      else pending.push(task);
    }
  }
  while (pending.length) {
    const { file, label, cursor, directoriesOnly, ancestors, explicit } = pending.pop();
    const depth = depthOf(file);
    const above = maxDepth !== Infinity && tree.descendant(posix.resolve(file), root);
    if (depth > maxDepth && !above) continue;
    let st, physical;
    try {
      st = yield* maybeStat(file, false);
      if (!st) continue;
      physical = st.isSymbolicLink() && (explicit || followSymlinks)
        ? yield* maybeStat(file, true) : st;
    } catch (err) {
      if (['ELOOP', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) continue;
      throw err;
    }
    const isDir = !!physical?.isDirectory();
    const entry = explicit || !posix.isAbsolute(file) ? new DirentFromStats(file, st) :
      new Dirent(posix.basename(file), F.fileType(Number(st.mode)), posix.dirname(file));
    if (explicit && label !== '.' &&
        (matchesExclusion(label, false) || skipPrefix(label, G.subtree(cursor)))) continue;
    if (depth <= maxDepth && (G.matched(cursor) || G.directory(cursor) && isDir) &&
        (!directoriesOnly || isDir) && !results.has(label)) {
      results.add(label);
      yield ['match', withFileTypes ? entry : label];
    }
    if (!isDir || !G.subtree(cursor) || (depth >= maxDepth && !above)) continue;
    const id = physical.dev + ':' + physical.ino;
    if (ancestors.has(id)) continue;
    const visited = new Set(ancestors);
    visited.add(id);
    let entries;
    try { entries = yield ['scandir', file, false]; }
    catch (err) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) continue;
      throw err;
    }
    for (let i = 0; i < entries.length; i += 2) {
      const name = entries[i];
      const next = G.advance(cursor, name, matchComponent);
      if (!G.matched(next) && !G.subtree(next)) continue;
      const actual = posix.join(file, name);
      const shown = posix.join(label, name);
      let type = entries[i + 1];
      if (type === constants.UV_DIRENT_UNKNOWN) {
        const found = yield* maybeStat(actual, false);
        if (!found) continue;
        type = F.fileType(Number(found.mode));
      }
      const child = new Dirent(name, type, file);
      const directory = child.isDirectory();
      const descend = directory || (followSymlinks && child.isSymbolicLink());
      if (matchesExclusion(shown, false)) continue;
      if (filter && G.globstar(cursor)) {
        const value = withFileTypes ? new Dirent(name, type, posix.resolve(file)) : name;
        if (filter(value)) continue;
      }
      if (G.matched(next) && !(G.directory(next) && directory) &&
          (!directoriesOnly || directory) && !results.has(shown) && depthOf(actual) <= maxDepth) {
        results.add(shown);
        if (withFileTypes && !posix.isAbsolute(actual)) {
          // Synchronous relative results use lstat metadata for the
          // returned path. Absolute entries already came from scandir.
          const info = yield* maybeStat(actual, false);
          if (info) yield ['match', new DirentFromStats(actual, info)];
        } else yield ['match', withFileTypes ? child : shown];
      }
      if (descend && G.subtree(next)) {
        // A trailing globstar can rule out descending into a directory
        // without ruling out the directory entry itself.
        if (branchExcluded(shown)) continue;
        pending.push({ file: actual, label: shown, cursor: next, directoriesOnly,
          ancestors: visited, explicit: false });
      }
    }
  }
}
fs.globSync = (pattern, opts) => {
  const iterator = globWalk(pattern, opts);
  const matches = [];
  let step = iterator.next();
  while (!step.done) {
    if (step.value[0] === 'match') {
      matches.push(step.value[1]);
      step = iterator.next();
    } else {
      let result;
      try { result = syncRequest(step.value); }
      catch (err) { step = iterator.throw(err); continue; }
      step = iterator.next(result);
    }
  }
  return matches;
};
promises.glob = async function* (pattern, opts) {
  const iterator = globWalk(pattern, opts, true);
  let step = iterator.next();
  while (!step.done) {
    if (step.value[0] === 'match') {
      yield step.value[1];
      step = iterator.next();
    } else {
      let result;
      try {
        result = await new Promise((resolve, reject) => {
          asyncRequest(step.value, (err, value) => err ? reject(err) : resolve(value));
        });
      } catch (err) { step = iterator.throw(err); continue; }
      step = iterator.next(result);
    }
  }
};
fs.glob = (pattern, opts, callback) => {
  if (typeof opts === 'function') { callback = opts; opts = undefined; }
  validateCallback(callback);
  (async () => {
    const matches = [];
    for await (const item of promises.glob(pattern, opts)) matches.push(item);
    return matches;
  })().then(value => process.nextTick(callback, null, value), err => process.nextTick(callback, err));
};

// Utf8Stream has different buffering rules from Writable. In particular,
// flushSync may drain later messages while an asynchronous write owns its
// current chunk, and rotation must wait for that outstanding operation.
const U = R.fsWriterCore;
function unwritten(data, bytesWritten) {
  if (typeof data !== 'string') return data.subarray(bytesWritten);
  if (bytesWritten === Buffer.byteLength(data)) return '';
  return data.slice(U.prefix(data, bytesWritten));
}
class Utf8Stream extends R.builtins.events {
  #api;
  #fd = -1;
  #file = null;
  #target;
  #writing = false;
  #inFlight = false;
  #syncing = false;
  #failed = false;
  #closing = false;
  #ending = false;
  #destroyed = false;
  #running = false;
  #drain = false;
  #reopen;
  #queue;
  #current;
  #flush = [];
  #retry;
  #retries = 0;
  #maxRetries;
  #retryTimer;
  #interval;
  constructor(opts = {}) {
    super();
    if (!opts || typeof opts !== 'object') throw invalid('options', 'an object');
    const { mode, sync = false, fsync = false, append = true, mkdir = false,
      contentMode = 'utf8', minLength = 0, maxLength = 0, periodicFlush = 0 } = opts;
    const maximum = opts.maxWrite || 16384;
    integer(minLength, 'minLength');
    integer(maxLength, 'maxLength');
    integer(maximum, 'maxWrite', 1);
    integer(periodicFlush, 'periodicFlush');
    if (minLength >= maximum) {
      throw coded(new RangeError('minLength must be smaller than maxWrite'), 'ERR_INVALID_ARG_VALUE');
    }
    if (contentMode !== 'utf8' && contentMode !== 'buffer') throw bad('options.contentMode');
    this.#api = opts.fs ? { ...fs, ...opts.fs } : fs;
    this.#retry = opts.retryEAGAIN ?? (() => true);
    if (typeof this.#retry !== 'function') throw invalid('options.retryEAGAIN', 'a function');
    this.#maxRetries = integer(opts.maxWriteRetries ?? 0, 'options.maxWriteRetries', 0, 0xffffffff);
    this.#queue = U.create(minLength, maxLength, maximum);
    for (const [key, value] of Object.entries({
      mode, sync, fsync, append, mkdir, contentMode, minLength, maxLength, periodicFlush
    })) Object.defineProperty(this, key, { value });
    const target = opts.fd ?? opts.dest;
    if (typeof target === 'number') {
      this.#fd = descriptor(target);
      process.nextTick(() => this.emit('ready'));
    } else {
      if (target == null) throw invalid('fd', 'a number or string');
      this.#target = pathOf(target);
      this.#open(this.#target);
    }
    if (periodicFlush) {
      this.#interval = setInterval(() => {
        if (U.length(this.#queue)) this.flush();
      }, periodicFlush);
      this.#interval.unref();
    }
  }
  get file() { return this.#file; }
  get fd() { return this.#fd; }
  get writing() { return this.#writing; }
  #open(path) {
    this.#writing = true;
    const previous = this.#fd;
    const flags = this.append ? 'a' : 'w';
    const opened = (err, fd) => {
      this.#writing = false;
      if (err) {
        if (previous < 0) {
          this.#destroyed = true;
          for (const cb of this.#flush.splice(0)) cb?.(err);
        }
        this.emit('error', err);
        this.#pump();
        return;
      }
      this.#file = path;
      this.#fd = fd;
      if (previous >= 0 && previous !== fd && previous !== 1 && previous !== 2) {
        this.#api.close(previous, closeError => { if (closeError) this.emit('error', closeError); });
      }
      if (this.sync) process.nextTick(() => this.emit('ready'));
      else this.emit('ready');
      if (previous >= 0) this.#queueDrain();
      this.#pump();
    };
    if (this.sync) {
      let fd;
      try {
        if (this.mkdir) this.#api.mkdirSync(parentPath(path), { recursive: true });
        fd = this.#api.openSync(path, flags, this.mode);
      } catch (err) {
        this.#writing = false;
        if (previous >= 0 && this.listenerCount('error')) process.nextTick(() => this.emit('error', err));
        throw err;
      }
      opened(null, fd);
    } else {
      const begin = err => err ? opened(err) : this.#api.open(path, flags, this.mode, opened);
      if (this.mkdir) this.#api.mkdir(parentPath(path), { recursive: true }, begin);
      else begin();
    }
  }
  #batch() {
    const pieces = U.take(this.#queue);
    if (pieces.length === 1) return pieces[0];
    return this.contentMode === 'utf8' ? pieces.join('') : Buffer.concat(pieces);
  }
  #pump() {
    if (this.#running || this.#closing) return;
    this.#running = true;
    try {
      for (;;) {
        const busy = this.#writing || this.#syncing || this.#failed && !this.#destroyed;
        let action = U.next(this.#queue, busy, this.#destroyed,
          this.#reopen !== undefined, this.#flush.length > 0, this.#ending);
        if (this.#current?.length && !busy && !this.#destroyed) action = 'write';
        switch (action) {
          case 'open': {
            const path = this.#reopen;
            this.#reopen = undefined;
            this.#open(path);
            break;
          }
          case 'write': {
            if (!this.#current?.length) this.#current = this.#batch();
            this.#issue();
            break;
          }
          case 'flush': {
            const callbacks = this.#flush.splice(0);
            this.#syncing = true;
            const done = err => {
              this.#syncing = false;
              if (err && !U.flushError(err.code ?? '')) err = null;
              for (const cb of callbacks) cb?.(err || null);
              this.#pump();
            };
            if (this.fsync) process.nextTick(done);
            else this.#api.fsync(this.#fd, done);
            break;
          }
          case 'close': return this.#close();
          default: return;
        }
      }
    } finally { this.#running = false; }
  }
  #canRetry(err, data) {
    if (this.#destroyed || !U.retry(err?.code ?? '', this.#retries, this.#maxRetries) ||
        !this.#retry(err, data.length, U.length(this.#queue))) return false;
    this.#retries++;
    return true;
  }
  #issue() {
    const data = this.#current;
    this.#writing = true;
    this.#inFlight = true;
    const done = (err, n) => {
      this.#inFlight = false;
      if (err) {
        if (this.#canRetry(err, data)) {
          if (this.sync) {
            nativeSync('retryDelay', 100);
            this.#writing = false;
            return;
          }
          this.#retryTimer = setTimeout(() => {
            this.#retryTimer = undefined;
            this.#writing = false;
            this.#pump();
          }, 100);
          return;
        }
        this.#writing = false;
        this.#failed = true;
        this.#retries = 0;
        const callbacks = this.#flush.splice(0);
        for (const cb of callbacks) cb?.(err);
        if (!callbacks.some(Boolean) || this.listenerCount('error')) this.emit('error', err);
        if (this.#destroyed || this.#ending && this.#failed) this.#close();
        return;
      }
      this.#retries = 0;
      this.#current = unwritten(data, n ?? Buffer.byteLength(data));
      this.emit('write', n);
      if (this.fsync) this.#api.fsyncSync(this.#fd);
      this.#writing = false;
      this.#queueDrain();
      this.#pump();
    };
    if (this.sync) {
      let n;
      try { n = this.#api.writeSync(this.#fd, data); }
      catch (err) { return done(err); }
      done(null, n);
    } else if (this.contentMode === 'utf8') {
      this.#api.write(this.#fd, data, 'utf8', done);
    } else this.#api.write(this.#fd, data, 0, data.length, null, done);
  }
  #queueDrain() {
    if (this.#drain) return;
    this.#drain = true;
    process.nextTick(() => {
      this.#drain = false;
      if (!this.#closing && !this.#ending && !this.#destroyed && !this.#current?.length &&
          U.length(this.#queue) <= this.minLength) this.emit('drain');
    });
  }
  #close() {
    if (this.#closing) return;
    this.#closing = true;
    clearInterval(this.#interval);
    const finish = err => {
      if (err) this.emit('error', err);
      if (this.#ending && !this.#destroyed) this.emit('finish');
      this.emit('close');
    };
    const close = () => {
      if (this.#fd > 2) this.#api.close(this.#fd, err => process.nextTick(finish, err));
      else process.nextTick(finish);
    };
    if (this.#fd > 2 && !this.fsync) this.#api.fsync(this.#fd, close);
    else close();
  }
  write(value) {
    if (this.#closing || this.#destroyed) throw coded(new Error('Stream destroyed'), 'ERR_STREAM_DESTROYED');
    let data = value;
    if (this.contentMode === 'utf8') {
      if (typeof data !== 'string') throw invalid('data', 'of type string');
    } else {
      if (!ArrayBuffer.isView(data)) throw invalid('data', 'an ArrayBufferView');
      data = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    }
    if (!U.offer(this.#queue, data, data.length, this.#current?.length ?? 0)) this.emit('drop', value);
    else {
      this.#failed = false;
      this.#pump();
    }
    return U.length(this.#queue) + (this.#current?.length ?? 0) < Math.max(16384, this.minLength);
  }
  flush(callback) {
    if (callback !== undefined) validateCallback(callback);
    if (this.#closing || this.#destroyed) {
      const err = coded(new Error('Stream destroyed'), 'ERR_INVALID_STATE');
      if (callback) return process.nextTick(callback, err);
      throw err;
    }
    if (!this.#writing && !U.length(this.#queue)) this.#queueDrain();
    this.#failed = false;
    this.#flush.push(callback);
    this.#pump();
  }
  flushSync() {
    if (this.#fd < 0) throw coded(new Error('Stream is not ready'), 'ERR_INVALID_STATE');
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
      this.#writing = false;
    }
    let data = this.#inFlight ? null : this.#current;
    if (!this.#inFlight) this.#current = undefined;
    while (data?.length || U.length(this.#queue)) {
      if (!data?.length) data = this.#batch();
      let written;
      try { written = this.#api.writeSync(this.#fd, data); }
      catch (err) {
        if (this.#canRetry(err, data)) {
          nativeSync('retryDelay', 100);
          continue;
        }
        this.#retries = 0;
        U.restore(this.#queue, data, data.length);
        throw err;
      }
      this.#retries = 0;
      data = unwritten(data, written ?? Buffer.byteLength(data));
      if (this.fsync) this.#api.fsyncSync(this.#fd);
    }
    this.#pump();
  }
  reopen(path = this.#target) {
    if (!path) throw bad('file');
    this.#file = this.#target = this.#reopen = pathOf(path);
    this.#pump();
  }
  end() {
    this.#ending = true;
    this.#pump();
  }
  destroy() {
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#writing = false;
    }
    this.#destroyed = true;
    if (this.#fd < 0 && this.#flush.length) {
      const err = coded(new Error('Stream destroyed'), 'ERR_INVALID_STATE');
      for (const cb of this.#flush.splice(0)) if (cb) process.nextTick(cb, err);
    }
    this.#pump();
  }
}
if (Symbol.dispose) Utf8Stream.prototype[Symbol.dispose] = Utf8Stream.prototype.destroy;
fs.Utf8Stream = Utf8Stream;
for (const api of [fs, promises]) {
  for (const [key, fn] of Object.entries(api)) {
    if (typeof fn === 'function' && !fn.name) {
      Object.defineProperty(fn, 'name', { value: key, configurable: true });
    }
  }
}
