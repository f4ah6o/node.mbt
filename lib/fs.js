// The MoonBit transfer protocol owns open/read/write/flush/close transitions.
// Keep byte views, callbacks and error objects inside this JS context.
const F = R.fsCore;
const nativeSync = H.fsSync;
const nativeAsync = H.fsAsync;
const nativePromise = H.fsPromise;
const promiseCallbacks = new WeakSet();
const { AsyncResource } = R.builtins.async_hooks;
const { ReadableStream: FileReadableStream } = R.builtins['stream/web'];
// A request remains visible through the callback's entire microtask
// checkpoint. The next host completion must see only unfinished requests.
const nativeRequestIDs = new WeakMap();
class FSReqCallback {
  constructor(oncomplete) {
    if (typeof oncomplete === 'function') this.oncomplete = oncomplete;
  }
  cancel() {
    // Request cancellation is best effort. libuv delivers ECANCELED only
    // if the queued operation has not started. An AbortSignal separately
    // rejects its consumer even when the underlying work has already begun.
    const id = nativeRequestIDs.get(this);
    if (id !== undefined) H.fsCancel(id);
  }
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
    if (signal) {
      subscription = request instanceof FSReqCallback ? R.addPersistentAbortListener(signal, cancel) :
        R.builtins.events.addAbortListener(signal, cancel);
    }
    id = dispatch(name, (error, result) => {
      nativeRequestIDs.delete(request);
      subscription?.[Symbol.dispose]();
      if (!requests.finish(ticket)) return;
      callback(error, result);
    }, ...args);
    if (request instanceof FSReqCallback) nativeRequestIDs.set(request, id);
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
promises.constants = constants;
Object.defineProperties(fs, {
  constants: { value: constants, enumerable: true },
  promises: { get() { return promises; }, enumerable: true, configurable: true },
});

if (H.threadId) H.fsTrackDescriptors(true, (fd, duplicate) => {
  const reason = duplicate ? 'opened in unmanaged mode twice' : 'closed but not opened in unmanaged mode';
  process.emitWarning('File descriptor ' + fd + ' ' + reason);
});

function coded(error, code) {
  error.code = code;
  return error;
}
class SystemError extends Error {
  constructor(code, label, info) {
    super();
    let message = label + ': ' + info.syscall + ' returned ' + info.code + ' (' + info.message + ')';
    if (info.path !== undefined) message += ' ' + info.path;
    this.code = code;
    Object.defineProperties(this, {
      name: { value: 'SystemError', configurable: true, writable: true },
      message: { value: message, configurable: true, writable: true },
      info: { value: info, configurable: true, enumerable: true }
    });
    for (const key of ['errno', 'syscall', 'path']) {
      if (key === 'path' && info.path === undefined) continue;
      Object.defineProperty(this, key, {
        configurable: true, enumerable: true,
        get() {
          return key === 'path' && info.path != null ? info.path.toString() : info[key];
        },
        set(value) {
          if (key === 'path') info.path = value ? Buffer.from(value.toString()) : undefined;
          else info[key] = value;
        }
      });
    }
  }
  toString() { return this.name + ' [' + this.code + ']: ' + this.message; }
}
R.SystemError = SystemError;
const fileSystemError = (code, label, info) => new SystemError(code, label, info);
function invalid(name, expected) {
  return coded(new TypeError('The "' + name + '" argument must be ' + expected), 'ERR_INVALID_ARG_TYPE');
}
function bad(name) {
  return coded(new TypeError('Invalid value for "' + name + '"'), 'ERR_INVALID_ARG_VALUE');
}
function outOfRange(name, allowed, value, decorate = coded) {
  const grouped = (typeof value === 'bigint' || Number.isInteger(value)) &&
    (value > 0x100000000 || value < -0x100000000);
  const given = grouped ? R.builtins.util.inspect(value, { numericSeparator: true }) :
    typeof value === 'bigint' ? value + 'n' : String(value);
  return decorate(new RangeError('The value of "' + name + '" is out of range. It must be ' +
    allowed + '. Received ' + given), 'ERR_OUT_OF_RANGE');
}
function integer(value, name, min = 0, max = 0x7fffffff, decorate = coded) {
  if (typeof value !== 'number') throw R.invalidArgType(name, 'number', value);
  if (!Number.isInteger(value)) throw outOfRange(name, 'an integer', value, decorate);
  if (value < min || value > max) {
    throw outOfRange(name, '>= ' + min + ' && <= ' + max, value, decorate);
  }
  return value;
}
function validateCallback(cb, name = 'cb') {
  if (typeof cb !== 'function') throw R.invalidArgType(name, 'function', cb);
  return cb;
}
function validateSignal(signal) {
  if (signal !== undefined && (signal === null || typeof signal !== 'object' || !('aborted' in signal))) {
    throw R.codedError(new TypeError('The "options.signal" property must be an instance of AbortSignal. Received ' +
      R.received(signal)), 'ERR_INVALID_ARG_TYPE');
  }
}
class AbortError extends Error {
  constructor(message = 'The operation was aborted', options = undefined) {
    if (options !== undefined && typeof options !== 'object') {
      throw R.invalidArgType('options', 'object', options);
    }
    super(message, options);
    this.code = 'ABORT_ERR';
    this.name = 'AbortError';
  }
}
function abortError(signal) {
  return new AbortError(undefined, { cause: signal?.reason });
}
function pathOf(value, name = 'path') {
  if (typeof value === 'string' || value instanceof Uint8Array) {
    if (value.includes(typeof value === 'string' ? '\0' : 0)) {
      throw R.codedError(new TypeError("The argument '" + name +
        "' must be a string, Uint8Array, or URL without null bytes. Received " +
        R.builtins.util.inspect(value)), 'ERR_INVALID_ARG_VALUE');
    }
  } else if (R.builtins.url?.URL && value instanceof R.builtins.url.URL) {
    return pathOf(R.builtins.url.fileURLToPath(value), name);
  } else {
    throw R.invalidArgType(name, 'string or an instance of Buffer or URL', value);
  }
  return value;
}
R.fsPathOf = pathOf;
// Native descriptor checks attach a code to a plain error. The public
// callback read/write overloads validate fd earlier, using JS validators
// whose error string also includes that code.
function descriptor(fd) {
  if (typeof fd !== 'number') throw invalid('fd', 'of type number. Received ' + R.received(fd));
  return integer(fd, 'fd');
}
function getValidatedFd(fd, name = 'fd') {
  return integer(fd, name, 0, 0x7fffffff, R.codedError) + 0;
}
// Whole-file operations distinguish paths from file descriptors before
// validating the descriptor. Only signed int32 values take the fd branch.
const isFd = value => Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff;
function flags(value, name = 'flags') {
  if (value == null) value = 'r';
  if (typeof value === 'number') return integer(value, name, -2147483648, 0x7fffffff, R.codedError) + 0;
  const mask = typeof value === 'string' ? F.flags(value, key => constants[key]) : -1;
  if (mask < 0) {
    throw R.codedError(new TypeError("The argument 'flags' is invalid. Received " +
      R.builtins.util.inspect(value)), 'ERR_INVALID_ARG_VALUE');
  }
  return mask;
}
function mode(value, fallback, name = 'mode') {
  if (value == null && fallback !== undefined) return fallback;
  if (typeof value === 'string') {
    if (!/^[0-7]+$/.test(value)) {
      const label = name.includes('.') ? 'property' : 'argument';
      throw R.codedError(new TypeError("The " + label + " '" + name +
        "' must be a 32-bit unsigned integer or an octal string. Received " +
        R.builtins.util.inspect(value)), 'ERR_INVALID_ARG_VALUE');
    }
    value = parseInt(value, 8);
  }
  return integer(value, name, 0, 0xffffffff, R.codedError);
}
// access and copyFile accept a nullable native mode. The host truncates
// finite fractional values before applying the three-bit mask limit.
function accessOrCopyMode(value) {
  if (value == null) return 0;
  if (typeof value !== 'number') {
    throw coded(new TypeError('mode must be int32 or null/undefined'), 'ERR_INVALID_ARG_TYPE');
  }
  if (!Number.isFinite(value)) {
    throw coded(new RangeError('mode is out of range'), 'ERR_OUT_OF_RANGE');
  }
  const mask = Math.trunc(value);
  if (mask < 0 || mask > 7) {
    throw coded(new RangeError('mode is out of range: >= 0 && <= 7'), 'ERR_OUT_OF_RANGE');
  }
  return mask;
}
function objectOptions(opts) {
  if (opts === undefined) return {};
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw R.invalidArgType('options', 'object', opts);
  }
  return opts;
}
function options(value, defaults = {}) {
  if (value == null || typeof value === 'function') return defaults;
  if (typeof value === 'string') return { ...defaults, encoding: value };
  if (typeof value !== 'object') {
    throw R.codedError(new TypeError('The "options" argument must be one of type string or object. Received ' +
      R.received(value)), 'ERR_INVALID_ARG_TYPE');
  }
  return value;
}
function assertEncoding(value) {
  if (value && !Buffer.isEncoding(value)) {
    const received = R.builtins.util.inspect(value);
    throw R.codedError(new TypeError("The argument 'encoding' is invalid encoding. Received " +
      received), 'ERR_INVALID_ARG_VALUE');
  }
}
function encoding(value, fallback) {
  if (value !== 'buffer') assertEncoding(value);
  return value || fallback;
}
const noOptions = Object.freeze(Object.create(null));
function getOptions(value, defaults = noOptions) {
  const opts = options(value, defaults);
  if (opts !== defaults) {
    if (opts.encoding !== 'buffer') assertEncoding(opts.encoding);
    if (opts.signal !== undefined) validateSignal(opts.signal);
  }
  return opts;
}
function textEncoding(codec) {
  // 'buffer' requests raw directory entries and link targets. It is not
  // an encoding for converting text to or from the contents of a file.
  if (codec === 'buffer') {
    throw R.codedError(new TypeError('Unknown encoding: ' + codec), 'ERR_UNKNOWN_ENCODING');
  }
  return codec;
}
function bytes(value) {
  if (!ArrayBuffer.isView(value)) throw invalid('buffer', 'an ArrayBufferView');
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}
function dataBytes(value, codec) {
  if (typeof value === 'string') return Buffer.from(value, textEncoding(codec) || 'utf8');
  if (!ArrayBuffer.isView(value)) {
    throw R.invalidArgType('data', 'string or an instance of Buffer, TypedArray, or DataView', value);
  }
  return bytes(value);
}
function decode(value, codec) {
  const buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return !codec || codec === 'buffer' ? buffer : buffer.toString(codec);
}
function timestamp(value, name = 'time') {
  // Only a negative number requests the current time. Numeric strings and
  // Date values can represent explicit timestamps before the Unix epoch.
  if (typeof value === 'string' && !Number.isNaN(+value)) return +value;
  if (Number.isFinite(value)) return value < 0 ? Date.now() / 1000 : value;
  if (R.builtins.util.types.isDate(value)) return Date.prototype.getTime.call(value) / 1000;
  throw invalid(name, 'an instance of Date or an Time in seconds. Received ' + R.received(value));
}
fs._toUnixTimestamp = function toUnixTimestamp(value) { return timestamp(value, 'time'); };
// Linux has no lchmod syscall. The Promise API reports that explicitly.
fs.lchmod = fs.lchmodSync = undefined;
promises.lchmod = async (path, permissions) => {
  throw coded(new Error('The lchmod() method is not implemented'), 'ERR_METHOD_NOT_IMPLEMENTED');
};

// Errors re-enter the generator so a failed operation can still close an owned
// descriptor. Never catch an exception from the final user callback.
// Only recapture system errors produced by the synchronous host. A user
// callback (e.g. a filter or replacement binding) retains its own stack.
const syncSystemErrors = new WeakSet();
const hostErrors = new WeakSet();
const captureFsStack = Error.captureStackTrace;
function syncHost(...args) {
  R.traceSyncIO?.(args[0] + 'Sync');
  return syncHostCall(args);
}
function syncHostCall(args) {
  try { return nativeSync(...args); }
  catch (error) {
    if (R.builtins.util.types.isNativeError(error) &&
        typeof Object.getOwnPropertyDescriptor(error, 'errno')?.value === 'number') {
      syncSystemErrors.add(error);
      hostErrors.add(error);
    }
    throw error;
  }
}
function syncRequest(request, insideBinding) {
  if ((request[0] === 'read' || request[0] === 'write') && R.isVirtualFd?.(request[1]))
    return R.virtualFdIO(request, true);
  if (request[0] === 'realpathLookup') return syncHost(request[1], request[2], request[1] === 'lstat');
  if (request[0] === 'readDirectory') return fsBinding.readdir(...request.slice(1));
  if (request[0] === 'readdirRecursive') return fsBinding.readdirRecursive(...request.slice(1));
  if (request[0] === 'fileStat') return fsBinding[request[1]](request[2], request[3], undefined, request[4]);
  if (request[0] === 'readFileUtf8' || request[0] === 'writeFileUtf8') {
    return fsBinding[request[0]](...request.slice(1));
  }
  if (request[0] === 'dirents') return getDirents(request[1], request[2]);
  if (request[0] === 'flushFile') return fs.fsyncSync(request[1]);
  if (request[0] === 'opendir') return makeCursor(syncHost(...request));
  // Only a direct UTF-8 read bypasses sync diagnostics in Node.
  // UTF-8 writes still trace the individual descriptor operations.
  return insideBinding === 'read' ? syncHostCall(request) : syncHost(...request);
}
function sync(task, insideBinding = false, request = syncRequest) {
  let step = task.next();
  while (!step.done) {
    let result;
    try {
      result = request(step.value, insideBinding);
    } catch (err) {
      if (!insideBinding && syncSystemErrors.delete(err)) captureFsStack?.(err, sync);
      step = task.throw(err);
      continue;
    }
    step = task.next(result);
  }
  return step.value;
}
function asyncRequest([name, ...args], advance, promised = false, signal) {
  if ((name === 'read' || name === 'write') && R.isVirtualFd?.(args[0])) {
    let operation;
    try { operation = R.virtualFdIO([name, ...args], false); }
    catch (error) { return process.nextTick(advance, error); }
    return operation.then(value => advance(null, value), error => advance(error));
  }
  if (name === 'dirents') return getDirents(...args, advance);
  if (name === 'fileCallback') return fs[args.shift()](...args, advance);
  if (name === 'borrowedStat') {
    // Match the asynchronous open boundary without opening a second fd.
    if (R.isVirtualFd?.(args[0]))
      return process.nextTick(advance, R.virtualFdError('fstat'));
    process.nextTick(() => fsBinding.fstat(args[0], false, new FSReqCallback(advance)));
    return;
  }
  if (name === 'borrowedDone') return process.nextTick(advance);
  if (name === 'removeEntry') return fs[args.shift()](...args, advance);
  if (name === 'realpathLookup') {
    const [operation, file] = args;
    if (operation === 'lstat') process.nextTick(fs.lstat, file, { bigint: true }, advance);
    else fs[operation](file, advance);
    return;
  }
  if (name === 'retryDelay') {
    setTimeout(advance, args[0]);
    return;
  }
  try {
    if (name === 'readDirectory' || name === 'readdirRecursive' || name === 'fileStat') {
      const operation = name === 'readDirectory' ? 'readdir' :
        name === 'fileStat' ? args.shift() : name;
      const throwIfNoEntry = name === 'fileStat' ? args.pop() : undefined;
      args.push(promised ? usePromises : new FSReqCallback(advance));
      if (operation === 'stat' || signal) args.push(throwIfNoEntry);
      if (signal) args.push(signal);
      const result = fsBinding[operation](...args);
      if (promised) result.then(value => advance(null, value), advance);
      return;
    }
    if (name === 'readFileJob' || name === 'writeFileJob') {
      // Only the single worker job uses this provider. A handed-back fd
      // issues its own read and close requests, each with its own context.
      if (!promised) return nativeAsync(name, advance, ...args);
      const { promise, resolve, reject } = Promise.withResolvers();
      nativeAsync(name, (err, result) => err ? reject(err) : resolve(result), ...args);
      promise.then(value => advance(null, value), advance);
      return;
    }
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
function submit(task, cb, includeUndefined = false, promised = promiseCallbacks.has(cb)) {
  validateCallback(cb);
  let initial = true;
  function advance(error, result) {
    let step;
    try {
      step = error ? task.throw(error) : task.next(result);
    } catch (err) {
      if (initial && (promised || !(err instanceof AbortError))) throw err;
      cb(err);
      return;
    }
    if (step.done) {
      const args = step.value === undefined && !includeUndefined ? [null] : [null, step.value];
      if (initial) process.nextTick(cb, ...args);
      else cb(...args);
      return;
    }
    initial = false;
    const signal = step.value.abortable?.signal;
    if (signal !== undefined) {
      validateSignal(signal);
      if (signal.aborted) return cb(abortError(signal));
    }
    asyncRequest(step.value, advance, step.value.promised ?? promised, signal);
  }
  advance();
}
function completion(resolve, reject) {
  const done = (err, result) => err ? reject(err) : resolve(result);
  promiseCallbacks.add(done);
  return done;
}
function asPromise(fn, ...args) {
  return new Promise((resolve, reject) => fn(...args, completion(resolve, reject)));
}
// Async exports reject directly on validation errors. Wrapping validation
// in an additional Promise executor would delay rejection by two jobs.
function startRequest(fn, ...args) {
  const { promise, resolve, reject } = Promise.withResolvers();
  fn(...args, completion(resolve, reject));
  return promise;
}
// Keep the formal arity visible to callback adapters. A signature with an
// optional first option (stat, ftruncate) ends before its callback argument.
function arity(fn, count) {
  Object.defineProperty(fn, 'length', { value: count, configurable: true });
  return fn;
}
function define(name, create, promise = true, count = create.length, callbackCount = count + 1,
                limit = Infinity) {
  fs[name + 'Sync'] = function(...args) { return sync(create(...args)); };
  Object.defineProperty(fs[name + 'Sync'], 'name', { value: name + 'Sync', configurable: true });
  fs[name] = function(...args) {
    // Extra arguments cannot move a fixed callback slot. Promise wrappers
    // append an internal completion and never expose that slot to callers.
    if (args.length > limit && !promiseCallbacks.has(args[args.length - 1])) args.length = limit;
    if (name === 'close' && (args.length < 2 || args[1] === undefined)) {
      args = [args[0], error => { if (error) throw error; }];
    }
    // Node validates mode and length before checking for a callback.
    if ((name === 'chmod' || name === 'fchmod') && typeof args[args.length - 1] !== 'function') {
      if (name === 'chmod') pathOf(args[0]);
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
    if (name === 'truncate' && args[1] !== undefined && !promiseCallbacks.has(cb)) {
      integer(args[1], 'len', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    }
    if (name === 'stat' || name === 'lstat' || name === 'fstat') {
      if (promiseCallbacks.has(cb)) {
        const { signal } = objectOptions(args[1]);
        validateSignal(signal);
        if (signal?.aborted) throw abortError(signal);
      }
      else if (args[1] === null) args[1] = undefined;
      else if (name !== 'fstat' && typeof args[1] === 'object') encoding(args[1].encoding);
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
    // Capture the operation here. Replacing a callback export later does
    // not replace the corresponding fs/promises function.
    const operation = fs[name];
    promises[name] = arity(name === 'opendir' ?
      function(...args) { return asPromise(operation, ...args); } :
      async (...args) => startRequest(operation, ...args), width);
  }
}
function simple(name, operation, convert, promise = true, callbackCount) {
  define(name, function* (...args) {
    return yield [operation, ...convert(...args)];
  }, promise, convert.length, callbackCount, name === 'ftruncate' ? 3 : convert.length + 1);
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
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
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
function prepareWrite(data, value, kind = 'promise') {
  const opts = getOptions(value, { encoding: 'utf8', mode: 0o666, flag: 'w', flush: false });
  const flush = opts.flush ?? false;
  if (typeof flush !== 'boolean') throw R.invalidArgType('options.flush', 'boolean', flush);
  mode(opts.mode, 0o666);
  const flag = opts.flag || 'w';
  const utf8 = kind === 'sync' && typeof data === 'string' &&
    (opts.encoding === 'utf8' || opts.encoding === 'utf-8');
  // Reject bad top-level input before the path can be truncated. Conversion
  // of individual iterator items happens only as they are consumed.
  let payload = data;
  if (!utf8 && !ArrayBuffer.isView(data) && !(kind === 'promise' && iterableData(data))) {
    payload = dataBytes(data, typeof data === 'string' ? opts.encoding : undefined);
  }
  if (kind === 'promise') validateSignal(opts.signal);
  return { payload, opts, flag, flush, utf8 };
}
function* writeFileJob(path, mask, permissions, payload, options) {
  // The worker owns the complete operation. A later abort changes successful
  // completion without masking an open, write or close failure.
  yield ['writeFileJob', path, mask, permissions, payload];
  const signal = options.signal;
  if (signal?.aborted) throw abortError(signal);
}
function readOptions(value) {
  const opts = getOptions(value, { flag: 'r' });
  const { buffer } = opts;
  if (buffer !== undefined && typeof buffer !== 'function' && !ArrayBuffer.isView(buffer)) {
    readTarget(buffer, false);
  }
  return opts;
}
function promiseReadOptions(value) {
  const opts = readOptions(value);
  return { opts, flag: opts.flag || 'r' };
}
function prepareRead(value, kind, own) {
  if (kind === 'handle') {
    // The public promise API already validated the options. A decoder
    // must be accepted before fstat/read can advance the handle position.
    const { signal, encoding: codec } = value;
    return { opts: value, signal, codec: textEncoding(codec) };
  }
  if (kind === 'binding') return { opts: value, flag: value.flag, codec: value.encoding };
  const opts = readOptions(value);
  if (kind === 'sync') {
    const hasBuffer = opts.buffer !== undefined;
    const utf8 = (opts.encoding === 'utf8' || opts.encoding === 'utf-8') && !hasBuffer;
    return { opts, hasBuffer, utf8, flag: own || utf8 ? opts.flag : undefined };
  }
  const codec = opts.encoding;
  const signal = opts.signal ? opts.signal : undefined;
  if (!own) return { opts, codec, signal };
  const pending = opts.signal;
  if (pending?.aborted) throw abortError(pending);
  return { opts, codec, signal, flag: opts.flag };
}
function prepareReadTarget(opts, size, async) {
  const { buffer } = opts;
  if (buffer === undefined) return;
  const fromFactory = typeof buffer === 'function';
  const target = readTarget(fromFactory ? opts.buffer(size) : buffer, fromFactory);
  if (target.byteLength < size) {
    throw targetTooSmall(target.byteLength, size, typeof opts.buffer === 'function');
  }
  return { target, factory: async ? typeof opts.buffer === 'function' : fromFactory };
}
function decodeRead(data, codec) {
  // Empty buffers return before resolving the requested encoding.
  return codec && !data.byteLength ? '' : decode(data, textEncoding(codec));
}
function* readPromiseJob(path, flag, opts) {
  const result = yield ['readFileJob', path, flags(flag), F.chunkSize, true];
  if (ArrayBuffer.isView(result)) {
    const signal = opts.signal;
    if (signal?.aborted) throw abortError(signal);
    return decodeRead(result, opts.encoding ? opts.encoding : null);
  }
  const reader = new FileHandle(handleSecret, result, path);
  return closeAfter(readFromHandle(reader, opts, result.size), reader.close);
}
function* whole(read, file, data, value, callKind, knownSize) {
  const handle = callKind === 'handle' ? file : null;
  const viaSync = callKind === 'sync';
  const viaBinding = callKind === 'binding';
  const own = !handle && !isFd(file);
  const publicWrite = !read && (viaSync || callKind === 'callback');
  const config = read ? prepareRead(value, callKind, own) :
    publicWrite ? prepareWrite(data, value, callKind) : { opts: options(value) };
  const { opts, utf8 } = config;
  let { codec, hasBuffer, factory } = config;
  const supplied = read ? config.signal :
    publicWrite ? (viaSync ? undefined : opts.signal) : transferOptions(opts);
  const flag = read || publicWrite ? config.flag : opts.flag;
  const flush = !read && (publicWrite ? config.flush : opts.flush === true);
  const permissions = viaBinding && !read ? mode(opts.mode, 0o666) : 0o666;
  // Sync APIs validate the signal but do not subscribe to cancellation.
  const borrowedRead = read && callKind === 'callback' && isFd(file);
  let signal = viaSync || viaBinding || borrowedRead ? undefined : supplied;
  const callbackWrite = !read && callKind === 'callback' && (!own || flush);
  let payload;
  if (!read && !utf8) {
    // Callback overrides receive the caller's exact view. Native writes
    // slice by byte offsets, including for non-byte typed arrays.
    payload = publicWrite ? config.payload : dataBytes(data, 'utf8');
    if (publicWrite && !callbackWrite && typeof data !== 'string') payload = bytes(payload);
  }
  if (own && !read && signal?.aborted) throw abortError(signal);
  // The worker job captures the signal when submitted. An explicit open
  // instead captures it once the descriptor is available.
  if (own && publicWrite && !viaSync) signal = callbackWrite ? undefined : opts.signal;
  let input, mask;
  if (borrowedRead || callbackWrite) {
    // The stat binding or public fs.open / fs.write validates these inputs.
    input = file;
  } else if (own) {
    if (read && callKind === 'callback') mask = flags(flag, 'options.flag');
    // The regular synchronous path delegates validation to fs.openSync.
    input = viaSync && !utf8 ? file : pathOf(file);
    if (read && callKind === 'callback') hasBuffer = opts.buffer !== undefined;
  } else if (!handle) {
    input = descriptor(file);
  }
  if (utf8) {
    if (read) return yield ['readFileUtf8', input, flags(flag)];
    if (typeof data === 'string') {
      const request = ['writeFileUtf8', input, data, flags(flag), mode(opts.mode, 0o666)];
      // A requested flush must still happen before the owned fd is closed.
      if (flush) request.push(true);
      return yield request;
    }
  }
  if (own && !viaSync && !callbackWrite) {
    mask ??= flags(flag, viaBinding || flush ? 'flags' : 'options.flag');
  }
  if (own && publicWrite && !viaSync && !flush) {
    return yield* writeFileJob(input, mask, mode(opts.mode, 0o666), payload, { signal });
  }
  let target;
  const task = F.transfer(read, own, callbackWrite && own ? 0 : payload?.byteLength || 0,
    !handle && flush, viaSync || (!read && viaBinding), callbackWrite);
  if (borrowedRead) F.boundRead(task, -1, true);
  // On a borrowed fd the callback reader initializes its chunk list
  // after fstat. A failed stat still finishes the unprepared read context.
  let chunks = borrowedRead ? null : [];
  let fd = own ? -1 : input;
  const number = () => handle ? handle.fd : fd;
  let decodedReadSize;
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
    // On caller-owned fds there is no close request to carry a read
    // failure. Finish on the next tick with the bytes already collected,
    // leaving the descriptor positioned for its owner's next operation.
    if (action === 'done' || (borrowedRead && (action === 'read' || action === 'probe') &&
        supplied?.aborted)) {
      if (borrowedRead) yield ['borrowedDone'];
      if (failed && chunks !== null) throw failure;
      if (!read) return;
      const data = target ? target.subarray(0, F.position(task)) :
        chunks?.length === 1 ? chunks[0] : Buffer.concat(chunks);
      if (viaSync) codec = opts.encoding ? opts.encoding : null;
      return decodeRead(data, codec);
    }
    try {
      switch (action) {
        case 'open': {
          if (viaSync) {
            fd = fs.openSync(file, flag, read ? 0o666 : opts.mode);
            break;
          }
          if (callbackWrite) {
            fd = yield ['fileCallback', 'open', file, flag, opts.mode];
            break;
          }
          if (read && !viaBinding && !hasBuffer) {
            // One queued operation covers open, stat and a small regular
            // file. Other inputs retain the exact descriptor and size
            // observed by that job when entering the chunked protocol.
            const result = yield ['readFileJob', input, mask, F.chunkSize, false];
            if (ArrayBuffer.isView(result)) {
              if (signal?.aborted) throw abortError(signal);
              return decodeRead(result, codec);
            }
            fd = result.fd;
            knownSize = result.size;
            break;
          }
          fd = yield ['open', input, mask, permissions];
          break;
        }
        case 'fstat': {
          if (knownSize !== undefined) result = knownSize;
          else {
            // Descriptor and user-buffer reads expose the stat binding.
            const bound = viaSync || handle || !own || hasBuffer;
            const st = borrowedRead ? statRecord(yield ['borrowedStat', number()]) :
              bound ? statRecord(yield ['fileStat', 'fstat', number(), false, viaSync]) :
              yield ['fstat', number()];
            if (borrowedRead) chunks = [];
            const regular = F.fileType(st.mode) === constants.UV_DIRENT_FILE;
            result = regular ? st.size : 0;
          }
          if (handle) {
            if (signal?.aborted) throw abortError(signal);
            hasBuffer = opts.buffer !== undefined;
            if (hasBuffer) {
              signal = opts.signal;
              codec = opts.encoding;
            }
          }
          // A decoding FileHandle reader reuses a fixed-size input window.
          // A raw reader instead bounds its last request to the stat size.
          if (handle && codec && !hasBuffer && result > F.chunkSize) decodedReadSize = F.chunkSize;
          if ((hasBuffer || callKind === 'callback') && result <= 0x7fffffff) {
            const storage = prepareReadTarget(opts, result, !viaSync);
            if (storage) ({ target, factory } = storage);
          }
          if (target) {
            if (!result) F.boundRead(task, Math.min(0x7fffffff, target.byteLength), callKind === 'callback');
          } else if (viaSync && fs.readSync !== defaultReadSync && result > 0 && result <= 0x7fffffff) {
            target = Buffer.allocUnsafe(result);
          } else if (!codec || codec === 'buffer') {
            const storage = F.readStorage(result, own, viaSync, Buffer.poolSize >>> 1);
            if (storage === 'pooled') target = Buffer.allocUnsafe(result);
            else if (storage === 'dedicated') target = Buffer.allocUnsafeSlow(result);
          }
          break;
        }
        case 'probe':
          result = viaSync ? fs.readSync(fd, Buffer.allocUnsafe(1), 0, 1) :
            (yield ['read', number(), F.amount(task), -1]).byteLength;
          break;
        case 'overflow':
          throw targetTooSmall(target.byteLength, 0, factory);
        case 'read': {
          const amount = decodedReadSize ?? F.amount(task);
          // An overridden readSync receives the destination and full
          // remaining range. The built-in keeps native allocations bounded
          // and can transfer its backing store directly for a single read.
          if (viaSync && fs.readSync !== defaultReadSync) {
            const buffer = target || Buffer.allocUnsafe(amount);
            result = fs.readSync(fd, buffer, target ? F.position(task) : 0, amount);
            if (!target && result) chunks.push(buffer.subarray(0, result));
            break;
          }
          let part;
          try {
            part = yield ['read', number(), Math.min(amount, F.chunkSize), -1];
          } catch (error) {
            if (!borrowedRead || error.syscall !== 'read') throw error;
            result = 0;
            break;
          }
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
        case 'measure':
          signal = opts.signal;
          result = payload.byteLength;
          break;
        case 'write': {
          const start = F.position(task);
          const amount = F.amount(task);
          if (callbackWrite) {
            // Preserve the original view, including its type and byte
            // offset, across public fs.write calls and partial retries.
            result = yield ['fileCallback', 'write', fd, payload, start, amount, null];
          } else if (viaSync && fs.writeSync !== defaultWriteSync) {
            result = fs.writeSync(fd, typeof data === 'string' ? payload : data, start, amount);
          } else {
            result = yield ['write', number(), payload.subarray(start, start + amount), -1];
          }
          break;
        }
        case 'fsync':
          if (callbackWrite) yield ['fileCallback', 'fsync', fd];
          else yield [viaBinding ? 'fsync' : 'flushFile', fd];
          break;
        case 'close':
          if (viaSync) fs.closeSync(fd);
          else if (callbackWrite) yield ['fileCallback', 'close', fd];
          else yield ['close', fd];
          break;
        case 'abort': throw signalError ? reason : abortError(signal);
        case 'tooLarge': throw coded(new RangeError('File is too large for this engine'), 'ERR_FS_FILE_TOO_LARGE');
        case 'noProgress': throw coded(new Error('Write made no progress'), 'EIO');
        default: throw new Error('Unknown fs transfer step ' + action);
      }
    } catch (err) {
      if (!failed || (viaSync && action === 'close')) failure = err;
      else if (callbackWrite && action === 'close') failure = closingError(failure, err);
      failed = true;
    }
  }
}
fs.readFileSync = function readFileSync(file, opts) {
  return sync(whole(true, file, null, opts, 'sync'));
};
fs.readFile = function readFile(file, opts, cb) {
  if (cb === undefined) { cb = opts; opts = undefined; }
  submit(whole(true, file, null, opts, 'callback'), validateCallback(cb));
};
function readFromHandle(handle, opts, knownSize) {
  return asPromise(cb => submit(whole(true, handle, null, opts, 'handle', knownSize), cb));
}
fs.writeFileSync = function writeFileSync(file, data, opts) {
  return sync(whole(false, file, data, opts, 'sync'));
};
function appendOptions(file, value) {
  const original = getOptions(value, { encoding: 'utf8', mode: 0o666, flag: 'a' });
  mode(original.mode, 0o666);
  const opts = { ...original };
  if (!opts.flag || isFd(file)) opts.flag = 'a';
  return opts;
}
fs.appendFileSync = function appendFileSync(file, data, value) {
  fs.writeFileSync(file, data, appendOptions(file, value));
};
fs.writeFile = function writeFile(file, data, opts, cb) {
  if (cb === undefined) { cb = opts; opts = undefined; }
  submit(whole(false, file, data, opts, 'callback'), validateCallback(cb));
};
fs.appendFile = function appendFile(file, data, opts, cb) {
  if (cb === undefined) { cb = opts; opts = undefined; }
  validateCallback(cb);
  fs.writeFile(file, data, appendOptions(file, opts), cb);
};

function* openDescriptor(file, mask, permissions) {
  return yield ['open', file, mask, permissions];
}
fs.openSync = function openSync(file, flag, permissions) {
  const mask = flags(flag);
  permissions = mode(permissions, 0o666);
  return sync(openDescriptor(pathOf(file), mask, permissions));
};
fs.open = function open(file, flag, permissions, callback) {
  if (arguments.length < 3) {
    callback = flag;
    flag = 'r';
  } else if (typeof permissions === 'function') {
    callback = permissions;
    permissions = undefined;
  }
  permissions = mode(permissions, 0o666);
  const mask = flags(flag);
  submit(openDescriptor(pathOf(file), mask, permissions), callback);
};
simple('close', 'close', fd => [descriptor(fd)], false, 1);
simple('fsync', 'fsync', fd => [descriptor(fd)], false);
simple('fdatasync', 'fdatasync', fd => [descriptor(fd)], false);
simple('ftruncate', 'ftruncate', (fd, size = 0) => [descriptor(fd),
  Math.max(0, integer(size, 'len', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER))], false, 1);
define('truncate', function* (p, size) {
  if (size === undefined) size = 0;
  // The sync and promise variants open the path before ftruncate validates
  // the length. Always close a successfully opened descriptor on error.
  const fd = yield ['open', pathOf(p), flags('r+'), 0o666];
  try {
    const length = Math.max(0, integer(size, 'len', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER));
    return yield ['ftruncate', fd, length];
  } finally {
    yield ['close', fd];
  }
});
simple('access', 'access', (p, mask) => [pathOf(p), accessOrCopyMode(mask)]);
simple('unlink', 'unlink', p => [pathOf(p)]);
function checkRmdirOption(opts) {
  if (opts?.recursive !== undefined) {
    throw R.codedError(new TypeError("The property 'options.recursive' is no longer supported. Received " +
      R.builtins.util.inspect(opts.recursive)), 'ERR_INVALID_ARG_VALUE');
  }
}
function* removeDirectory(file, value, callback) {
  if (!callback) file = pathOf(file);
  checkRmdirOption(value);
  if (callback) file = pathOf(file);
  validateRmdirOptions(value);
  yield ['rmdir', file];
}
fs.rmdirSync = function rmdirSync(file, opts) {
  return sync(removeDirectory(file, opts, false));
};
fs.rmdir = function rmdir(file, opts, callback) {
  if (typeof opts === 'function') { callback = opts; opts = undefined; }
  if (typeof callback !== 'function') checkRmdirOption(opts);
  submit(removeDirectory(file, opts, true), callback);
};
promises.rmdir = async (file, opts) =>
  startRequest(done => submit(removeDirectory(file, opts, false), done));
simple('rename', 'rename', (a, b) => [pathOf(a, 'oldPath'), pathOf(b, 'newPath')]);
simple('link', 'link', (a, b) => [pathOf(a, 'existingPath'), pathOf(b, 'newPath')]);
function preprocessSymlinkDestination(target, type, linkPath) {
  // POSIX stores the target verbatim. Relative targets are resolved by
  // the filesystem from the link's parent at lookup time.
  return target;
}
simple('symlink', 'symlink', (target, p, type) => {
  if (type != null && type !== 'file' && type !== 'dir' && type !== 'junction') {
    throw coded(new TypeError("The argument 'type' must be one of: 'dir', 'file', 'junction', " +
      'null, undefined. Received ' + R.builtins.util.inspect(type)), 'ERR_INVALID_ARG_VALUE');
  }
  const flag = type === 'dir' ? constants.UV_FS_SYMLINK_DIR :
    type === 'junction' ? constants.UV_FS_SYMLINK_JUNCTION : 0;
  const destination = pathOf(target, 'target');
  const path = pathOf(p);
  return [preprocessSymlinkDestination(destination, type, path), path, flag];
});
simple('copyFile', 'copyfile', (a, b, mask) => [pathOf(a, 'src'), pathOf(b, 'dest'),
  accessOrCopyMode(mask)]);
simple('chmod', 'chmod', (p, permissions) => [pathOf(p), mode(permissions)]);
simple('fchmod', 'fchmod', (fd, permissions) => [descriptor(fd), mode(permissions)], false);
const owner = (id, name) => integer(id, name, -1, 0xffffffff);
// fchown checks ownership arguments before the callback and the descriptor.
// Keep descriptor conversion inside the generator, after submit validates cb.
function* changeOwner(fd, uid, gid) {
  return yield ['fchown', descriptor(fd), uid, gid];
}
fs.fchown = function fchown(fd, uid, gid, cb) {
  submit(changeOwner(fd, owner(uid, 'uid'), owner(gid, 'gid')), cb);
};
fs.fchownSync = function fchownSync(fd, uid, gid) {
  return sync(changeOwner(fd, owner(uid, 'uid'), owner(gid, 'gid')));
};
for (const prefix of ['', 'l', 'f']) {
  const normalize = prefix === 'f' ? descriptor : pathOf;
  if (prefix !== 'f') simple(prefix + 'chown', prefix + 'chown', (input, uid, gid) => [
    pathOf(input), owner(uid, 'uid'), owner(gid, 'gid')
  ]);
  simple(prefix + 'utimes', prefix + 'utime', (input, a, m) => [
    normalize(input), timestamp(a, prefix === 'f' ? 'atime' : undefined),
    timestamp(m, prefix === 'f' ? 'mtime' : undefined)
  ], prefix !== 'f');
}
let warnedExists = false;
fs.existsSync = function existsSync(p) {
  try {
    nativeSync('access', pathOf(p), constants.F_OK);
    return true;
  } catch (error) {
    if (!warnedExists && error?.code === 'ERR_INVALID_ARG_TYPE') {
      process.emitWarning('Passing invalid argument types to fs.existsSync is deprecated',
        'DeprecationWarning', 'DEP0187');
      warnedExists = true;
    }
    return false;
  }
};
fs.exists = function exists(p, cb) {
  validateCallback(cb);
  try { fs.access(p, constants.F_OK, err => cb(!err)); }
  catch { return cb(false); }
};
fs.exists[Symbol.for('nodejs.util.promisify.custom')] = p => new Promise(resolve => fs.exists(p, resolve));

const kinds = [
  ['Directory', constants.S_IFDIR], ['File', constants.S_IFREG],
  ['BlockDevice', constants.S_IFBLK], ['CharacterDevice', constants.S_IFCHR],
  ['SymbolicLink', constants.S_IFLNK], ['FIFO', constants.S_IFIFO], ['Socket', constants.S_IFSOCK],
];
const kind = Symbol('type');
const entryStats = Symbol('stats');
const statFields = ['dev', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'blksize', 'ino', 'size', 'blocks'];
const times = ['atime', 'mtime', 'ctime', 'birthtime'];
const partialNs = {
  atime: Symbol('partialAtimeNs'), mtime: Symbol('partialMtimeNs'),
  ctime: Symbol('partialCtimeNs'), birthtime: Symbol('kPartialBirthtimeNs')
};
class StatsBase {
  constructor(dev, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks) {
    Object.assign(this, { dev, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks });
  }
}
class Dirent {
  constructor(name, type, parentPath) {
    this.name = name;
    this.parentPath = parentPath;
    this[kind] = type;
  }
}
class DirentFromStats extends Dirent {
  constructor(file, stats, parentPath) {
    if (parentPath === undefined) super(posix.basename(file) || '/', null, posix.dirname(file));
    else super(file, null, parentPath);
    this[entryStats] = stats;
  }
}
for (const [suffix, mask] of kinds) {
  const name = 'is' + suffix;
  const type = F.fileType(mask);
  StatsBase.prototype[name] = function() { return this._checkModeProperty(mask); };
  // Dirent predicates are class methods. For-in traversal exposes only
  // the entry data, even though Stats predicates are enumerable.
  Object.defineProperty(Dirent.prototype, name, {
    configurable: true, writable: true,
    value: { [name]() { return this[kind] === type; } }[name],
  });
  DirentFromStats.prototype[name] = function() { return this[entryStats][name](); };
}
class Stats extends StatsBase {
  constructor(dev, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks,
              atimeS, atimeNs, mtimeS, mtimeNs, ctimeS, ctimeNs, birthtimeS, birthtimeNs) {
    super(dev, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks);
    this.atimeMs = atimeS * 1000 + atimeNs / 1e6;
    this.mtimeMs = mtimeS * 1000 + mtimeNs / 1e6;
    this.ctimeMs = ctimeS * 1000 + ctimeNs / 1e6;
    this.birthtimeMs = birthtimeS * 1000 + birthtimeNs / 1e6;
    // Floating-point milliseconds cannot recover all nine decimal places.
    this[partialNs.atime] = atimeNs;
    this[partialNs.mtime] = mtimeNs;
    this[partialNs.ctime] = ctimeNs;
    this[partialNs.birthtime] = birthtimeNs;
  }
}
class BigIntStats extends StatsBase {
  constructor(dev, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks,
              atimeNs, mtimeNs, ctimeNs, birthtimeNs) {
    super(dev, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks);
    // Truncate the complete signed timestamp, not the fractional part.
    const ns = [atimeNs, mtimeNs, ctimeNs, birthtimeNs];
    for (let i = 0; i < times.length; ++i) this[times[i] + 'Ms'] = ns[i] / 1000000n;
    for (let i = 0; i < times.length; ++i) this[times[i] + 'Ns'] = ns[i];
  }
}
let Instant;
function lazyStatTime(proto, name, read) {
  function cache(stat, value) {
    Object.defineProperty(stat, name, { value, writable: true, configurable: true, enumerable: true });
    return value;
  }
  Object.defineProperty(proto, name, {
    configurable: true, enumerable: true,
    get() { return cache(this, read(this)); },
    set(value) { cache(this, value); }
  });
}
for (const proto of [Stats.prototype, BigIntStats.prototype]) {
  for (const key of times) {
    lazyStatTime(proto, key, stat => new Date(Math.round(Number(stat[key + 'Ms']))));
  }
  for (const key of times) {
    lazyStatTime(proto, key + 'Instant', stat => {
      // The Temporal adapter is installed after fs, and is optional.
      Instant ??= globalThis.Temporal?.Instant;
      if (Instant === undefined) {
        throw R.codedError(new Error('Temporal is not supported in this environment'), 'ERR_NO_TEMPORAL');
      }
      const ns = proto === BigIntStats.prototype ? stat[key + 'Ns'] :
        BigInt(Math.floor(stat[key + 'Ms'] / 1000)) * 1000000000n + BigInt(stat[partialNs[key]]);
      return new Instant(ns);
    });
  }
}
Stats.prototype._checkModeProperty = function(property) {
  return (this.mode & constants.S_IFMT) === property;
};
BigIntStats.prototype._checkModeProperty = function(property) {
  return (this.mode & BigInt(constants.S_IFMT)) === BigInt(property);
};
const statFsFields = ['type', 'bsize', 'frsize', 'blocks', 'bfree', 'bavail', 'files', 'ffree'];
class StatFs {
  constructor(type, bsize, frsize, blocks, bfree, bavail, files, ffree) {
    Object.assign(this, { type, bsize, frsize, blocks, bfree, bavail, files, ffree });
  }
}
function getStatFsFromBinding(values) {
  return new StatFs(...statFsFields.map((_, index) => values[index]));
}
function statsFor(raw) {
  // In-memory operations already construct public Stats values.
  if (raw instanceof Stats || raw instanceof BigIntStats) return raw;
  const fields = statFields.map(key => raw[key]);
  if (typeof raw.mode === 'bigint') {
    const ns = times.map(key => BigInt(raw[key][0]) * 1000000000n + BigInt(raw[key][1]));
    return new BigIntStats(...fields, ...ns);
  }
  return new Stats(...fields, ...raw.atime, ...raw.mtime, ...raw.ctime, ...raw.birthtime);
}
function statRecord(values, offset = 0) {
  const raw = Object.create(null);
  for (const key of statFields) raw[key] = values[offset++];
  for (const key of times) raw[key] = [values[offset++], values[offset++]];
  return raw;
}
function getStatsFromBinding(values, offset = 0) {
  return statsFor(statRecord(values, offset));
}
function publicStats(...args) {
  if (!new.target) return;
  return Reflect.construct(Stats, args, new.target);
}
publicStats.prototype = Stats.prototype;
Object.defineProperty(publicStats, 'length', { value: 18 });
fs.Stats = R.builtins.util.deprecate(publicStats, 'fs.Stats constructor is deprecated.', 'DEP0180');
fs.Dirent = Dirent;
for (const op of ['stat', 'lstat', 'fstat', 'statfs']) {
  define(op, function* (input, value) {
    const opts = value && typeof value === 'object' ? value : {};
    const target = op === 'fstat' ? descriptor(input) : pathOf(input);
    if (value === null) throw new TypeError("Cannot read properties of null (reading 'bigint')");
    if (op === 'statfs') {
      return getStatFsFromBinding(yield ['fileStat', op, target, opts.bigint, undefined]);
    }
    const request = ['fileStat', op, target, opts.bigint, op === 'fstat' ? false : opts.throwIfNoEntry];
    request.abortable = opts;
    const result = yield request;
    if (result !== undefined) return getStatsFromBinding(result);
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
function pathComponent(input, name = 'path') {
  if (typeof input !== 'string') throw R.invalidArgType(name, 'string', input);
  return input;
}
function direntPath(parent, name) {
  if (typeof parent === 'string' || parent instanceof Uint8Array) {
    if (name === undefined) return parent;
    if (name instanceof Uint8Array) return join(parent, name);
    if (typeof parent === 'string' && typeof name === 'string') return posix.join(parent, name);
  }
  throw R.invalidArgType('path', 'string or an instance of Buffer', parent);
}
function getDirent(parent, name, type, callback) {
  const async = typeof callback === 'function';
  if (type !== constants.UV_DIRENT_UNKNOWN) {
    const entry = new Dirent(name, type, parent);
    if (!async) return entry;
    callback(null, entry);
    return;
  }
  let file;
  try { file = direntPath(parent, name); }
  catch (error) {
    if (!async) throw error;
    callback(error);
    return;
  }
  if (!async) return new DirentFromStats(name, fs.lstatSync(file), parent);
  fs.lstat(file, (error, stats) => {
    if (error) callback(error);
    else callback(null, new DirentFromStats(name, stats, parent));
  });
}
function getDirents(parent, entries, callback) {
  const names = entries[0], types = entries[1];
  if (typeof callback !== 'function') {
    for (let i = 0; i < names.length; i++) names[i] = getDirent(parent, names[i], types[i]);
    return names;
  }
  let remaining = names.length;
  if (!remaining) callback(null, names);
  for (let i = 0; i < names.length && remaining; i++) {
    getDirent(parent, names[i], types[i], (error, entry) => {
      if (!remaining) return;
      if (error) {
        remaining = 0;
        callback(error);
        return;
      }
      names[i] = entry;
      if (!--remaining) callback(null, names);
    });
  }
}
function nameOptions(value) {
  const opts = getOptions(value);
  const codec = opts.encoding || 'utf8';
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
// Only the native and promise APIs delegate the entire operation to libuv.
// The other two walk each component, reporting the actual failing syscall.
const realpathCacheKey = Symbol('realpathCacheKey');
function* walkPath(file, value, cache = undefined) {
  const opts = nameOptions(value);
  const input = pathOf(R.builtins.url?.URL && file instanceof R.builtins.url.URL ? file : file + '');
  const walk = R.fsRealpathCore;
  const original = input.startsWith('/') ? input : process.cwd() + '/' + input;
  const cached = cache?.get(original);
  if (cached) return cached;
  const cursor = walk.create(original);
  const links = new Map();
  for (;;) {
    const current = walk.next(cursor);
    if (!current) break;
    const hit = cache?.get(current);
    if (hit) {
      if (hit === current) walk.keep(cursor);
      else walk.follow(cursor, hit, false);
      continue;
    }
    const st = yield ['realpathLookup', 'lstat', current];
    if (F.fileType(Number(st.mode)) !== constants.UV_DIRENT_LINK) {
      walk.keep(cursor);
      cache?.set(current, current);
      continue;
    }
    const id = st.dev + ':' + st.ino;
    let link = links.get(id);
    if (!link) {
      // stat also checks for a dangling link or a loop before expansion.
      const target = yield ['realpathLookup', 'stat', current];
      const kind = F.fileType(Number(target.mode));
      const special = kind === constants.UV_DIRENT_FIFO || kind === constants.UV_DIRENT_SOCKET;
      const name = yield ['realpathLookup', 'readlink', current];
      link = { name, special };
      links.set(id, link);
    }
    // A target containing ".." must be walked before it may be normalized.
    if (cache && !link.name.includes('..')) {
      cache.set(current, posix.resolve(posix.dirname(current), link.name));
    }
    walk.follow(cursor, link.name, link.special);
  }
  const resolved = posix.resolve(walk.path(cursor));
  cache?.set(original, resolved);
  return opts.raw ? decode(Buffer.from(resolved), opts.codec) : resolved;
}
define('realpath', walkPath, false);
fs.realpathSync = function realpathSync(file, opts) {
  return sync(walkPath(file, opts, opts?.[realpathCacheKey]));
};
fs.realpathSync.native = function native(file, opts) {
  return sync(resolvePath('realpath', file, opts));
};
fs.realpath.native = function native(file, opts, cb) {
  if (typeof opts === 'function') { cb = opts; opts = undefined; }
  submit(resolvePath('realpath', file, opts), cb);
};
promises.realpath = async (file, opts) => startRequest(cb => submit(resolvePath('realpath', file, opts), cb));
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

function* makeDirectory(p, value, promised = false) {
  const bare = typeof value === 'number' || typeof value === 'string';
  const opts = bare ? { mode: value } : value || noOptions;
  const { recursive = false, mode: requested = 0o777 } = opts;
  if (promised) p = pathOf(p);
  if (typeof recursive !== 'boolean') {
    throw R.invalidArgType('options.recursive', 'boolean', recursive);
  }
  const permissions = bare || promised ? mode(requested, 0o777) :
    mode(requested ?? undefined, undefined, 'options.mode');
  const pending = [promised ? p : pathOf(p)];
  let first;
  while (pending.length) {
    const path = pending.pop();
    try {
      yield ['mkdir', path, permissions];
      first ??= path;
    } catch (err) {
      if (!recursive) throw err;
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
  if (recursive) return first;
}
define('mkdir', makeDirectory, false);
promises.mkdir = async (file, value) => startRequest(done => submit(makeDirectory(file, value, true), done));
// Keep the request and its mutable completion callback together until the
// host completes. The three forms share the same result conversion.
const usePromises = Symbol('fs.usePromises');
function bindingResult(name, args, request, convert, signal, missing) {
  if (request == null) {
    let value;
    try { value = syncHost(name, ...args); }
    catch (error) {
      if (missing?.(error)) return;
      throw error;
    }
    return convert(value);
  }
  if (request === usePromises) {
    const { promise, resolve, reject } = Promise.withResolvers();
    dispatchRequest(nativePromise, name, (error, value) => {
      if (error) return missing?.(error) ? resolve() : reject(error);
      try { resolve(convert(value)); } catch (err) { reject(err); }
    }, args, new FSReqPromise(promise), signal);
    return promise;
  }
  validateCallback(request.oncomplete, 'req.oncomplete');
  dispatchRequest(nativeAsync, name, (error, value) => {
    if (error) return missing?.(error) ? request.oncomplete(null, undefined) : request.oncomplete(error);
    let result;
    try { result = convert(value); } catch (err) { return request.oncomplete(err); }
    request.oncomplete(null, result);
  }, args, request, signal);
}
function bindingStat(op, input, bigint, request, throwIfNoEntry, signal) {
  const target = op === 'fstat' ? descriptor(input) : pathOf(input);
  // stat suppresses absent paths and non-directory ancestors. Only the
  // synchronous lstat variant supports suppressing its missing leaf.
  let missing;
  if (throwIfNoEntry === false) {
    if (op === 'stat') missing = error => error.code === 'ENOENT' || error.code === 'ENOTDIR';
    else if (op === 'lstat' && request == null) missing = error => error.code === 'ENOENT';
  }
  return bindingResult(op, [target, bigint === true], request, raw => {
    // Sync and callback requests reserve space for two stat records.
    // Promise results are independent single-record arrays.
    const length = request === usePromises ? 18 : 36;
    const result = bigint === true ? new BigInt64Array(length) : new Float64Array(length);
    let i = 0;
    for (const key of statFields) result[i++] = raw[key];
    for (const key of times) {
      for (const part of raw[key]) result[i++] = bigint === true ? BigInt(part) : part;
    }
    return result;
  }, signal, missing);
}
const fsBinding = {
  FSReqCallback, kUsePromises: usePromises,
  openFileHandle(input, flag, permissions, request, context) {
    const path = pathOf(input);
    const args = [path, flags(flag), mode(permissions, 0o666), true];
    const create = file => new BindingFileHandle(handleSecret, file, path);
    if (request === usePromises) return promiseHandleRequest('open', args, create);
    try {
      return bindingResult('open', args, request, create);
    } catch (error) {
      if (request != null || !context || error.syscall !== 'open') throw error;
      context.errno = error.errno;
      context.syscall = error.syscall;
    }
  },
  readFileUtf8(file, flag) {
    return sync(whole(true, file, null, { flag, encoding: 'utf8' }, 'binding', 0), 'read');
  },
  writeFileUtf8(file, data, flag, mode, flush = false) {
    return sync(whole(false, file, data, { flag, mode, flush }, 'binding'), 'write');
  },
  stat(...args) { return bindingStat('stat', ...args); },
  lstat(...args) { return bindingStat('lstat', ...args); },
  fstat(...args) { return bindingStat('fstat', ...args); },
  statfs(file, bigint, request) {
    return bindingResult('statfs', [pathOf(file), bigint === true], request, raw => {
      const fields = statFsFields.map(name => raw[name]);
      return bigint === true ? new BigInt64Array(fields) : new Float64Array(fields);
    });
  },
  readdir(file, codec, withTypes, request) {
    const path = pathOf(file);
    const opts = nameOptions(codec || 'utf8');
    const unpack = entries => {
      const names = [], types = [];
      for (let i = 0; i < entries.length; i += 2) {
        names.push(outputName(entries[i], opts));
        if (withTypes) types.push(entries[i + 1]);
      }
      return withTypes ? [names, types] : names;
    };
    return bindingResult('scandir', [path, opts.raw], request, unpack);
  },
  readdirRecursive(file, codec, withTypes, request) {
    const path = pathOf(file);
    return bindingResult('readdirRecursive', [path], request,
      bytes => unpackDirectoryTree(bytes, codec || 'utf8', withTypes === true));
  }
};
function unpackDirectoryTree(bytes, codec, withTypes) {
  // Each native record starts with a directory marker or a UV_DIRENT_*
  // value, then a zero-terminated byte name. Keep the prefix undecoded
  // until joining it to a leaf (notably for hex and base64 output).
  const names = [], types = [], counts = [], dirs = [];
  const convert = raw => codec === 'buffer' ? Buffer.from(raw) : decode(raw, codec);
  let prefix;
  for (let pos = 0; pos < bytes.length;) {
    const type = bytes[pos++];
    const end = bytes.indexOf(0, pos);
    if (end < 0) throw new Error('Invalid directory record');
    const raw = bytes.subarray(pos, end);
    pos = end + 1;
    if (type === 0xff) {
      prefix = raw;
      if (withTypes) {
        dirs.push(convert(prefix));
        counts.push(0);
      }
    } else if (withTypes) {
      names.push(convert(raw));
      types.push(type);
      counts[counts.length - 1]++;
    } else {
      names.push(convert(prefix.length ? join(prefix, raw) : raw));
    }
  }
  if (!withTypes) return names;
  const offset = Math.ceil(types.length / 4) * 4;
  const storage = new ArrayBuffer(offset + 4 * counts.length);
  const tags = new Uint8Array(storage, 0, types.length);
  const sizes = new Uint32Array(storage, offset, counts.length);
  tags.set(types);
  sizes.set(counts);
  return [names, tags, sizes, dirs];
}
function getRecursiveDirents(root, { 0: names, 1: types, 2: counts, 3: dirs }) {
  let index = 0;
  for (let i = 0; i < dirs.length; ++i) {
    const parent = !i ? root : typeof root === 'string' && typeof dirs[i] === 'string' ?
      posix.join(root, dirs[i]) : join(root, dirs[i]);
    const end = index + counts[i];
    for (; index < end; ++index) names[index] = new Dirent(names[index], types[index], parent);
  }
  return names;
}
function* readDirectoryEntries(p, value, api) {
  const source = getOptions(value);
  let opts = source;
  if (api === 'promise') {
    opts = Object.create(null);
    for (const key in source) opts[key] = source[key];
  }
  const root = pathOf(p);
  if (api !== 'promise' && opts.recursive != null) {
    const recursive = opts.recursive;
    if (typeof recursive !== 'boolean') throw R.invalidArgType('options.recursive', 'boolean', recursive);
  }
  if (opts.recursive) {
    const types = !!opts.withFileTypes;
    const entries = yield ['readdirRecursive', root, opts.encoding, types];
    return types ? getRecursiveDirents(root, entries) : entries;
  }
  const callbackTypes = api === 'callback' && !!opts.withFileTypes;
  const entries = yield ['readDirectory', root, opts.encoding, !!opts.withFileTypes];
  if (!(api === 'callback' ? callbackTypes : opts.withFileTypes)) return entries;
  return yield ['dirents', root, entries];
}
fs.readdirSync = function readdirSync(path, opts) {
  return sync(readDirectoryEntries(path, opts, 'sync'));
};
fs.readdir = function readdir(path, opts, callback) {
  if (typeof opts === 'function') { callback = opts; opts = undefined; }
  validateCallback(callback);
  submit(readDirectoryEntries(path, opts, 'callback'), callback);
};
promises.readdir = async function readdir(path, opts) {
  return startRequest(done => submit(readDirectoryEntries(path, opts, 'promise'), done));
};

H.fsSync = (op, ...args) => op === 'readFile' ? fs.readFileSync(...args) : nativeSync(op, ...args);
H.fsAsync = (op, cb, ...args) => op === 'readFile' ? fs.readFile(...args, cb) : nativeAsync(op, cb, ...args);
R.builtins.fs = fs;
R.builtins['fs/promises'] = promises;
// Virtual files share the public filesystem's flags, metadata and validators.
R.virtualFsUtils = {
  flags, mode, timestamp, getStatsFromBinding, getOptions, integer, outOfRange, abortError,
  pathOf, validateCallback, validateSignal, assertEncoding, textEncoding, dataBytes,
  options, objectOptions, owner,
  fileHandle(vfd) { return new FileHandle(virtualHandleSecret, vfd); },
};
R.exposeFs = () => {
  // Raw binding handles can claim only a descriptor opened in this realm.
  // Track each open in advance so a stale wrapper cannot close a reused fd.
  if (!H.threadId) H.fsTrackDescriptors(true);
  fsBinding.FileHandle = BindingFileHandle;
  R.fsBinding = fsBinding;
  R.builtins['internal/fs/promises'] ??= { exports: promises, FileHandle };
  R.builtins['internal/fs/sync_write_stream'] ??= SyncWriteStream;
  R.builtins['internal/fs/watchers'] ??= {
    FSWatcher, StatWatcher, kFSWatchStart, kFSStatWatcherStart, kFSStatWatcherAddOrCleanRef,
    createIgnoreMatcher: watchIgnore, watch: watchEvents,
  };
  R.builtins['internal/fs/recursive_watch'] ??= { FSWatcher: RecursiveWatcher, kFSWatchStart };
  R.builtins['internal/fs/glob'] ??= { Glob };
  R.builtins['internal/fs/utils'] ??= {
    constants, Dirent, DirentFromStats, Stats: fs.Stats, BigIntStats,
    vfsState: { get handlers() { return R.vfsHandlers ?? null; } },
    assertEncoding, getOptions, preprocessSymlinkDestination,
    getDirent, getDirents, getRecursiveDirents, getStatsFromBinding, getStatFsFromBinding, realpathCacheKey,
    stringToFlags: flags, getValidatedPath: pathOf, getValidatedFd,
    toUnixTimestamp: timestamp, validateOffsetLengthRead, validateOffsetLengthWrite,
    validateCpOptions, validateRmOptions, validateRmOptionsSync, validateRmdirOptions
  };
};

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
function readBuffer(buffer) {
  if (!ArrayBuffer.isView(buffer)) {
    throw invalid('buffer', 'an instance of Buffer, TypedArray, or DataView. Received ' + R.received(buffer));
  }
}
function validateOffsetLengthRead(offset, length, byteLength) {
  if (offset < 0) throw outOfRange('offset', '>= 0', offset);
  if (length < 0) throw outOfRange('length', '>= 0', length);
  if (length > byteLength - offset) throw outOfRange('length', '<= ' + (byteLength - offset), length);
}
function validateOffsetLengthWrite(offset, length, byteLength) {
  if (offset > byteLength) throw outOfRange('offset', '<= ' + byteLength, offset);
  if (length > byteLength - offset) throw outOfRange('length', '<= ' + (byteLength - offset), length);
  if (length < 0) throw outOfRange('length', '>= 0', length);
  integer(length, 'length');
}
function readView(style, args) {
  let [fd, buffer, offset, length, pos, cb] = args;
  const callback = style === 'callback';
  const handle = style === 'handle';
  if (callback) getValidatedFd(fd);
  else if (!handle) readBuffer(buffer);
  // The callback forms with two, three and four arguments are distinct
  // overloads. In the full positional form a missing length converts to 0.
  if (callback && args.length <= 4) {
    cb = args[Math.max(1, args.length - 1)];
    if (args.length < 3) buffer = undefined;
    if (args.length < 4) offset = undefined;
  }
  let opts;
  if (!ArrayBuffer.isView(buffer) && (handle || (callback && args.length < 4))) {
    opts = objectOptions(buffer ?? undefined);
    ({ buffer = Buffer.alloc(16384) } = opts);
  } else if (handle) {
    if (offset !== null && typeof offset === 'object') opts = offset;
  } else if (callback ? args.length <= 4 : args.length <= 3 || typeof offset === 'object') {
    opts = objectOptions(offset ?? undefined);
  }
  if (opts) {
    ({ offset = 0, length = (handle ? buffer.byteLength : buffer?.byteLength) - offset,
      position: pos = null } = opts);
  }
  if (callback || handle) readBuffer(buffer);
  if (callback) validateCallback(cb);
  if (offset === undefined || (style !== 'sync' && offset === null)) offset = 0;
  integer(offset, 'offset', 0, Number.MAX_SAFE_INTEGER);
  if (handle && length == null) length = buffer.byteLength - offset;
  length |= 0;
  const at = position(pos, length);
  if (length && buffer.byteLength === 0) {
    throw coded(new TypeError("The argument 'buffer' is empty and cannot be written. Received " +
      R.builtins.util.inspect(buffer)), 'ERR_INVALID_ARG_VALUE');
  }
  if (length) validateOffsetLengthRead(offset, length, buffer.byteLength);
  const virtual = R.isVirtualFd?.(fd);
  const target = virtual ? undefined : bytes(buffer);
  function* read() {
    if (length === 0) return 0;
    if (virtual) return yield ['read', fd, length, at, undefined, [buffer, offset, length, at]];
    const data = yield ['read', descriptor(fd), length, at];
    target.set(data, offset);
    return data.byteLength;
  }
  return [read(), buffer, cb];
}
// Writes and vector operations use the descriptor cursor for a non-integer
// position. Only scalar reads accept a bigint position and validate its span.
const fileOffset = value => Number.isSafeInteger(value) && value >= 0 ? value : -1;
function writeView(style, args) {
  let [fd, buffer, offset, length, pos, cb] = args;
  const callback = style === 'callback';
  if (callback) getValidatedFd(fd);
  let data, span;
  const virtual = R.isVirtualFd?.(fd);
  const empty = style === 'handle' && buffer?.byteLength === 0;
  if (typeof buffer === 'string') {
    if (callback) {
      if (typeof pos === 'function') cb = pos;
      else {
        cb = typeof offset === 'function' ? offset : length;
        length = undefined;
      }
    }
    // A string in the position slot is not an encoding. Unrecognized
    // encodings in the fourth slot use the binding's UTF-8 default.
    const codec = Buffer.isEncoding(length) ? length : 'utf8';
    if (codec.toLowerCase() === 'hex' && buffer.length % 2) {
      throw coded(new TypeError("The argument 'encoding' is invalid for data of length " +
        buffer.length + ". Received " + R.builtins.util.inspect(codec)), 'ERR_INVALID_ARG_VALUE');
    }
    if (callback) validateCallback(cb);
    data = Buffer.from(buffer, virtual ? length : codec);
    pos = offset;
    if (virtual) span = [data, 0, data.length, typeof pos === 'function' || pos === undefined ? null : pos];
  } else if (!empty) {
    if (!ArrayBuffer.isView(buffer)) {
      throw invalid('buffer', 'of type string or an instance of Buffer, TypedArray, or DataView. Received ' +
        R.received(buffer));
    }
    if (callback) cb = validateCallback(cb || pos || length || offset);
    if (typeof offset === 'object') {
      ({ offset = 0, length = buffer.byteLength - offset, position: pos = null } = offset ?? {});
    }
    if (offset == null || (callback && typeof offset === 'function')) offset = 0;
    integer(offset, 'offset', 0, Number.MAX_SAFE_INTEGER);
    if (typeof length !== 'number') length = buffer.byteLength - offset;
    validateOffsetLengthWrite(offset, length, buffer.byteLength);
    if (virtual) {
      if (pos === undefined || (callback && typeof pos !== 'number')) pos = null;
      span = [buffer, offset, length, pos];
    } else {
      data = length ? bytes(buffer).subarray(offset, offset + length) : new Uint8Array(0);
    }
  }
  function* write() {
    if (empty) return 0;
    if (span) return yield ['write', fd, data, fileOffset(pos), undefined, span];
    return yield ['write', descriptor(fd), data, fileOffset(pos)];
  }
  return [write(), buffer, cb];
}
function vector(read, style, args) {
  let [fd, buffers, pos, cb] = args;
  if (style === 'callback') getValidatedFd(fd);
  else descriptor(fd);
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
  if (style === 'callback') cb = validateCallback(cb || pos);
  const h = R.vfsHandlers;
  const virtual = h && R.isVirtualFd(fd);
  const operation = read ? 'readv' : 'writev';
  // v26.15.0 exposes synchronous vector handlers only. A callback call
  // fails at method lookup before transferring bytes. Empty writes return
  // early, as they do on native descriptors.
  if (virtual && style === 'callback' && (read || views.length) &&
      typeof h[operation] !== 'function') {
    throw new TypeError('h.' + operation + ' is not a function');
  }
  const at = fileOffset(pos);
  function* transfer() {
    if (!read && !views.length) return 0;
    if (virtual && style === 'sync') return h[operation + 'Sync'](fd, buffers, pos);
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
  return [transfer(), buffers, cb];
}
const custom = Symbol.for('nodejs.util.promisify.custom');
const handleViews = {};
function viewMethod(name, operation, count, sizeKey, viewKey) {
  fs[name + 'Sync'] = function(...args) { return sync(operation('sync', args)[0]); };
  Object.defineProperty(fs[name + 'Sync'], 'name', { value: name + 'Sync', configurable: true });
  fs[name] = function(...args) {
    const [task, original, cb] = operation('callback', args);
    const virtual = R.isVirtualFd?.(args[0]);
    submit(task, (err, size) => err && virtual ? cb(err) : cb(err, size ?? 0, original));
  };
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
viewMethod('read', readView, 5, 'bytesRead', 'buffer');
viewMethod('write', writeView, 5, 'bytesWritten', 'buffer');
const { readSync: defaultReadSync, writeSync: defaultWriteSync } = fs;
viewMethod('readv', vector.bind(null, true), 3, 'bytesRead', 'buffers');
viewMethod('writev', vector.bind(null, false), 3, 'bytesWritten', 'buffers');

const L = R.fsHandleCore;
const handleSecret = Symbol('file handle');
const virtualHandleSecret = Symbol('virtual file handle');
let pinFileStream;
let useWholeHandle;
const fileCleanup = new FinalizationRegistry(({ fd, lease, name }) => {
  // The lease prevents stale cleanup from closing a reused descriptor.
  // Report the failure outside the collector, after the close attempt.
  let failure;
  try { nativeSync('close', fd, lease); }
  catch (error) { failure = error; }
  // Finalization callbacks run as jobs. Report on the following tick so
  // pending promise reactions finish before user immediates run.
  process.nextTick(() => {
    if (failure) {
      failure.message = failure.code + ': Closing file descriptor ' + fd +
        ' on garbage collection failed (' + name + '), close';
      throw failure;
    }
    throw coded(new Error('A FileHandle object was closed during garbage collection. ' +
      'This used to be allowed with a deprecation warning but is now considered an error. ' +
      'Please close FileHandle objects explicitly. File descriptor: ' + fd + ' (' + name + ')'),
      'ERR_INVALID_STATE');
  });
});
const fileRecords = new WeakMap();
const BindingFileHandle = class FileHandle {
  constructor(key, file, name) {
    if (R.fsBinding === fsBinding && key !== handleSecret) {
      const fd = descriptor(key);
      file = { fd, lease: H.fsClaimDescriptor(fd) };
      key = handleSecret;
    }
    if (key !== handleSecret) throw invalid('handle', 'an open file');
    name ??= file.path;
    const { fd, lease } = file;
    const resource = file.resource ?? new AsyncResource('FILEHANDLE');
    fileRecords.set(this, { fd, lease, resource, state: L.create(fd) });
    if (name instanceof Uint8Array) name = Buffer.from(name).toString();
    fileCleanup.register(this, { fd, lease, name: name || '<unknown path>' }, this);
  }
  get fd() {
    const fd = fileRecords.get(this).fd;
    return fd < 0 ? -R.builtins.os.constants.errno.EINVAL : fd;
  }
  getAsyncId() { return fileRecords.get(this).resource.asyncId(); }
  close() { return closeHandle(this); }
  closeSync() {
    const file = fileRecords.get(this);
    if (file.closing || L.transferStatus(file.state) !== 'ready') return;
    fileCleanup.unregister(this);
    file.closing = Promise.resolve();
    L.close(file.state);
    const fd = L.release(file.state);
    try {
      if (file.virtual) file.virtual.closeSync();
      else nativeSync('close', fd, file.lease);
    } finally {
      L.closed(file.state);
      file.fd = -1;
    }
  }
};
async function releaseHandle(handle, file) {
  fileCleanup.unregister(handle);
  // Invalidate the public descriptor synchronously on the final unref,
  // including an unref triggered by a stream's close listener.
  const fd = L.close(file.state) ? await new Promise(resolve => {
    file.drained = () => resolve(L.release(file.state));
  }) : L.release(file.state);
  file.drained = undefined;
  try {
    if (file.virtual) await file.virtual.close();
    else await handleRequest('close', fd, file.lease);
  } finally {
    L.closed(file.state);
    file.fd = -1;
  }
}
function closeHandle(handle, owner) {
  const file = fileRecords.get(handle);
  if (owner && L.number(file.state) < 0) return Promise.resolve();
  if (L.transferStatus(file.state) === 'transferred') return Promise.resolve();
  if (!file.closing) {
    file.closing = releaseHandle(handle, file);
    // Notify streams before another read starts while pending I/O drains.
    owner?.emit('close');
  }
  return file.closing;
}
function boundHandleClose(handle, owner) {
  // Retaining a detached close function keeps the descriptor alive. Avoid
  // a cycle back to its wrapper so one GC can release an abandoned handle.
  const reference = new WeakRef(owner);
  return function close() { return closeHandle(handle, reference.deref()); };
}
function handleRequest(name, ...args) {
  return promiseHandleRequest(name, args);
}
function promiseHandleRequest(name, args, create) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const opening = name !== 'close';
  const settle = R.captureAsync((err, result) => err ? reject(err) : resolve(result),
    opening ? 'FSREQPROMISE' : 'FILEHANDLECLOSEREQ');
  try {
    dispatchRequest(R.fsDispatch, name, (err, result) => {
      if (!err && opening) {
        // The native handle exists before the promise callback begins.
        result.resource = new AsyncResource('FILEHANDLE');
        if (create) {
          try { result = create(result); } catch (error) { return settle(error); }
        }
      }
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
  async openFile(path, mask) { return new FileHandle(handleSecret, await this.open(path, mask), path); },
  close: file => handleRequest('close', file.fd, file.lease),
  closeSync: file => nativeSync('close', file.fd, file.lease),
};
// --experimental-stream-iter uses the same reference and exclusive lock as a
// web reader. The MoonBit cursor owns the offset, byte reservation and phase.
const iterState = R.fsIterCore;
function iterOptions(opts = {}, withSignal) {
  if (opts === null) throw new TypeError("Cannot read properties of null (reading 'autoClose')");
  const { autoClose = false, chunkSize = 131072 } = opts;
  const signal = withSignal ? opts.signal : undefined;
  const { start = -1, limit = -1 } = opts;
  if (typeof autoClose !== 'boolean') throw R.invalidArgType('options.autoClose', 'boolean', autoClose);
  if (start !== -1) integer(start, 'options.start', 0, Number.MAX_SAFE_INTEGER);
  if (limit !== -1) integer(limit, 'options.limit', 1, Number.MAX_SAFE_INTEGER);
  integer(chunkSize, 'options.chunkSize', 1, Number.MAX_SAFE_INTEGER);
  validateSignal(signal);
  // A single native request uses a signed 32-bit length. The configured
  // threshold itself can be a larger safe integer.
  const block = Math.min(chunkSize, 0x7fffffff);
  return { cursor: iterState.create(start, limit, block), autoClose, signal };
}
function iterIO(...request) {
  return new Promise((resolve, reject) => {
    asyncRequest(request, (err, result) => err ? reject(err) : resolve(result), true);
  });
}
// Both stream adapters retry the exact unwritten suffix of a short write.
function writeTail(task, chunks) {
  const remaining = chunks.slice(S.index(task));
  const skip = S.offset(task);
  if (skip) remaining[0] = remaining[0].subarray(skip);
  return remaining;
}
function fileWriter(lease, cursor, { toChunk, vectorOf, writeSignal }) {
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
    if (state.idle(cursor)) release(true);
  }
  function finish() {
    if (state.status(cursor) === 'failed') return release(true);
    Promise.resolve(release(false)).then(() => end.resolve(state.written(cursor)), end.reject);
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
      const before = state.written(cursor);
      try {
        await writeAll(chunks, size, signal);
        request.resolve();
      } catch (error) {
        // A rejected write owns its reserved range but does not fail the
        // writer. Only fail() rejects other pending writes and releases it.
        state.reject(cursor, size, before);
        request.reject(error);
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
    write(chunk, options = {}) { return queue([toChunk(chunk)], options, 'write'); },
    writev(chunks, options = {}) { return queue(vectorOf(chunks), options, 'writev'); },
    writeSync(chunk) { return writeSync([toChunk(chunk)]); },
    writevSync(chunks) { return writeSync(vectorOf(chunks)); },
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

// Like the vector methods, descriptor methods use the captured operations.
// Replacing a public callback export must not change existing handles.
const handleOperations = { ...handleViews };
for (const name of ['fstat', 'ftruncate', 'fsync', 'fdatasync', 'fchmod', 'fchown', 'futimes']) {
  handleOperations[name] = asPromise.bind(null, fs[name]);
}
class FileHandle extends R.builtins.events {
  static {
    R.enableFsIter = (api, conversions) => {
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
          // Stream iterators operate on the underlying OS descriptor.
          // A virtual handle has none. Use the invalid descriptor sentinel
          // so libuv reports EBADF at I/O time, with the usual async order.
          // Never pass a provider's descriptor number to host I/O.
          fd: handle.#file.virtual ? -1 : fd,
          release(sync) {
            if (iterState.unlock(handle.#state)) handle.#file.drained?.();
            if (!autoClose) return;
            if (!sync || handle.#file.closing || L.transferStatus(handle.#state) !== 'ready') {
              return handle.close();
            }
            try { handle.#binding.closeSync(); }
            finally { handle.emit('close'); }
          },
        };
      }
      function pullFile(handle, sync, args) {
        const expected = check(handle);
        const { transforms, options } = conversions.parseSteps(args);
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
          return transforms.length ? api.pullSync(source, ...transforms) : source;
        }
        source[Symbol.asyncIterator] = async function* () {
          const lease = acquireOnce();
          try {
            for (let count; (count = iterState.amount(cursor)) > 0;) {
              if (signal?.aborted) throw signal.reason;
              const data = await iterIO('read', lease.fd, count, iterState.position(cursor));
              if (!data.length) break;
              iterState.advance(cursor, data.length, true);
              yield [Buffer.from(data.buffer, data.byteOffset, data.byteLength)];
            }
          } finally { await lease.release(false); }
        };
        if (!transforms.length) return source;
        if (options) transforms.push(options);
        return api.pull(source, ...transforms);
      }
      Object.assign(FileHandle.prototype, {
        pull(...args) { return pullFile(this, false, args); },
        pullSync(...args) { return pullFile(this, true, args); },
        writer(options = {}) {
          const expected = check(this);
          const { cursor, autoClose } = iterOptions(objectOptions(options), false);
          return fileWriter(acquire(this, expected, autoClose), cursor, conversions);
        },
      });
    };
  }
  #state;
  #file;
  #binding;
  static isFileHandle(value) {
    return value !== null && typeof value === 'object' && #state in value;
  }
  static {
    R.isFileHandle = FileHandle.isFileHandle;
    R.fileHandlePrepare = handle => {
      if (handle.#file?.virtual)
        throw new DOMException('Cannot transfer a virtual FileHandle', 'DataCloneError');
      const status = L.transferStatus(handle.#state);
      if (status === 'ready') return [L.number(handle.#state), handle.#file.lease];
      if (status === 'transferred') throw new TypeError('The FileHandle has been transferred');
      throw new DOMException(status === 'closed' ? 'Cannot clone object of unsupported type.' :
        'Cannot transfer FileHandle while in use', 'DataCloneError');
    };
    R.fileHandleDetach = handle => {
      fileCleanup.unregister(handle.#binding);
      L.detach(handle.#state);
      handle.#file.lease = 0;
      handle.#file.fd = -1;
    };
    R.fileHandleAdopt = (fd, lease) => new FileHandle(handleSecret, { fd, lease });
    pinFileStream = (handle, attach) => {
      if (L.stream(handle.#state, attach)) handle.#file.drained();
    };
    useWholeHandle = (handle, name, args) => FileHandle.#use(handle, name, args, false);
  }
  constructor(key, file = undefined, path = undefined) {
    super();
    if (key == null) {
      // The public constructor can produce a closed, unbacked handle.
      // It neither owns a descriptor nor needs a finalizer.
      this.#state = L.create(-1);
      L.closed(this.#state);
      this.close = () => Promise.resolve();
      return;
    }
    if (key === virtualHandleSecret) {
      // Share pending I/O, stream references and close notifications with
      // native handles. Only the provider owns this descriptor, so it must
      // never acquire a host lease or a native finalizer.
      const fd = file.fd;
      this.#state = L.create(fd);
      this.#binding = Object.create(null);
      this.#binding.closeSync = BindingFileHandle.prototype.closeSync;
      this.#file = { fd, state: this.#state, virtual: file, resource: { asyncId: () => fd } };
      fileRecords.set(this.#binding, this.#file);
      this.close = boundHandleClose(this.#binding, this);
      return;
    }
    if (fileRecords.has(key)) {
      file = key;
      key = handleSecret;
    }
    if (key !== handleSecret) throw invalid('handle', 'an open file');
    this.#binding = fileRecords.has(file) ? file : new BindingFileHandle(key, file, path);
    this.#file = fileRecords.get(this.#binding);
    this.#state = this.#file.state;
    this.close = boundHandleClose(this.#binding, this);
  }
  getAsyncId() { return this.#file.resource.asyncId(); }
  get fd() { return L.number(this.#state); }
  static async #use(handle, name, args, method = true) {
    // Check the receiver inside the async operation. A borrowed method
    // must reject its Promise before an unbranded object's fd is accessed.
    if (handle != null && !R.isFileHandle(handle)) {
      throw R.codedError(new Error('handle must be an instance of FileHandle\n' +
        'This is caused by either a bug in Node.js or incorrect usage of Node.js internals.\n' +
        'Please open an issue with this stack trace at https://github.com/nodejs/node/issues\n'),
        'ERR_INTERNAL_ASSERTION');
    }
    const state = handle.#state;
    if (handle.#file?.virtual) {
      // Direct methods are bound to the entry. The fs/promises overloads
      // take a native file descriptor, which a virtual handle cannot supply.
      if (!method) {
        getValidatedFd(handle.fd);
        if (name === 'writeFile') return writeContents(handle, args[0].payload, args[0].opts);
        throw R.virtualFdError('fstat');
      }
      if (handle.fd >= 0) {
        const entry = handle.#file.virtual.entry;
        return entry[name.startsWith('f') ? name.slice(1) : name](...args);
      }
    }
    if ((method && handle.fd < 0) || L.retain(state) < 0) {
      const message = L.transferStatus(state) === 'transferred'
        ? 'The FileHandle has been transferred' : 'file closed';
      throw Object.assign(coded(new Error(message), 'EBADF'), { syscall: name });
    }
    try {
      // Keep the handle alive across chunks and read its public fd only
      // when issuing each operation, just as a user-visible method does.
      if (name === 'readFile') {
        const opts = method ? promiseReadOptions(args[0]).opts : args[0];
        return await readFromHandle(handle, opts);
      }
      if (name === 'writeFile') {
        const { payload, opts } = method ? prepareWrite(...args) : args[0];
        return await writeContents(handle, payload, opts);
      }
      return await handleOperations[name](handle.fd, ...args);
    } finally {
      if (L.finish(state)) handle.#file.drained();
    }
  }
  async [Symbol.asyncDispose]() { await this.close(); }
  appendFile(data, opts) { return FileHandle.#use(this, 'writeFile', [data, opts]); }
  chmod(mode) { return FileHandle.#use(this, 'fchmod', [mode]); }
  chown(uid, gid) { return FileHandle.#use(this, 'fchown', [uid, gid]); }
  datasync() { return FileHandle.#use(this, 'fdatasync', []); }
  sync() { return FileHandle.#use(this, 'fsync', []); }
  read(buffer, offset, length, position) {
    return FileHandle.#use(this, 'read', [buffer, offset, length, position]);
  }
  readv(buffers, position) { return FileHandle.#use(this, 'readv', [buffers, position]); }
  readFile(opts) { return FileHandle.#use(this, 'readFile', [opts]); }
  readLines(opts = undefined) {
    return new R.ReadlineInterface({
      input: this.createReadStream(opts), crlfDelay: Infinity,
    });
  }
  stat(opts) { return FileHandle.#use(this, 'fstat', [opts]); }
  truncate(len = 0) { return FileHandle.#use(this, 'ftruncate', [len]); }
  utimes(atime, mtime) { return FileHandle.#use(this, 'futimes', [atime, mtime]); }
  write(buffer, offset, length, position) {
    return FileHandle.#use(this, 'write', [buffer, offset, length, position]);
  }
  writev(buffers, position) { return FileHandle.#use(this, 'writev', [buffers, position]); }
  writeFile(data, opts) { return FileHandle.#use(this, 'writeFile', [data, opts]); }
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
    const read = Function.prototype.bind.call(this.read, this);
    let closed = false;
    let source;
    const stop = async () => {
      if (closed) return;
      closed = true;
      pinFileStream(handle, false);
      source = undefined;
      if (auto) await handle.close();
    };
    const stream = new FileReadableStream({
      type: 'bytes',
      autoAllocateChunkSize: 16384,
      start(controller) { source = controller; },
      async pull(controller) {
        const request = controller.byobRequest;
        const view = request.view;
        try {
          const { bytesRead } = await read(view, 0, view.byteLength);
          if (closed) return;
          if (bytesRead === 0) {
            controller.close();
            await stop();
          }
          request.respond(bytesRead);
        } catch (err) {
          await stop();
          throw err;
        }
      },
      cancel: stop,
    });
    pinFileStream(this, true);
    // The close listener belongs to the handle. Release the controller on
    // cancel or EOF so a still-open file need not retain the finished stream.
    handle.once('close', () => {
      if (closed) return;
      closed = true;
      pinFileStream(handle, false);
      source.close();
      source.byobRequest?.respond(0);
      source = undefined;
    });
    return stream;
  }
  createReadStream(opts = undefined) { return new ReadStream(undefined, { ...opts, fd: this }); }
  createWriteStream(opts = undefined) { return new WriteStream(undefined, { ...opts, fd: this }); }
}
promises.open = async (path, flag, permissions) => {
  const file = await fsBinding.openFileHandle(pathOf(path), flags(flag), mode(permissions, 0o666), usePromises);
  if (!fileRecords.has(file)) throw invalid('handle', 'an open file');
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
  return data != null &&
    (typeof data[Symbol.asyncIterator] === 'function' || typeof data[Symbol.iterator] === 'function') &&
    !ArrayBuffer.isView(data) && typeof data !== 'string';
}
function closingError(error, closing) {
  if (!error || !closing || error === closing) return closing || error;
  if (Array.isArray(error.errors)) {
    error.errors.push(closing);
    return error;
  }
  return coded(new AggregateError([error, closing], error.message), error.code);
}
// Capture the close function after starting the operation. Both promises
// belong to a single path-based call, and neither failure may be lost.
async function closeAfter(operation, close) {
  let result;
  try { result = await operation; }
  catch (error) {
    try { await close(); }
    catch (closing) { throw closingError(error, closing); }
    throw error;
  }
  await close();
  return result;
}
async function truncateHandle(handle, length) {
  integer(length, 'len', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  await handleOperations.ftruncate(handle.fd, length);
}
promises.truncate = async (file, length = 0) => {
  const handle = await promises.open(file, 'r+');
  return closeAfter(truncateHandle(handle, length), handle.close);
};
async function writeContents(handle, data, opts) {
  // Once a handle starts consuming the iterator, changes to the caller's
  // options cannot change the encoding or substitute another AbortSignal.
  const { signal, encoding: codec } = opts;
  const config = { signal };
  const write = chunk => {
    if (R.isVirtualFd?.(handle.fd)) throw R.virtualFdError('write');
    return asPromise(cb => submit(whole(false, handle, chunk, config, 'handle'), cb));
  };
  if (signal?.aborted) throw abortError(signal);
  if (!iterableData(data)) {
    const view = bytes(data);
    if (view.byteLength) return write(view);
    return;
  }
  for await (const chunk of data) {
    if (signal?.aborted) throw abortError(signal);
    let bytes;
    try { bytes = ArrayBuffer.isView(chunk) ? chunk : Buffer.from(chunk, codec || 'utf8'); }
    catch (error) {
      // A conversion hook on an object can throw its own error. Preserve
      // it verbatim. Only decorate invalid primitive Buffer arguments.
      if ((chunk === null || !['object', 'function'].includes(typeof chunk)) &&
          (error.code === 'ERR_INVALID_ARG_TYPE' || error.code === 'ERR_UNKNOWN_ENCODING')) {
        R.codedError(error, error.code);
      }
      throw error;
    }
    if (!bytes.byteLength) continue;
    await write(bytes);
    if (signal?.aborted) throw abortError(signal);
  }
}
promises.readFile = async (file, value) => {
  const { opts, flag } = promiseReadOptions(value);
  if (file instanceof FileHandle) return useWholeHandle(file, 'readFile', [opts]);
  const signal = opts.signal;
  if (signal?.aborted) throw abortError(signal);
  if (opts.buffer === undefined) {
    return startRequest(cb => submit(readPromiseJob(pathOf(file), flag, opts), cb));
  }
  const handle = await promises.open(file, flag);
  return closeAfter(readFromHandle(handle, opts), handle.close);
};
const writeFilePromise = async function writeFile(file, data, value) {
  const prepared = prepareWrite(data, value);
  if (file instanceof FileHandle) return useWholeHandle(file, 'writeFile', [prepared]);
  const { payload, opts, flag, flush } = prepared;
  const signal = opts.signal;
  if (signal?.aborted) throw abortError(signal);
  if (!flush && !iterableData(payload) && payload.byteLength <= F.chunkSize) {
    const path = pathOf(file);
    const task = writeFileJob(path, flags(flag, 'options.flag'), mode(opts.mode, 0o666),
      bytes(payload), opts);
    return startRequest(done => submit(task, done));
  }
  const handle = await promises.open(file, flag, opts.mode);
  let work = writeContents(handle, payload, opts);
  if (flush) work = work.then(() => handle.sync());
  return closeAfter(work, handle.close);
};
promises.writeFile = writeFilePromise;
promises.appendFile = async (file, data, value) => writeFilePromise(file, data, appendOptions(file, value));

function validateRmdirOptions(value, defaults = Object.create(null)) {
  // Take a snapshot before any async lookup. Only own enumerable options
  // override the defaults, and an explicit undefined still gets validated.
  return value === undefined ? defaults : { ...defaults, ...objectOptions(value) };
}
function removeOptions(value) {
  const opts = validateRmdirOptions(value, {
    recursive: false, force: false, retryDelay: 100, maxRetries: 0
  });
  for (const prop of ['force', 'recursive']) {
    if (typeof opts[prop] !== 'boolean') {
      throw R.invalidArgType('options.' + prop, 'boolean', opts[prop]);
    }
  }
  integer(opts.retryDelay, 'options.retryDelay', 0, 0x7fffffff, R.codedError);
  integer(opts.maxRetries, 'options.maxRetries', 0, 0xffffffff, R.codedError);
  return opts;
}
function removeDirectoryError(path) {
  return fileSystemError('ERR_FS_EISDIR', 'Path is a directory', {
    code: 'EISDIR', message: 'is a directory', path, syscall: 'rm', errno: 21
  });
}
function validateRmOptionsSync(path, value, expectDir) {
  const opts = removeOptions(value);
  if (opts.force && opts.recursive && !expectDir) return opts;
  let directory;
  try {
    directory = fs.lstatSync(path, { throwIfNoEntry: !opts.force })?.isDirectory();
  } catch (error) {
    if (hostErrors.has(error)) captureFsStack?.(error, validateRmOptionsSync);
    throw error;
  }
  if (expectDir && !directory) return false;
  if (directory && !opts.recursive) {
    const error = removeDirectoryError(path);
    captureFsStack?.(error, validateRmOptionsSync);
    throw error;
  }
  return opts;
}
function validateRmOptions(path, value, expectDir, callback) {
  const opts = removeOptions(value);
  fs.lstat(path, (error, stat) => {
    if (error) return callback(opts.force && error.code === 'ENOENT' ? null : error, opts);
    if (expectDir && !stat.isDirectory()) return callback(false);
    if (stat.isDirectory() && !opts.recursive) return callback(removeDirectoryError(path));
    callback(null, opts);
  });
}
function* removeTree(root, opts, asynchronous) {
  const stack = [[root, false]];
  // Both callback and promise rm use callback requests for actual removal.
  const request = (...args) => asynchronous ? ['removeEntry', ...args] : args;
  while (stack.length) {
    const [path, visited] = stack.pop();
    try {
      if (visited) {
        yield request('rmdir', path);
        continue;
      }
      const st = yield request('lstat', path);
      if (F.fileType(st.mode) !== constants.UV_DIRENT_DIR) {
        yield request('unlink', path);
        continue;
      }
      if (!opts.recursive) throw removeDirectoryError(path);
      if (asynchronous) {
        try { yield request('rmdir', path); continue; }
        catch (err) {
          if (!['ENOTEMPTY', 'EEXIST', 'EPERM'].includes(err.code)) throw err;
        }
      }
      // Raw bytes avoid addressing a different path when a name is not UTF-8.
      const entries = yield asynchronous ?
        request('readdir', path, { encoding: 'buffer' }) : ['scandir', path, true];
      stack.push([path, true]);
      for (let i = 0; i < entries.length; i += asynchronous ? 1 : 2) {
        stack.push([join(path, entries[i]), false]);
      }
    } catch (err) {
      // The initial lookup already handled a missing path. A concurrent
      // unlink between validation and removal is a successful removal.
      if (err.code === 'ENOENT') continue;
      if (!asynchronous && path === root && opts.force && opts.recursive &&
          err.code === 'ENOTDIR') continue;
      throw err;
    }
  }
}
function* removeWithRetries(root, opts, asynchronous) {
  for (let retry = 0; ; ++retry) {
    try {
      yield* removeTree(root, opts, asynchronous);
      return;
    } catch (err) {
      if (retry >= opts.maxRetries || !F.retryable(err.code)) throw err;
      yield ['retryDelay', opts.retryDelay * (retry + 1)];
    }
  }
}
fs.rmSync = function rmSync(file, value) {
  const opts = validateRmOptionsSync(file, value, false);
  return sync(removeWithRetries(pathOf(file), opts, false));
};
function removeAsync(file, value, callback) {
  const path = pathOf(file);
  validateRmOptions(path, value, false, (error, opts) => {
    if (error) return callback(error);
    submit(removeWithRetries(path, opts, true), callback, false, false);
  });
}
fs.rm = function rm(file, value, callback) {
  if (typeof value === 'function') { callback = value; value = undefined; }
  removeAsync(file, value, validateCallback(callback));
};
promises.rm = async (file, value) => startRequest(done => removeAsync(file, value, done));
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
fs.mkdtempDisposableSync = function mkdtempDisposableSync(prefix, value) {
  return sync(temporaryDirectory(prefix, value, false));
};
promises.mkdtempDisposable = async (prefix, value) => {
  return startRequest(cb => submit(temporaryDirectory(prefix, value, true), cb));
};

// A pending libuv read or write must finish before close. Otherwise a reused
// fd could receive the old operation. Only the host completion resumes I/O.
const { Readable, Writable } = R.builtins.stream;
class SyncWriteStream extends Writable {
  constructor(fd, options) {
    super({ autoDestroy: true });
    this.fd = fd;
    this.readable = false;
    this.autoClose = options?.autoClose === undefined ? true : options.autoClose;
  }
  _write(chunk, encoding, callback) {
    try { defaultWriteSync(this.fd, chunk, 0, chunk.length); }
    catch (error) { return callback(error); }
    callback();
  }
  _destroy(error, callback) {
    if (this.fd !== null && this.autoClose) fs.closeSync(this.fd);
    this.fd = null;
    callback(error);
  }
}
SyncWriteStream.prototype.destroySoon = SyncWriteStream.prototype.destroy;
R.SyncWriteStream = SyncWriteStream;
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
  if (opts.windowsHandle != null) {
    if (opts.fd != null) {
      throw coded(new TypeError('Option "windowsHandle" cannot be used in combination with option "fd"'),
        'ERR_INCOMPATIBLE_OPTION_PAIR');
    }
    throw coded(new TypeError('The feature windowsHandle is unavailable on the current platform, ' +
      'which is being used to run Node.js'), 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
  }
  const handle = opts.fd instanceof FileHandle ? opts.fd : null;
  if (handle && opts.fs) {
    throw R.codedError(new Error('The FileHandle with fs method is not implemented'), 'ERR_METHOD_NOT_IMPLEMENTED');
  }
  const fd = handle ? handle.fd : opts.fd;
  const api = handle ? handleIO(handle) : opts.fs || fs;
  if (fd == null) {
    streamMethod(api, 'open');
    stream.fd = null;
    stream.path = pathOf(file);
    stream.flags = opts.flags === undefined ? (reading ? 'r' : 'w') : opts.flags;
    stream.mode = opts.mode === undefined ? 0o666 : opts.mode;
  } else {
    if (typeof fd !== 'number') {
      throw R.invalidArgType('options.fd', 'number or an instance of FileHandle', fd);
    }
    stream.fd = getValidatedFd(fd);
  }
  if (reading) streamMethod(api, 'read');
  else {
    if (api.write || !api.writev) streamMethod(api, 'write');
    else stream._write = null;
    if (api.writev) streamMethod(api, 'writev');
    else stream._writev = null;
  }
  if (opts.autoClose === undefined || opts.autoClose) streamMethod(api, 'close');
  if (!reading) {
    if (opts.flush != null && typeof opts.flush !== 'boolean') {
      throw R.invalidArgType('options.flush', 'boolean', opts.flush);
    }
    if (opts.flush != null) streamMethod(api, 'fsync');
    stream.flush = opts.flush ?? false;
  }
  stream[streamState] = { api, handle, active: false, release: null };
  const start = opts.start === undefined ? undefined :
    integer(opts.start, 'start', 0, Number.MAX_SAFE_INTEGER);
  stream.start = stream.pos = start;
  if (reading) {
    const end = opts.end === undefined || opts.end === Infinity ? Infinity :
      integer(opts.end, 'end', 0, Number.MAX_SAFE_INTEGER);
    if (start !== undefined && start > end) {
      throw outOfRange('start', '<= "end" (here: ' + end + ')', start);
    }
    stream.end = end;
    stream.bytesRead = 0;
  } else stream.bytesWritten = 0;
  validateSignal(opts.signal);
}
function attachFileStream(stream) {
  const state = stream[streamState];
  const handle = state.handle;
  if (!handle) return;
  pinFileStream(handle, true);
  // ReadStream.close destroys immediately. WriteStream.close ends the
  // writable side and lets any already accepted data reach the descriptor.
  handle.on('close', stream.close.bind(stream));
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
  if (!state || this.fd == null) {
    if (state?.handle) pinFileStream(state.handle, false);
    return done(error);
  }
  const release = ioError => {
    const fd = this.fd;
    const close = flushError => {
      const finish = closeError => {
        this.fd = null;
        done(closeError || error || ioError || flushError);
      };
      if (state.handle) pinFileStream(state.handle, false);
      state.api.close(fd, finish);
      this.fd = null;
    };
    if (this.flush) state.api.fsync(fd, close);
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
    pending: { configurable: true, get() { return this.fd === null; } },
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
  if (opts.encoding) encoding(opts.encoding, 'utf8');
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
      state.release?.(err);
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
  if (opts.encoding) encoding(opts.encoding, 'utf8');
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
  const widths = chunks.map(chunk => chunk.length);
  const task = S.create(widths);
  const useVector = vector || !state.api.write;
  const operation = useVector ? 'writev' : 'write';
  let position = stream.pos;
  state.active = true;
  function next(error, written = 0) {
    if (error?.code === 'EAGAIN') {
      error = null;
      written = 0;
    }
    if (stream.destroyed && !error) {
      error = coded(new Error('Cannot call ' + operation + ' after a stream was destroyed'),
        'ERR_STREAM_DESTROYED');
    }
    const action = S.advance(task, written, error ? error.code || 'EIO' : '');
    if (!error && written > 0) {
      stream.bytesWritten += written;
      if (position !== undefined) position += written;
    }
    if (action === 'write') return issue(true);
    if (action === 'noProgress') {
      error = fileSystemError('ERR_SYSTEM_ERROR', 'A system error occurred', operation + ' failed');
    }
    state.active = false;
    done(error);
    state.release?.(error);
  }
  function issue(retry) {
    if (useVector) {
      const parts = retry ? [Buffer.concat(writeTail(task, chunks))] : chunks;
      state.api.writev(stream.fd, parts, stream.pos, next);
    } else {
      const skip = S.offset(task);
      const first = skip ? chunks[0].subarray(skip) : chunks[0];
      state.api.write(stream.fd, first, 0, first.length, position, next);
    }
  }
  issue(false);
  // pos reserves the request as soon as it is submitted. bytesWritten only
  // counts completions, including short writes, that survived destruction.
  if (stream.pos !== undefined) stream.pos += widths.reduce((n, width) => n + width, 0);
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
// Each legacy alias has its own setter. Patching ReadStream or WriteStream
// changes the corresponding factory without changing either File* alias.
const streamConstructors = {
  ReadStream, WriteStream, FileReadStream: ReadStream, FileWriteStream: WriteStream
};
for (const key of Object.keys(streamConstructors)) {
  Object.defineProperty(fs, key, {
    enumerable: true, configurable: true,
    get() { return streamConstructors[key]; },
    set(value) { streamConstructors[key] = value; },
  });
}
fs.createReadStream = function createReadStream(path, opts) {
  return new streamConstructors.ReadStream(path, opts);
};
fs.createWriteStream = function createWriteStream(path, opts) {
  return new streamConstructors.WriteStream(path, opts);
};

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
// Each registration owns the resource seen by async_hooks. A native close
// may finish later, so consult WatchSet before dispatching queued callbacks.
const kRegisterWatch = Symbol('registerWatch');
class WatchRegistration {
  #handles;
  #resource;
  #type;
  #id;
  #asyncId;
  constructor(type, handles) {
    this.#type = type;
    this.#handles = handles;
    this.#resource = R.createAsyncResource(type.toUpperCase(), this, {
      autoDestroy: true, onId: id => { this.#asyncId = id; },
    });
  }
  [kRegisterWatch](owner, path, callback, interval = 0, bigint = false) {
    const resource = this.#resource;
    const id = R.fsWatchDispatch(path, (...args) => {
      if (W.owns(this.#handles, '', id)) resource.runInAsyncScope(callback, owner, ...args);
    }, interval, bigint);
    this.#id = id;
    activeWatches.set(id, { owner, type: this.#type, resource, ref: true });
    W.attach(this.#handles, '', id);
  }
  get initialized() { return this.#id !== undefined && W.owns(this.#handles, '', this.#id); }
  getAsyncId() { return this.#asyncId; }
  hasRef() { return this.#id === undefined || activeWatches.get(this.#id)?.ref === true; }
  ref() { W.ref(this.#handles, true); }
  unref() { W.ref(this.#handles, false); }
  close() { W.close(this.#handles); }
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
  if (ignore == null) return null;
  const array = Array.isArray(ignore);
  const rules = Array.from(array ? ignore : [ignore], (rule, index) => {
    const label = array ? 'options.ignore[' + index + ']' : 'options.ignore';
    if (typeof rule === 'string') {
      if (!rule) throw coded(new TypeError("The property '" + label +
        "' must be a non-empty string. Received ''"), 'ERR_INVALID_ARG_VALUE');
      const basename = !rule.includes('/');
      return filename => {
        const name = String(filename);
        return matchComponent(basename ? posix.basename(name) : name, rule);
      };
    }
    if (R.builtins.util.types.isRegExp(rule)) return name => RegExp.prototype.exec.call(rule, name) !== null;
    if (typeof rule === 'function') return rule;
    throw coded(new TypeError('The "' + label +
      '" property must be one of type string or function or an instance of RegExp. Received ' +
      R.received(rule)), 'ERR_INVALID_ARG_TYPE');
  });
  return name => rules.some(rule => rule(name));
}

const kFSWatchStart = Symbol('kFSWatchStart');
class FSEvent extends WatchRegistration {
  #owner;
  constructor(owner) {
    super('FSEventWrap', W.create(true, watchControl));
    this.#owner = owner;
  }
  get owner() { return this.#owner; }
  set owner(value) { this.#owner = value; }
}
function watchError(error, filename) {
  if (typeof error.errno === 'number' && error.errno < 0) {
    const detail = error.code === 'ENOSPC' ? 'System limit for number of file watchers reached' :
      R.builtins.util.getSystemErrorMessage(error.errno);
    error.path = String(filename);
    error.message = error.code + ': ' + detail + ", watch '" + error.path + "'";
  }
  error.filename = filename;
  return error;
}
class FSWatcher extends R.builtins.events {
  constructor() {
    super();
    this._handle = new FSEvent(this);
    this._ignoreMatcher = null;
  }
  [kFSWatchStart](input, persistent, _recursive, value, rule, throwIfNoEntry = true) {
    if (!this._handle || this._handle.initialized) return;
    const file = pathOf(input, 'filename');
    this._ignoreMatcher = watchIgnore(rule);
    const codec = encoding(value, 'utf8');
    try {
      this._handle[kRegisterWatch](this, file, (error, mask, raw) => {
        if (error) {
          this._handle.close();
          this._handle = null;
          this.emit('error', watchError(error, file));
          return;
        }
        const name = raw && decode(raw, codec);
        if (name != null && this._ignoreMatcher?.(name)) return;
        this.emit('change', mask & 1 ? 'rename' : 'change', name);
      });
      if (persistent !== true) this._handle.unref();
    } catch (error) {
      if (error.code !== 'ENOENT' || throwIfNoEntry) throw watchError(error, file);
    }
  }
  start() {}
  close() {
    if (!this._handle?.initialized) return;
    this._handle.close();
    this._handle = null;
    process.nextTick(() => this.emit('close'));
  }
  ref() { this._handle?.ref(); return this; }
  unref() { this._handle?.unref(); return this; }
}
for (const name of ['start', 'close', 'ref', 'unref']) {
  Object.defineProperty(FSWatcher.prototype, name, { enumerable: true });
}

// Inotify supplies the child name on its directory watch. Keep a separate
// watch on a link's target, but never walk through it into another tree.
const RecursiveWatcher = class FSWatcher extends R.builtins.events {
  #handles;
  #ignore;
  #signal;
  #closed = false;
  #persistent;
  #throwIfNoEntry;
  #children = new Map();
  #serial = 0;
  constructor(opts = {}) {
    super();
    const { persistent, recursive, signal, encoding, ignore, throwIfNoEntry } = opts;
    if (recursive != null && typeof recursive !== 'boolean') {
      throw R.invalidArgType('options.recursive', 'boolean', recursive);
    }
    if (persistent != null && typeof persistent !== 'boolean') {
      throw R.invalidArgType('options.persistent', 'boolean', persistent);
    }
    if (signal != null) validateSignal(signal);
    if (throwIfNoEntry != null && typeof throwIfNoEntry !== 'boolean') {
      throw R.invalidArgType('options.throwIfNoEntry', 'boolean', throwIfNoEntry);
    }
    if (encoding != null && typeof encoding !== 'string') {
      throw coded(new TypeError("The property 'options.encoding' is invalid. Received " +
        R.builtins.util.inspect(encoding)), 'ERR_INVALID_ARG_VALUE');
    }
    this.#ignore = watchIgnore(ignore);
    this.#signal = signal;
    this.#persistent = persistent;
    this.#throwIfNoEntry = throwIfNoEntry !== false;
    // Own the child watcher returned by fs.watch; the lifetime protocol
    // must also work with wrappers which do not expose a native handle.
    // Child fs.watch calls already receive the original persistent option.
    this.#handles = W.create(true, (id, state) => {
      const child = this.#children.get(id);
      if (state < 0) {
        this.#children.delete(id);
        child?.close();
      } else if (state > 0) child?.ref();
      else child?.unref();
    });
  }
  [kFSWatchStart](file) {
    const path = posix.resolve(pathOf(file));
    try {
      this.#update(path, '', fs.statSync(path), true);
    } catch (error) {
      if (error.code === 'ENOENT' && !this.#throwIfNoEntry) {
        W.detach(this.#handles, '');
        return;
      }
      this.close();
      error.filename = path;
      throw error;
    }
  }
  #arm(path, name, type) {
    const id = ++this.#serial;
    const { watch } = fs;
    const child = watch(path, { persistent: this.#persistent }, (event, filename) => {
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
      if (!W.known(this.#handles, relative) && this.#ignore?.(relative)) return;
      const target = join(path, filename);
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat && !name && !fs.statSync(path, { throwIfNoEntry: false })) {
        this.#update(path, name, undefined, false);
      } else this.#update(target, relative, stat, false);
    });
    this.#children.set(id, child);
    W.attach(this.#handles, name, id);
    child.on?.('error', err => this.emit('error', err));
  }
  #update(path, name, entry, initial) {
    const type = !entry ? 0 : entry.isDirectory() ? 2 : entry.isSymbolicLink() ? 3 : 1;
    // A disappearance is visible to change listeners before observe()
    // releases the watcher and all registrations below it.
    if (!type && !initial && W.known(this.#handles, name)) this.emit('change', 'rename', name);
    const action = W.observe(this.#handles, name, type, initial);
    if (action === 'skip' || !type) return;
    if (action === 'rename' || action === 'change') this.emit('change', action, name);
    if (this.#closed) return;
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
      if (!W.known(this.#handles, relative) && !this.#ignore?.(relative)) {
        this.#update(join(path, child.name), relative, child, initial);
      }
    }
  }
  ref() { W.refChildren(this.#handles, true); }
  unref() { W.refChildren(this.#handles, false); }
  close() {
    if (!W.close(this.#handles)) return;
    this.#closed = true;
    this.emit('close');
  }
  [Symbol.asyncIterator]() {
    const signal = this.#signal;
    // Recursive watches do not buffer between calls. Each outstanding
    // next() subscribes to just one event on the shared emitter.
    const next = () => {
      if (this.#closed) return { __proto__: null, done: true };
      return new Promise((resolve, reject) => {
        let subscription;
        const change = (eventType, filename) => {
          subscription?.[Symbol.dispose]();
          resolve({ __proto__: null, value: { eventType, filename } });
        };
        const abort = () => {
          this.removeListener('change', change);
          this.close();
          reject(abortError(signal));
        };
        if (signal?.aborted) return abort();
        if (signal) subscription = R.builtins.events.addAbortListener(signal, abort);
        this.once('change', change);
      });
    };
    return {
      next,
      return: () => { this.close(); return { __proto__: null, done: true }; },
      [Symbol.asyncIterator]() { return this; },
    };
  }
};
fs.watch = function watch(p, value, listener) {
  if (typeof value === 'function') { listener = value; value = undefined; }
  const opts = { ...getOptions(value) };
  const { signal } = opts;
  if (opts.persistent === undefined) opts.persistent = true;
  const path = pathOf(p);
  const watcher = opts.recursive ? new RecursiveWatcher(opts) : new FSWatcher();
  if (opts.recursive) watcher[kFSWatchStart](path);
  else watcher[kFSWatchStart](path, opts.persistent, false, opts.encoding, opts.ignore, opts.throwIfNoEntry);
  try {
    if (listener) watcher.addListener('change', listener);
    if (signal) {
      const abort = () => watcher.close();
      if (signal.aborted) process.nextTick(abort);
      else {
        const subscription = R.builtins.events.addAbortListener(signal, abort);
        watcher.once('close', () => subscription[Symbol.dispose]());
      }
    }
  } catch (error) {
    watcher.close();
    throw error;
  }
  return watcher;
};
promises.watch = async function* _watch(p, value = {}) {
  const opts = objectOptions(value);
  if (opts.recursive != null) {
    if (typeof opts.recursive !== 'boolean') throw R.invalidArgType('options.recursive', 'boolean', opts.recursive);
    if (opts.recursive) {
      const watcher = new RecursiveWatcher(opts);
      watcher[kFSWatchStart](p);
      yield* watcher;
      return;
    }
  }
  yield* watchEvents(p, opts);
};
async function* watchEvents(p, options = {}) {
  const file = pathOf(p);
  const { persistent = true, recursive = false, encoding = 'utf8', maxQueue = 2048,
    overflow = 'ignore', signal, ignore } = objectOptions(options);
  if (typeof persistent !== 'boolean') throw R.invalidArgType('options.persistent', 'boolean', persistent);
  if (typeof recursive !== 'boolean') throw R.invalidArgType('options.recursive', 'boolean', recursive);
  integer(maxQueue, 'options.maxQueue', Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  if (overflow !== 'ignore' && overflow !== 'error') {
    throw coded(new TypeError("The property 'options.overflow' must be one of: 'ignore', 'error'. Received " +
      R.builtins.util.inspect(overflow)), 'ERR_INVALID_ARG_VALUE');
  }
  validateSignal(signal);
  const matcher = watchIgnore(ignore);
  assertEncoding(encoding);
  if (signal?.aborted) throw abortError(signal);
  const limit = Math.max(0, Math.min(maxQueue, 0x7fffffff));
  const queue = W.backlog(limit, overflow === 'error');
  let wake, failure, closed = false;
  function notify() { wake?.(); wake = undefined; }
  const watcher = new FSWatcher();
  watcher[kFSWatchStart](file, persistent, recursive, encoding, matcher);
  watcher.on('change', (eventType, filename) => {
    // Overflow replaces pending events with a single error. Keep the
    // watcher alive until next() observes it or return() closes it.
    if (failure) return;
    const event = { __proto__: null, eventType, filename };
    const status = W.enqueue(queue, event);
    if (status === 'error') {
      failure = coded(new Error('fs.watch() queued more than ' + maxQueue + ' events'),
        'ERR_FS_WATCH_QUEUE_OVERFLOW');
    } else if (status === 'drop') process.emitWarning('fs.watch maxQueue exceeded');
    notify();
  });
  watcher.on('error', err => { failure = err; notify(); });
  watcher.on('close', () => { closed = true; notify(); });
  let subscription;
  try {
    if (signal) subscription = R.builtins.events.addAbortListener(signal, () => {
      watcher.close();
      notify();
    });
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
    subscription?.[Symbol.dispose]();
  }
}

const pollers = new Map();
const kFSStatWatcherStart = Symbol('kFSStatWatcherStart');
const kFSStatWatcherAddOrCleanRef = Symbol('kFSStatWatcherAddOrCleanRef');
// The native poll registration is the async resource. Its lifetime is shorter
// than that of the shared emitter when stop() precedes unwatchFile().
const StatWatchHandle = class StatWatcher extends WatchRegistration {
  constructor(owner, handles, file, interval, bigint) {
    super('StatWatcher', handles);
    this[kRegisterWatch](owner, file, (err, current, previous) => {
      if (err) owner.emit('error', err);
      else owner.emit('change', statsFor(current), statsFor(previous));
    }, interval, bigint);
  }
};
class StatWatcher extends R.builtins.events {
  #bigint;
  #refs;
  constructor(bigint) {
    super();
    this._handle = null;
    this.#bigint = bigint === true;
  }
  [kFSStatWatcherStart](path, persistent, interval) {
    if (this._handle !== null) return;
    const file = pathOf(path, 'filename');
    // libuv treats zero as a 1 ms poll. The host reserves zero for events.
    const delay = Math.max(1, integer(interval, 'interval', 0, 0xffffffff));
    const handles = W.create(!!persistent, watchControl);
    this.#refs = W.poll(handles);
    this._handle = new StatWatchHandle(this, handles, file, delay, this.#bigint);
  }
  [kFSStatWatcherAddOrCleanRef](operation) {
    if (!this._handle) return;
    if (operation === 'cleanAll') W.clear(this.#refs);
    else if (operation === 'add' || operation === 'clean') W.subscribe(this.#refs, operation === 'add');
  }
  // The original public start method remains callable for legacy users.
  start() {}
  stop() {
    if (!this._handle) return;
    R.withTriggerAsyncId(this._handle.getAsyncId(), process.nextTick, () => this.emit('stop'));
    this._handle.close();
    this._handle = null;
  }
  ref() { if (this._handle) W.hold(this.#refs, true); return this; }
  unref() { if (this._handle) W.hold(this.#refs, false); return this; }
}
for (const name of ['start', 'stop', 'ref', 'unref']) {
  Object.defineProperty(StatWatcher.prototype, name, { enumerable: true });
}
const pollPath = p => R.builtins.path.resolve(pathOf(p));
fs.watchFile = function watchFile(p, value, listener) {
  const path = pollPath(p);
  if (value === null || typeof value !== 'object') { listener = value; value = undefined; }
  const opts = { interval: 5007, persistent: true, ...value };
  validateCallback(listener, 'listener');
  let watcher = pollers.get(path);
  if (watcher) watcher[kFSStatWatcherAddOrCleanRef]('add');
  else {
    watcher = new StatWatcher(opts.bigint);
    watcher[kFSStatWatcherStart](path, opts.persistent, opts.interval);
    pollers.set(path, watcher);
  }
  watcher.addListener('change', listener);
  return watcher;
};
fs.unwatchFile = function unwatchFile(p, listener) {
  const path = pollPath(p);
  const watcher = pollers.get(path);
  if (!watcher) return;
  if (typeof listener === 'function') {
    const before = watcher.listenerCount('change');
    watcher.removeListener('change', listener);
    if (watcher.listenerCount('change') < before) watcher[kFSStatWatcherAddOrCleanRef]('clean');
  } else {
    watcher.removeAllListeners('change');
    watcher[kFSStatWatcherAddOrCleanRef]('cleanAll');
  }
  if (!watcher.listenerCount('change')) {
    watcher.stop();
    pollers.delete(path);
  }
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
  if (!state) throw R.codedError(new TypeError('Value of "this" must be of type Dir'), 'ERR_INVALID_THIS');
  return state;
}
function dirClosed() {
  return R.codedError(new Error('Directory handle was closed'), 'ERR_DIR_CLOSED');
}
function appendDirEntries(state, path, batch) {
  for (let i = 0; i < batch.length; i += 2) {
    const name = outputName(batch[i], state.opts);
    D.push(state.entries, getDirent(path, name, batch[i + 1]));
  }
}
function takeDirEntry(state) {
  const entry = D.take(state.entries);
  if (state.opts.recursive && entry?.isDirectory()) {
    const path = posix.join(pathComponent(entry.parentPath), pathComponent(entry.name));
    const child = makeCursor(syncHost('opendir', path));
    child.path = path;
    D.push(state.children, child);
  }
  return entry;
}
function bufferedDirEntry(state) {
  // Each call services the next child before consuming one buffered entry.
  // A nonempty child rejoins the end of the queue. The root is only read
  // when both queues are drained, regardless of the caller's API.
  const { children, opts } = state;
  while (D.has(children)) {
    const child = D.take(children);
    let batch;
    try { batch = syncHost('readdir', child.id, opts.bufferSize, opts.raw); }
    catch (error) {
      try { syncHost('closedir', child.id); } catch {}
      throw error;
    }
    if (batch.length) {
      D.push(children, child);
      appendDirEntries(state, child.path, batch);
    } else syncHost('closedir', child.id);
    if (D.has(state.entries)) break;
  }
  return takeDirEntry(state);
}
function* rootDirEntry(state) {
  const { root, opts } = state;
  const batch = yield ['readdir', root.id, opts.bufferSize, opts.raw];
  if (!batch.length) return null;
  appendDirEntries(state, state.path, batch);
  return takeDirEntry(state);
}
function* closeDir(state) {
  let error;
  while (D.has(state.children)) {
    const child = D.take(state.children);
    try { syncHost('closedir', child.id); }
    catch (err) { error ||= err; }
  }
  yield ['closedir', state.root.id];
  if (error) throw error;
}
function dirRun(dir, close, synchronous, callback, promised = false) {
  const state = dirState(dir);
  const run = () => {
    if (!close) {
      let entry;
      try { entry = bufferedDirEntry(state); }
      catch (err) {
        D.finish(state.order);
        return callback(err);
      }
      if (entry) {
        if (promised) callback(null, entry);
        else process.nextTick(callback, null, entry);
        D.finish(state.order);
        return;
      }
    }
    submit(close ? closeDir(state) : rootDirEntry(state), (err, entry) => {
      // Keep an active native read reserved through its completion callback.
      // A nested sync operation cannot consume an entry from under that read.
      if (close) D.finish(state.order);
      else process.nextTick(D.finish, state.order);
      if (err || close) callback(err);
      else callback(null, entry);
    });
  };
  switch (D.reserve(state.order, close, synchronous, run)) {
    case 'closed':
      if (close && !synchronous && !promised) return process.nextTick(callback, dirClosed());
      throw dirClosed();
    case 'busy':
      throw R.codedError(new Error('Cannot do synchronous work on directory handle with ' +
        'concurrent asynchronous operations'), 'ERR_DIR_CONCURRENT_OPERATION');
    case 'queued':
      if (close) directoryCleanup.unregister(dir);
      return;
  }
  if (close) directoryCleanup.unregister(dir);
  if (!synchronous) return run();
  try {
    if (close) return sync(closeDir(state));
    return bufferedDirEntry(state) ?? sync(rootDirEntry(state));
  } finally { D.finish(state.order); }
}
function dirPromise(dir, close) {
  return new Promise((resolve, reject) => {
    dirRun(dir, close, false, (err, entry) => err ? reject(err) : resolve(entry), true);
  });
}
class Dir {
  constructor(key, cursor, path, value = undefined) {
    if (key == null) throw R.codedError(new TypeError('The "handle" argument must be specified'),
      'ERR_MISSING_ARGS');
    if (key !== dirSecret) throw invalid('handle', 'an open directory');
    let opts;
    try {
      opts = { bufferSize: 32, ...nameOptions(value) };
      const size = integer(opts.bufferSize, 'options.bufferSize', 1, 0xffffffff, R.codedError);
      opts.bufferSize = Math.min(size, 4096);
    } catch (err) {
      // Dir validates its buffer size after open. Until construction
      // succeeds, the caller cannot dispose of the native cursor.
      syncHost('closedir', cursor.id);
      throw err;
    }
    const lifetime = { order: D.create(), root: cursor, children: D.queue() };
    directoryState.set(this, { ...lifetime, path, opts, entries: D.queue() });
    directoryCleanup.register(this, lifetime, this);
  }
  get path() { return dirState(this).path; }
  readSync() { return dirRun(this, false, true); }
  closeSync() { return dirRun(this, true, true); }
  read(cb) {
    if (cb === undefined) return dirPromise(this, false);
    if (D.closed(dirState(this).order)) throw dirClosed();
    return dirRun(this, false, false, validateCallback(cb, 'callback'));
  }
  close(cb) {
    if (cb === undefined) return dirPromise(this, true);
    return dirRun(this, true, false, validateCallback(cb, 'callback'));
  }
  async *entries() {
    try {
      for (;;) {
        const entry = await dirPromise(this, false);
        if (entry === null) return;
        yield entry;
      }
    } finally {
      await dirPromise(this, true);
    }
  }
  [Symbol.dispose]() {
    if (!D.closed(dirState(this).order)) this.closeSync();
  }
  async [Symbol.asyncDispose]() {
    if (!D.closed(dirState(this).order)) await dirPromise(this, true);
  }
}
Object.defineProperty(Dir.prototype, Symbol.asyncIterator, {
  value: Dir.prototype.entries, writable: true, configurable: true,
});
fs.Dir = Dir;
function* openDirectory(path) {
  return yield ['opendir', path];
}
fs.opendirSync = function opendirSync(input, value) {
  const path = pathOf(input);
  const opts = getOptions(value, { encoding: 'utf8' });
  return new Dir(dirSecret, sync(openDirectory(path)), path, opts);
};
function opendir(input, value, callback) {
  const cb = validateCallback(typeof value === 'function' ? value : callback, 'callback');
  const path = pathOf(input);
  const opts = getOptions(value, { encoding: 'utf8' });
  submit(openDirectory(path), (err, cursor) => {
    if (err) return cb(err);
    cb(null, new Dir(dirSecret, cursor, path, opts));
  });
}
fs.opendir = opendir;
promises.opendir = arity(function(...args) { return asPromise(opendir, ...args); }, 3);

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
      return new FileReadableStream({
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
fs.openAsBlob = function openAsBlob(path, opts = {}) {
  return Promise.resolve(openAsBlobSync(path, opts));
};

const tree = R.fsTreeCore;
const posix = R.builtins.path.posix;
function printablePath(path) {
  return typeof path === 'string' ? path : Buffer.from(path).toString();
}
function parentPath(path) {
  if (typeof path === 'string') return posix.dirname(path);
  return Buffer.from(posix.dirname(Buffer.from(path).toString('latin1')), 'latin1');
}
// The cp-specific error classes inherit the public SystemError name.
class NodeError extends SystemError {}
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
  return new NodeError(name, label, info);
}
function* maybeStat(path, follow) {
  try { return statsFor(yield [follow ? 'stat' : 'lstat', path, true]); }
  catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return undefined;
  }
}
// Failures from the synchronous directory walk use the positive POSIX
// errno and the filesystem's error description, unlike libuv operations.
function copyFilesystemError(code, file, syscall = 'cp') {
  const errno = R.builtins.os.constants.errno[code];
  const path = printablePath(file);
  const message = code === 'EEXIST' ? 'File exists' : R.builtins.util.getSystemErrorMessage(-errno);
  const description = message[0].toUpperCase() + message.slice(1);
  return Object.assign(new Error(code + ', ' + description + " '" + path + "'"),
    { errno, code, path, syscall });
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
function lexicalTarget(path, preserveDirectory) {
  let resolved = posix.resolve(path);
  const last = path.slice(path.lastIndexOf('/') + 1);
  if (preserveDirectory && resolved !== '/' && (!last || last === '.' || last === '..')) {
    resolved += '/';
  }
  return Buffer.from(resolved, 'latin1');
}
function linkTarget(file, target, preserveDirectory = false) {
  if (target[0] === 47) return Buffer.from(target);
  // Path operations on Latin-1 strings preserve all POSIX filename bytes.
  const work = Buffer.from(process.cwd()).toString('latin1');
  const dir = Buffer.from(parentPath(file)).toString('latin1');
  const base = dir.startsWith('/') ? dir : work + '/' + dir;
  return lexicalTarget(base + '/' + Buffer.from(target).toString('latin1'), preserveDirectory);
}
function* canonicalTarget(file, raw, destination) {
  // The synchronous native walk weakly canonicalizes link targets. Resolve
  // the longest existing prefix before collapsing any ".." in the suffix.
  const path = Buffer.from(raw[0] === 47 ? raw : join(parentPath(file), raw)).toString('latin1');
  let end = path.length;
  for (;;) {
    const prefix = end === 0 ? '/' : path.slice(0, end);
    try {
      const real = yield ['realpath', Buffer.from(prefix, 'latin1'), true];
      if (end === path.length) return Buffer.from(real);
      return lexicalTarget(Buffer.from(real).toString('latin1') + path.slice(end), true);
    } catch (error) {
      const next = path.lastIndexOf('/', end - 1);
      if (!end || next < 0 || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) {
        if (error.errno < 0) throw copyFilesystemError(error.code, parentPath(destination));
        throw error;
      }
      end = next;
    }
  }
}
function* copyLink(from, to, output, verbatim, syncCheck, nativeWalk, fresh) {
  const raw = yield ['readlink', from, true];
  // Compare links as named, before resolving the target that will be
  // stored. An alias in one of their parents can change the ancestry.
  const target = linkTarget(from, raw, fresh);
  const replacing = output?.isSymbolicLink();
  if (replacing) {
    const previous = linkTarget(to, yield ['readlink', to, true]);
    const sourceDir = syncCheck ? (yield* maybeStat(from, true))?.isDirectory() === true :
      statsFor(yield ['stat', from]).isDirectory();
    const destDir = syncCheck ? statsFor(yield ['stat', to]).isDirectory() : sourceDir;
    const action = tree.link(target.toString('latin1'), previous.toString('latin1'), sourceDir, destDir);
    if (action !== 'replace') throw copyError(action, target, previous, syncCheck, printablePath(to));
  }
  const resolved = nativeWalk && !verbatim ? yield* canonicalTarget(from, raw, to) : target;
  if (replacing) yield ['unlink', to];
  // Let symlink report EEXIST when a regular file already occupies 'to'.
  yield ['symlink', verbatim ? raw : resolved, to, 0];
}
function statSeconds([seconds, nanos]) {
  return seconds + nanos / 1e9;
}
function* copyTimes(from, to, precise) {
  // Re-stat after the copy, which can change the source's access time.
  // Native tree copies and synchronous replacements use the full stat
  // fields. Per-entry copies pass Date values to utimes instead.
  const raw = yield ['stat', from];
  if (precise && !(raw instanceof Stats)) {
    yield ['utime', to, statSeconds(raw.atime), statSeconds(raw.mtime)];
  } else {
    const current = statsFor(raw);
    yield ['utime', to, current.atime.getTime() / 1000, current.mtime.getTime() / 1000];
  }
}
function validateCpOptions(value) {
  const defaults = {
    dereference: false, errorOnExist: false, filter: undefined, force: true,
    preserveTimestamps: false, recursive: false, verbatimSymlinks: false
  };
  if (value === undefined) return defaults;
  // Filters run as methods of this private options object. Read enumerable
  // own properties once, so inherited and later mutations do not leak in.
  const opts = { ...defaults, ...objectOptions(value) };
  for (const key of ['dereference', 'errorOnExist', 'force', 'preserveTimestamps',
                    'recursive', 'verbatimSymlinks']) {
    if (typeof opts[key] !== 'boolean') {
      throw R.invalidArgType('options.' + key, 'boolean', opts[key]);
    }
  }
  opts.mode = integer(opts.mode ?? 0, 'mode', 0, 7, R.codedError);
  if (opts.dereference && opts.verbatimSymlinks) {
    throw R.codedError(new TypeError('Option "dereference" cannot be used in combination with option "verbatimSymlinks"'),
      'ERR_INCOMPATIBLE_OPTION_PAIR');
  }
  if (opts.filter !== undefined) validateCallback(opts.filter, 'options.filter');
  return opts;
}
function copyTask(source, destination, value, synchronous) {
  const opts = validateCpOptions(value);
  const src = pathOf(source, 'src');
  const dest = pathOf(destination, 'dest');
  return {
    task: copyTree(src, dest, opts, synchronous),
    request: R.virtualCopy?.(src, dest, opts, synchronous),
  };
}
function* copyEntries(path) {
  // A filtered walk follows the directory cursor's order. Close the cursor
  // before invoking user code, including filters which may throw or reject.
  const cursor = yield ['opendir', path];
  const entries = [];
  try {
    for (;;) {
      const batch = yield ['readdir', cursor.id, 32, true];
      if (!batch.length) return entries;
      entries.push(...batch);
    }
  } finally {
    yield ['closedir', cursor.id];
  }
}
function* finishCopyDirectory(item, opts) {
  if (opts.preserveTimestamps) yield* copyTimes(item.from, item.to, item.precise);
  if (item.permissions !== undefined) yield ['chmod', item.to, item.permissions];
}
function* copyTree(src, dst, opts, synchronous) {
  const stack = [{ from: src, to: dst, root: true }];
  try {
    yield* walkCopyTree(stack, opts, synchronous);
  } catch (error) {
    // The synchronous filtered walk restores each open directory in its
    // finally block, innermost first. A user filter may have moved an entry
    // before throwing. Never restore metadata through a replacement link.
    while (synchronous && stack.length) {
      const item = stack.pop();
      if (!item.directory || (!opts.preserveTimestamps && item.permissions === undefined)) continue;
      try {
        const current = yield* maybeStat(item.to, false);
        if (current?.isDirectory() && sameFile(current, item.directory)) {
          yield* finishCopyDirectory(item, opts);
        }
      } catch (cleanupError) { error = cleanupError; }
    }
    throw error;
  }
}
function* walkCopyTree(stack, opts, synchronous) {
  const active = new Set();
  while (stack.length) {
    const item = stack.pop();
    const { from, to, root } = item;
    if (item.leaving) {
      active.delete(item.leaving);
      yield* finishCopyDirectory(item, opts);
      continue;
    }
    if (opts.filter) {
      const decision = opts.filter(from, to);
      if (synchronous && R.builtins.util.types.isPromise(decision)) {
        throw R.codedError(new TypeError('Expected boolean to be returned from the "filter" function' +
          ' but got ' + R.received(decision) + '.'), 'ERR_INVALID_RETURN_VALUE');
      }
      if (!(synchronous ? decision : (yield ['copyFilter', decision]))) continue;
    }
    const { dereference, errorOnExist, force, preserveTimestamps, recursive, verbatimSymlinks, filter,
      mode = 0 } = opts;
    // cpSync validates a dereferenced source link as a directory before
    // selecting the operation for the actual target. A dangling target
    // can therefore still fail the destination or recursion checks first.
    const checkEntry = synchronous && dereference && (root || !filter);
    const entry = checkEntry ? yield* maybeStat(from, false) : undefined;
    const sourceLink = entry?.isSymbolicLink() === true;
    let input, missing;
    try {
      input = entry && !sourceLink ? entry :
        statsFor(yield [dereference ? 'stat' : 'lstat', from, true]);
    } catch (error) {
      if (!root || !sourceLink || error.code !== 'ENOENT') throw error;
      missing = error;
    }
    const nativeWalk = synchronous && !root && !filter;
    const filteredEntry = synchronous && !root && !!filter;
    let output;
    try { output = yield* maybeStat(to, dereference); }
    catch (error) {
      if (nativeWalk && error.code === 'ENOTDIR') {
        throw copyFilesystemError(error.code, parentPath(to));
      }
      if (!filteredEntry || !dereference || error.code !== 'ENOTDIR') throw error;
    }
    if (root && sourceLink) {
      const check = tree.step(constants.UV_DIRENT_DIR, output ? F.fileType(Number(output.mode)) : 0,
        !!(input && output && sameFile(input, output)),
        tree.descendant(posix.resolve(printablePath(from)), posix.resolve(printablePath(to))),
        recursive, true, false);
      if (check !== 'mkdir' && check !== 'merge') throw copyError(check, from, to, true);
      if (missing) throw missing;
    }
    const sourceType = F.fileType(Number(input.mode));
    let ownType = sourceType;
    let otherType = output ? F.fileType(Number(output.mode)) : 0;
    const id = input.dev + ':' + input.ino;
    let same = !!output && sameFile(input, output);
    if (filteredEntry && output) {
      // Filtered children dispatch by source type without reapplying the
      // root's directory validation. A link is created directly, while an
      // occupied directory is visited before discovering a bad child path.
      if (input.isSymbolicLink()) otherType = constants.UV_DIRENT_FILE;
      if (input.isDirectory() && !output.isSymbolicLink()) otherType = constants.UV_DIRENT_DIR;
      if (same && input.isFile() && (!dereference || !statsFor(yield ['lstat', from]).isSymbolicLink())) {
        // A second hard link can be replaced independently. Never unlink
        // through a directory alias which names the source entry itself.
        const sourceParent = statsFor(yield ['stat', parentPath(from), true]);
        const targetParent = statsFor(yield ['stat', parentPath(to), true]);
        same = sameFile(sourceParent, targetParent);
      }
    }
    if (nativeWalk && output) {
      const target = output.isSymbolicLink() && !(input.isSymbolicLink() && verbatimSymlinks) ?
        yield* maybeStat(to, true) : output;
      const collision = tree.collision(sourceType, otherType, target ? F.fileType(Number(target.mode)) : 0,
        !!target && sameFile(input, target), sourceLink, verbatimSymlinks);
      switch (collision) {
        case 'occupiedParent': throw copyFilesystemError('EEXIST', parentPath(to));
        case 'occupiedEntry': throw copyFilesystemError('EEXIST', to);
        case 'invalidParent': throw copyFilesystemError('EINVAL', parentPath(to));
        case 'sameTarget':
          throw coded(new Error('[ERR_FS_CP_EEXIST]: Target already exists: cp returned EEXIST (' +
            printablePath(to) + ' already exists)'), 'ERR_FS_CP_EEXIST');
        case 'descend':
          // When following a directory link, defer an incompatible parent
          // until an entry actually needs copying. Empty trees do no work.
          otherType = constants.UV_DIRENT_DIR;
          break;
      }
    }
    // Async copies compare the directory ancestry using path.resolve,
    // then compute both parents with path.dirname. These operations require
    // strings, but only after the initial filter and file-type checks.
    if (!synchronous && root && !same && (!output || input.isDirectory() === output.isDirectory())) {
      const name = input.isDirectory() ? 'paths[0]' : 'path';
      pathComponent(from, name);
      pathComponent(to, name);
    }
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
    if ((sourceLink || filteredEntry) && input.isFile() && output?.isDirectory()) {
      replaceDirectory = !statsFor(yield ['lstat', to]).isSymbolicLink();
      otherType = constants.UV_DIRENT_FILE;
    }
    const action = tree.step(ownType, otherType, same, inside, recursive, force,
      errorOnExist && sourceType !== constants.UV_DIRENT_LINK);
    if (action === 'skip') continue;
    if (!['mkdir', 'merge', 'copy', 'symlink'].includes(action)) {
      throw copyError(action, from, to, synchronous);
    }
    if (root && !output) yield* makeDirectory(parentPath(to), { recursive: true });
    const permissions = Number(input.mode & 0o7777n);
    if (sourceType === constants.UV_DIRENT_LINK) {
      yield* copyLink(from, to, output, verbatimSymlinks, synchronous, nativeWalk,
        !synchronous && item.precise);
      continue;
    }
    if (action === 'mkdir' || action === 'merge') {
      const precise = item.precise || (!filter && (synchronous || (!dereference && action === 'mkdir')));
      if (action === 'mkdir') {
        const make = ['mkdir', to, permissions | 0o700];
        // The unfiltered asynchronous tree copy starts its callback-based
        // directory job after promise-based validation has completed.
        if (!filter && !dereference) make.promised = false;
        try { yield make; }
        catch (error) {
          if (synchronous && !filter && error.code === 'EEXIST') throw copyFilesystemError(error.code, to);
          throw error;
        }
      }
      active.add(id);
      const directory = synchronous && filter ? (output || statsFor(yield ['lstat', to, true])) : undefined;
      stack.push({ leaving: id, from, to, precise, directory,
        permissions: action === 'mkdir' ? permissions : undefined });
      const names = filter ? (yield* copyEntries(from)) : (yield ['scandir', from, true]);
      for (let i = names.length - 2; i >= 0; i -= 2) {
        const raw = Buffer.from(names[i]);
        const decoded = raw.toString();
        const name = Buffer.from(decoded).equals(raw) ? decoded : raw;
        if (filter && typeof name === 'string') {
          stack.push({ from: posix.join(pathComponent(from), name), to: posix.join(pathComponent(to), name), precise });
        } else stack.push({ from: join(from, name), to: join(to, name), precise });
      }
      continue;
    }
    if (output) {
      try { yield [replaceDirectory ? 'rmdir' : 'unlink', to]; }
      catch (error) {
        if (replaceDirectory && error.code === 'ENOTEMPTY') {
          throw copyFilesystemError(error.code, to, nativeWalk ? 'cp' : 'unlink');
        }
        throw error;
      }
    }
    yield ['copyfile', from, to, mode];
    if (preserveTimestamps) yield* copyTimes(from, to, item.precise || (synchronous && output));
    yield ['chmod', to, permissions];
  }
}
async function copyAsync({ task, request: virtual }) {
  let step = task.next();
  while (!step.done) {
    const request = step.value;
    let result;
    try {
      // Await user decisions directly so even a falsy rejection survives
      // the Promise interface. The callback adapter can then wrap it.
      result = request[0] === 'copyFilter' ? await request[1] :
        virtual ? await virtual(request) : await new Promise((resolve, reject) => {
          asyncRequest(request, (err, value) => err ? reject(err) : resolve(value), request.promised ?? true);
        });
    } catch (err) { step = task.throw(err); continue; }
    step = task.next(result);
  }
}
const callbackCopy = R.builtins.util.callbackify(copyAsync);
fs.cpSync = function cpSync(src, dest, opts) {
  const { task, request } = copyTask(src, dest, opts, true);
  return sync(task, false, request);
};
fs.cp = function cp(src, dest, opts, callback) {
  if (typeof opts === 'function') { callback = opts; opts = undefined; }
  validateCallback(callback);
  callbackCopy(copyTask(src, dest, opts, false), callback);
};
promises.cp = async (src, dest, opts) => copyAsync(copyTask(src, dest, opts, false));

// Consume paths one directory at a time. A literal prefix is opened directly,
// so absolute globs do not scan every directory between "/" and the prefix.
const G = R.fsGlobCore;
const matchComponent = (name, token) => R.pathCore.matchesGlob(name, token, false);
function globPatterns(pattern, name) {
  if (!Array.isArray(pattern)) {
    if (name === 'options.exclude') throw R.invalidArgType(name, 'function or string[]', pattern);
    if (typeof pattern !== 'object') throw R.invalidArgType(name, 'string', pattern);
    throw R.codedError(new TypeError('The "' + name +
      '" argument must be an instance of Array. Received ' + R.received(pattern)), 'ERR_INVALID_ARG_TYPE');
  }
  for (let i = 0; i < pattern.length; ++i) {
    if (typeof pattern[i] !== 'string') {
      throw R.invalidArgType(name + '[' + i + ']', 'string', pattern[i]);
    }
  }
  return pattern;
}
function globOptions(pattern, opts) {
  // Read the options once when a Glob is constructed. The callback API
  // constructs it immediately, the async generator on its first next().
  const { exclude, cwd, followSymlinks: follow, maxDepth: depth, withFileTypes } = objectOptions(opts);
  const base = R.builtins.url?.URL && cwd instanceof R.builtins.url.URL ?
    R.builtins.url.fileURLToPath(cwd) : cwd ?? '.';
  const followSymlinks = follow ?? false;
  const maxDepth = depth ?? Infinity;
  if (typeof followSymlinks !== 'boolean') {
    throw R.invalidArgType('options.followSymlinks', 'boolean', followSymlinks);
  }
  if (maxDepth !== Infinity) {
    integer(maxDepth, 'options.maxDepth', 0, Number.MAX_SAFE_INTEGER, R.codedError);
    pathComponent(base, 'paths[0]');
  }
  const exclusions = exclude == null || typeof exclude === 'function' ? [] :
    globPatterns(exclude, 'options.exclude').map(item => posix.resolve(pathComponent(base, 'paths[0]'), item));
  const patterns = typeof pattern === 'string' ? [pattern] : globPatterns(pattern, 'patterns').slice();
  return { base, patterns, exclusions, exclude, followSymlinks, maxDepth, withFileTypes };
}
function* globWalk(options, asynchronous = false) {
  const { base, patterns, exclusions, exclude, followSymlinks, maxDepth, withFileTypes } = options;
  if (!patterns.length) return;
  const root = posix.resolve(pathComponent(base, 'paths[0]'));
  const cwd = asynchronous ? root : base;
  const scope = R.virtualRoute?.(base);
  if (scope && !scope.volume) return;
  function inScope(file) {
    if (!R.virtualRoute) return true;
    const route = R.virtualRoute(file);
    return scope ? !!route?.volume && (scope.reserved || route.volume === scope.volume) : !route;
  }
  function* lookup(file, follow) {
    if (!scope) return yield* maybeStat(file, follow);
    if (!inScope(file)) return;
    const { volume } = R.virtualRoute(file);
    try { return follow ? volume.statSync(file) : volume.lstatSync(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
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
    const candidate = scope ? posix.resolve(root, label) : label;
    if (!inScope(candidate)) return false;
    try { stat = fs.lstatSync(candidate); }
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
  const resumed = new Set();
  const dirents = withFileTypes ? new Map() : null;
  const magic = /[*?\[({]/;
  function resume(label, tokens, directoriesOnly) {
    // The same parent may be reached from several siblings. Distinguish
    // the remaining pattern so one visit cannot suppress another branch.
    const key = JSON.stringify([label, tokens, directoriesOnly]);
    if (resumed.has(key)) return;
    const file = posix.isAbsolute(label) ? label : posix.join(cwd, label);
    pending.push({ file, label, tokens, key, cursor: G.create(tokens), directoriesOnly,
      ancestors: new Set(), explicit: true });
  }
  for (const group of patterns) {
    for (const item of R.pathCore.expandGlob(group)) {
      if (!item || item === '.' || item === './' || item === '..') continue;
      const absolute = posix.isAbsolute(item);
      // An absolute glob starts at the native root. A relative glob may
      // descend from a virtual cwd but cannot climb back into the host.
      // Check the original spelling before collapsing parent components.
      if (R.virtualRoute && ((absolute && scope) ||
          !inScope(absolute ? item : cwd + '/' + item))) continue;
      // A globstar consumes a variable number of directories. Resolving
      // its parent lexically would discard viable matches.
      const segments = [];
      for (const part of item.split('/')) {
        if (!part || part === '.') continue;
        const last = segments.at(-1);
        if (part === '..' && last && last !== '..' && last !== '**') segments.pop();
        else if (part !== '..' || !absolute || last) segments.push(part);
      }
      const first = segments.findIndex(part => magic.test(part));
      const count = first < 0 ? segments.length : first;
      const prefix = segments.slice(0, count).join('/');
      const label = absolute ? '/' + prefix : prefix || '.';
      const file = absolute ? label : posix.join(cwd, label);
      const tokens = segments.slice(count);
      const task = {
        file, label, tokens, cursor: G.create(tokens), directoriesOnly: item.endsWith('/'),
        ancestors: new Set(), explicit: true,
      };
      if (first < 0) pending.unshift(task);
      else pending.push(task);
    }
  }
  while (pending.length) {
    const { file, label, tokens, cursor, directoriesOnly, ancestors, explicit, key } = pending.pop();
    // A path with a null byte cannot be looked up. As with a failed lstat,
    // this candidate has no matches. Never pass a truncated path to the host.
    if (file.includes('\0') || !inScope(file)) continue;
    if (key) {
      if (resumed.has(key)) continue;
      resumed.add(key);
      if (tokens[0] === '..') {
        // Literal directory lookups reuse the same Dirent that was returned
        // by scandir. Its name describes the literal segment, but traversal
        // still uses the resolved path, independent of that mutable name.
        const parent = posix.join(label, '..');
        const entry = dirents?.get(posix.resolve(root, parent));
        if (entry && tokens.length > 1) entry.name = tokens[0];
        resume(parent, tokens.slice(1), directoriesOnly);
        continue;
      }
    }
    const depth = depthOf(file);
    const above = maxDepth !== Infinity && posix.isAbsolute(label) && tree.descendant(posix.resolve(file), root);
    if (depth > maxDepth && !above) continue;
    let st, physical;
    try {
      st = yield* lookup(file, false);
      if (!st) continue;
      physical = st.isSymbolicLink() && (explicit || followSymlinks)
        ? yield* lookup(file, true) : st;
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
    try { entries = yield ['globDirectory', posix.resolve(file)]; }
    catch (err) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) continue;
      throw err;
    }
    let parent = G.afterParent(cursor);
    for (const child of entries) {
      const name = child.name;
      const next = G.advance(cursor, name, matchComponent);
      if (!G.matched(next) && !G.subtree(next)) continue;
      const actual = posix.join(file, name);
      const shown = posix.join(label, name);
      if (dirents) dirents.set(posix.resolve(actual), child);
      const directory = child.isDirectory();
      const descend = directory || (followSymlinks && child.isSymbolicLink());
      if (matchesExclusion(shown, false)) continue;
      if (filter && G.globstar(cursor)) {
        if (filter(withFileTypes ? child : name)) continue;
      }
      if (parent >= 0 && directory && !name.startsWith('.')) {
        const suffix = tokens.slice(parent);
        resume(label, suffix, directoriesOnly);
        resume(posix.join(label, '..'), suffix, directoriesOnly);
        parent = -1;
      }
      if (!followSymlinks && child.isSymbolicLink() && !magic.test(name)) {
        const index = G.afterLiteral(cursor, name);
        if (index >= 0) resume(shown, tokens.slice(index), directoriesOnly);
      }
      if (G.matched(next) && !(G.directory(next) && directory) &&
          (!directoriesOnly || directory) && !results.has(shown) && depthOf(actual) <= maxDepth) {
        results.add(shown);
        if (withFileTypes && !posix.isAbsolute(actual)) {
          // Synchronous relative results use lstat metadata for the
          // returned path. Absolute entries already came from scandir.
          const info = yield* lookup(actual, false);
          if (info) yield ['match', new DirentFromStats(actual, info)];
        } else yield ['match', withFileTypes ? child : shown];
      }
      if (descend && G.subtree(next)) {
        // A trailing globstar can rule out descending into a directory
        // without ruling out the directory entry itself.
        if (branchExcluded(shown)) continue;
        pending.push({ file: actual, label: shown, tokens, cursor: next, directoriesOnly,
          ancestors: visited, explicit: false });
      }
    }
  }
}
function globSyncMatches(options) {
  const iterator = globWalk(options);
  const matches = [];
  let step = iterator.next();
  while (!step.done) {
    if (step.value[0] === 'match') {
      matches.push(step.value[1]);
      step = iterator.next();
    } else {
      let result;
      try {
        result = step.value[0] === 'globDirectory' ?
          fs.readdirSync(step.value[1], { withFileTypes: true }) : syncRequest(step.value);
      }
      catch (err) { step = iterator.throw(err); continue; }
      step = iterator.next(result);
    }
  }
  return matches;
}
async function* globMatches(options) {
  const iterator = globWalk(options, true);
  let step = iterator.next();
  while (!step.done) {
    if (step.value[0] === 'match') {
      yield step.value[1];
      step = iterator.next();
    } else {
      let result;
      try {
        result = step.value[0] === 'globDirectory' ?
          await promises.readdir(step.value[1], { withFileTypes: true }) :
          await new Promise((resolve, reject) => {
            asyncRequest(step.value, (err, value) => err ? reject(err) : resolve(value));
          });
      } catch (err) { step = iterator.throw(err); continue; }
      step = iterator.next(result);
    }
  }
}
class Glob {
  #options;
  constructor(pattern, options = {}) {
    this.#options = globOptions(pattern, options);
  }
  globSync() { return globSyncMatches(this.#options); }
  glob() { return globMatches(this.#options); }
}
fs.globSync = function globSync(pattern, opts) { return new Glob(pattern, opts).globSync(); };
promises.glob = async function* glob(pattern, opts) { yield* new Glob(pattern, opts).glob(); };
fs.glob = function glob(pattern, opts, callback) {
  if (typeof opts === 'function') { callback = opts; opts = undefined; }
  validateCallback(callback);
  const iterator = new Glob(pattern, opts).glob();
  (async () => {
    const matches = [];
    for await (const item of iterator) matches.push(item);
    return matches;
  })().then(value => callback(null, value), error => callback(error));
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
function utf8StreamDestroyed() {
  return R.codedError(new Error('Invalid state: Utf8Stream is destroyed'), 'ERR_INVALID_STATE');
}
class Utf8Stream extends R.builtins.events {
  #api;
  #settings;
  #fd = -1;
  #file = null;
  #opening = false;
  #writing = false;
  #inFlight = false;
  #syncing = 0;
  #syncPartial = false;
  #failed = false;
  #closing = false;
  #closeSync;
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
  #retryTimer;
  #interval;
  constructor(opts = {}) {
    objectOptions(opts);
    const { fd, dest, minLength, maxLength, maxWrite, periodicFlush, sync, append = true,
      mkdir, retryEAGAIN, maxWriteRetries, fsync, contentMode = 'utf8', mode, fs: api = {} } = opts;
    super();
    if (!api || typeof api !== 'object' || Array.isArray(api)) {
      throw R.invalidArgType('options.fs', 'object', api);
    }
    this.#api = { ...fs, ...api };
    for (const name of ['write', 'writeSync', 'fsync', 'fsyncSync', 'close', 'open', 'mkdir', 'mkdirSync']) {
      streamMethod(this.#api, name);
    }
    // The backpressure threshold is independent of the maximum write batch.
    const settings = this.#settings = {
      hwm: Math.max(16387, minLength || 0),
      minLength: minLength || 0, maxLength: maxLength || 0, maxWrite: maxWrite || 16384,
      periodicFlush: periodicFlush || 0, maxWriteRetries: maxWriteRetries || 0,
      sync: sync || false, fsync: fsync || false, append: append || false, mkdir: mkdir || false,
      contentMode, mode
    };
    for (const key of ['hwm', 'minLength', 'maxLength', 'maxWrite', 'periodicFlush', 'maxWriteRetries']) {
      integer(settings[key], 'options.' + key, 0, 0xffffffff, R.codedError);
    }
    for (const key of ['sync', 'fsync', 'append', 'mkdir']) {
      if (typeof settings[key] !== 'boolean') throw R.invalidArgType('options.' + key, 'boolean', settings[key]);
    }
    this.#retry = validateCallback(retryEAGAIN || (() => true), 'options.retryEAGAIN');
    if (contentMode !== 'utf8' && contentMode !== 'buffer') {
      throw R.codedError(new TypeError("The property 'options.contentMode' must be one of: 'buffer', 'utf8'. Received " +
        R.builtins.util.inspect(contentMode)), 'ERR_INVALID_ARG_VALUE');
    }
    const target = fd ?? dest;
    if (typeof target !== 'number' && typeof target !== 'string') {
      throw R.codedError(new TypeError('The "fd" argument must be one of type number or string. Received ' +
        R.received(target)), 'ERR_INVALID_ARG_TYPE');
    }
    if (settings.minLength >= settings.maxWrite) {
      throw R.codedError(new RangeError("The argument 'minLength' should be smaller than maxWrite (" +
        settings.maxWrite + '). Received ' + settings.minLength), 'ERR_INVALID_ARG_VALUE');
    }
    this.#queue = U.create(settings.minLength, settings.maxLength, settings.maxWrite);
    if (typeof target === 'number') {
      this.#fd = target;
      process.nextTick(() => this.emit('ready'));
    } else {
      this.#open(target);
    }
    this.on('newListener', name => {
      if (name === 'drain') this.#drain = false;
    });
    if (settings.periodicFlush) {
      this.#interval = setInterval(() => {
        if (U.length(this.#queue)) this.flush();
      }, settings.periodicFlush);
      this.#interval.unref();
    }
  }
  get mode() { return this.#settings.mode; }
  get file() { return this.#file; }
  get fd() { return this.#fd; }
  get minLength() { return this.#settings.minLength; }
  get maxLength() { return this.#settings.maxLength; }
  get writing() { return this.#writing; }
  get sync() { return this.#settings.sync; }
  get fsync() { return this.#settings.fsync; }
  get append() { return this.#settings.append; }
  get periodicFlush() { return this.#settings.periodicFlush; }
  get contentMode() { return this.#settings.contentMode; }
  get mkdir() { return this.#settings.mkdir; }
  [Symbol.dispose]() { this.destroy(); }
  #open(path) {
    this.#opening = true;
    this.#writing = true;
    this.#drain = false;
    const previous = this.#fd;
    const flags = this.#settings.append ? 'a' : 'w';
    const opened = (err, fd) => {
      this.#opening = false;
      this.#writing = false;
      if (err) {
        if (previous < 0) clearInterval(this.#interval);
        this.emit('error', err);
        if (this.#destroyed && previous >= 0) this.#pump();
        return;
      }
      this.#file = path;
      this.#fd = fd;
      if (previous >= 0 && previous !== fd && previous !== 1 && previous !== 2) {
        this.#api.close(previous, closeError => { if (closeError) this.emit('error', closeError); });
      }
      if (this.#settings.sync) process.nextTick(() => this.emit('ready'));
      else this.emit('ready');
      if (previous >= 0 && !this.#writing) this.#queueDrain();
      if (this.#flush.length && !this.#writing && !U.length(this.#queue)) this.#current = this.#empty();
      this.#pump();
    };
    if (this.#settings.sync) {
      let fd;
      try {
        if (this.#settings.mkdir) this.#api.mkdirSync(parentPath(path), { recursive: true });
        fd = this.#api.openSync(path, flags, this.#settings.mode);
      } catch (err) {
        this.#opening = false;
        this.#writing = false;
        if (previous >= 0 && this.listenerCount('error')) process.nextTick(() => this.emit('error', err));
        throw err;
      }
      opened(null, fd);
    } else {
      const begin = err => err ? opened(err) : this.#api.open(path, flags, this.#settings.mode, opened);
      if (this.#settings.mkdir) this.#api.mkdir(parentPath(path), { recursive: true }, begin);
      else begin();
    }
  }
  #empty() { return this.#settings.contentMode === 'utf8' ? '' : Buffer.alloc(0); }
  #batch() {
    const pieces = U.take(this.#queue);
    if (this.#settings.contentMode === 'utf8') return pieces.length === 1 ? pieces[0] : pieces.join('');
    if (pieces.length !== 1) return Buffer.concat(pieces);
    // Once dispatched, asynchronous retries and partial writes share a
    // single snapshot. Queued views are still live until their batch starts.
    return this.#settings.sync ? pieces[0] : Buffer.from(pieces[0]);
  }
  #pump(submitted = false) {
    if (this.#running || this.#closing) return;
    this.#running = true;
    try {
      for (;;) {
        const busy = this.#writing || this.#failed && !this.#destroyed;
        let action = U.next(this.#queue, busy, this.#destroyed,
          this.#reopen !== undefined, this.#flush.length > 0, this.#ending, submitted);
        submitted = false;
        if (this.#current !== undefined && !busy && !this.#destroyed) action = 'write';
        if (this.#syncing && (action === 'close' || action === 'open')) return;
        switch (action) {
          case 'open': {
            const path = this.#reopen;
            this.#reopen = undefined;
            this.#open(path);
            break;
          }
          case 'write': {
            if (this.#current === undefined) this.#current = this.#batch();
            this.#issue();
            break;
          }
          case 'flush': {
            if (this.#settings.sync && this.#drain && !this.#ending && !this.#destroyed) return;
            this.#running = false;
            return this.#flushRequests();
          }
          case 'close': return this.#close();
          default: return;
        }
      }
    } finally { this.#running = false; }
  }
  #flushRequests() {
    const requests = this.#flush.splice(0);
    this.#syncing += requests.length;
    for (const request of requests) this.off('error', request.onError);
    for (const request of requests) {
      let settled = false;
      const done = err => {
        if (settled) return;
        settled = true;
        this.#syncing--;
        if (err && !U.flushError(err.code ?? '')) err = undefined;
        const { callback } = request;
        try { callback(err); }
        finally { this.#pump(); }
      };
      if (this.#settings.fsync || this.#destroyed) done();
      else {
        try { this.#api.fsync(this.#fd, done); }
        catch (error) {
          if (settled) throw error;
          done(error);
        }
      }
    }
  }
  #canRetry(err, data) {
    if (this.#destroyed || !U.retry(err?.code ?? '', this.#retries, this.#settings.maxWriteRetries) ||
        !this.#retry(err, data.length, U.length(this.#queue))) return false;
    this.#retries++;
    return true;
  }
  #writeSync(data) {
    return this.#settings.contentMode === 'utf8' ?
      this.#api.writeSync(this.#fd, data, 'utf8') : this.#api.writeSync(this.#fd, data);
  }
  #issue() {
    const data = this.#current;
    this.#writing = true;
    this.#inFlight = true;
    const done = (err, n) => {
      this.#inFlight = false;
      if (err) {
        if (this.#canRetry(err, data)) {
          if (this.#settings.sync) {
            nativeSync('retryDelay', 100);
            // A blocking retry reports zero bytes for this attempt. The
            // remainder is drained synchronously as part of the same batch.
            this.#syncPartial = false;
            return done(null, 0);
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
        this.#syncPartial = false;
        this.emit('error', err);
        if (this.#destroyed) this.#pump();
        return;
      }
      if (n > 0 && !this.#syncPartial) this.#retries = 0;
      this.#current = unwritten(data, n ?? Buffer.byteLength(data));
      if (!this.#current.length) this.#current = undefined;
      if (!this.#syncPartial) this.emit('write', n);
      const complete = this.#current === undefined;
      this.#syncPartial = this.#settings.sync && !complete;
      if (complete && this.#settings.fsync && !this.#destroyed) this.#api.fsyncSync(this.#fd);
      this.#writing = false;
      if (complete && this.#settings.sync) this.#queueDrain();
      if (this.#destroyed && this.#flush.length && (!complete || U.length(this.#queue))) {
        this.emit('error', utf8StreamDestroyed());
      }
      this.#pump();
      if (complete && !this.#settings.sync) this.#emitDrain();
    };
    if (this.#settings.sync) {
      let n;
      try { n = this.#writeSync(data); }
      catch (err) { return done(err); }
      done(null, n);
    } else if (this.#settings.contentMode === 'utf8') {
      this.#api.write(this.#fd, data, 'utf8', done);
    } else this.#api.write(this.#fd, data, done);
  }
  #emitDrain() {
    if (!this.#writing && !this.#closing && !this.#ending && !this.#destroyed &&
        this.#current === undefined && U.length(this.#queue) <= this.#settings.minLength) {
      this.emit('drain');
    }
  }
  #queueDrain() {
    if (this.#drain) return;
    this.#drain = true;
    process.nextTick(() => {
      this.#drain = false;
      if (!this.#closing) this.#pump();
      this.#emitDrain();
    });
  }
  #close() {
    if (this.#closing) return;
    this.#closing = true;
    clearInterval(this.#interval);
    if (this.#fd < 0) return;
    if (this.#closeSync) this.#finishClose();
    else this.#syncBeforeClose();
  }
  #syncBeforeClose() {
    if (this.#closeSync !== undefined) return;
    this.#closeSync = false;
    const done = () => {
      if (this.#closeSync) return;
      this.#closeSync = true;
      // destroy() can start the final sync while a write is in flight.
      // Keep the descriptor until all outstanding operations have settled.
      if (this.#closing) this.#finishClose();
    };
    try { this.#api.fsync(this.#fd, done); }
    catch (error) {
      if (this.#closeSync) throw error;
      // A descriptor that cannot be synced still needs to be closed.
      done();
    }
  }
  #finishClose() {
    const finish = err => {
      if (err) return this.emit('error', err);
      if (this.#ending && !this.#writing) this.emit('finish');
      this.emit('close');
    };
    if (this.#fd !== 1 && this.#fd !== 2) this.#api.close(this.#fd, finish);
    else finish();
  }
  write(value) {
    if (this.#closing || this.#destroyed) throw utf8StreamDestroyed();
    let data = value;
    if (this.#settings.contentMode === 'utf8') {
      if (typeof data !== 'string') throw R.invalidArgType('data', 'string', data);
    } else {
      if (!ArrayBuffer.isView(data)) {
        throw R.codedError(new TypeError('The "data" argument must be an instance of Buffer, TypedArray, or DataView. Received ' +
          R.received(data)), 'ERR_INVALID_ARG_TYPE');
      }
      if (!Buffer.isBuffer(data)) data = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    }
    if (!U.offer(this.#queue, data, data.length, this.#current?.length ?? 0)) this.emit('drop', data);
    else {
      if (!this.#writing && !this.#settings.minLength && !U.length(this.#queue) &&
          this.#current === undefined) this.#current = data;
      this.#failed = false;
      this.#pump(true);
    }
    return U.length(this.#queue) + (this.#current?.length ?? 0) < this.#settings.hwm;
  }
  flush(callback = () => {}) {
    validateCallback(callback);
    if (this.#closing || this.#destroyed) {
      callback(utf8StreamDestroyed());
      return;
    }
    if (!this.#writing && this.#current === undefined && !U.length(this.#queue)) {
      if (!this.#settings.minLength) {
        callback();
        return;
      }
      this.#current = this.#empty();
    }
    this.#failed = false;
    const request = { callback, onError: error => {
      const index = this.#flush.indexOf(request);
      if (index === -1) return;
      this.#flush.splice(index, 1);
      callback(error);
    } };
    this.#flush.push(request);
    this.once('error', request.onError);
    this.#pump();
  }
  flushSync() {
    if (this.#closing || this.#destroyed) throw utf8StreamDestroyed();
    if (this.#fd < 0) throw R.codedError(new Error('Invalid state: Invalid file descriptor'), 'ERR_INVALID_STATE');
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
      try { written = this.#writeSync(data); }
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
    }
    if (this.#settings.contentMode === 'utf8') {
      try { this.#api.fsyncSync(this.#fd); }
      catch { /* Some descriptors cannot be synced. */ }
    }
    this.#pump();
  }
  reopen(path) {
    if (this.#closing || this.#destroyed) throw utf8StreamDestroyed();
    if (this.#opening) {
      this.once('ready', () => { if (!this.#closing && !this.#destroyed) this.reopen(path); });
      return;
    }
    if (this.#ending) return;
    if (!this.#file) {
      throw R.codedError(new Error('Operation failed: Unable to reopen a file descriptor, you must pass a file to SonicBoom'),
        'ERR_OPERATION_FAILED');
    }
    if (path) this.#file = path;
    this.#reopen = this.#file;
    this.#pump();
  }
  end() {
    if (this.#closing || this.#destroyed) throw utf8StreamDestroyed();
    if (this.#opening) {
      this.once('ready', () => { if (!this.#closing && !this.#destroyed) this.end(); });
      return;
    }
    if (this.#ending) return;
    this.#ending = true;
    this.#failed = false;
    this.#pump();
  }
  destroy() {
    if (this.#closing || this.#destroyed) return;
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
      this.#writing = false;
    }
    this.#destroyed = true;
    if (this.#writing && !this.#opening && this.#fd >= 0) this.#syncBeforeClose();
    if (this.#opening && this.#flush.length) {
      this.emit('error', utf8StreamDestroyed());
    }
    this.#pump();
  }
}
Object.defineProperty(fs, 'Utf8Stream', {
  get() { return Utf8Stream; }, configurable: true, enumerable: true,
});
for (const api of [fs, promises]) {
  for (const [key, fn] of Object.entries(api)) {
    if (typeof fn === 'function' && !fn.name) {
      Object.defineProperty(fn, 'name', { value: key, configurable: true });
    }
  }
}
