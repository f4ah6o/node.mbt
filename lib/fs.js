// The MoonBit transfer protocol owns open/read/write/flush/close transitions.
// Keep byte views, callbacks and error objects inside this JS context.
const F = R.fsCore;
const nativeSync = H.fsSync;
const nativeAsync = H.fsAsync;
const constants = H.fsConstants;
const fs = {};
const promises = {};
for (const name of ['COPYFILE_EXCL', 'COPYFILE_FICLONE', 'COPYFILE_FICLONE_FORCE']) {
  constants[name] = constants['UV_FS_' + name];
}
Object.freeze(constants);
for (const name of ['F_OK', 'R_OK', 'W_OK', 'X_OK']) {
  Object.defineProperty(fs, name, { value: constants[name] });
}
fs.constants = promises.constants = constants;
fs.promises = promises;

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
function integer(value, name, min = 0, max = 0x7fffffff) {
  if (typeof value !== 'number') throw invalid(name, 'of type number');
  if (!Number.isInteger(value) || value < min || value > max) {
    throw coded(new RangeError('The value of "' + name + '" is out of range'), 'ERR_OUT_OF_RANGE');
  }
  return value;
}
function validateCallback(cb) {
  if (typeof cb !== 'function') throw invalid('cb', 'of type function');
  return cb;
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
    throw invalid(name, 'a string, Buffer or URL');
  }
  return value;
}
const descriptor = fd => integer(fd, 'fd');
function fdOrPath(value) {
  return Number.isInteger(value) ? descriptor(value) : pathOf(value);
}
function flags(value = 'r') {
  if (typeof value === 'number') return integer(value, 'flags', -2147483648);
  if (typeof value !== 'string') throw invalid('flags', 'of type string or number');
  const mask = F.flags(value, key => constants[key]);
  if (mask < 0) throw bad('flags');
  return mask;
}
function mode(value, fallback) {
  if (value == null && fallback !== undefined) return fallback;
  if (typeof value === 'string') {
    if (!/^[0-7]+$/.test(value)) throw bad('mode');
    value = parseInt(value, 8);
  }
  return integer(value, 'mode', 0, 0xffffffff);
}
function options(value) {
  if (value == null) return {};
  if (typeof value === 'string') return { encoding: value };
  if (typeof value !== 'object') throw invalid('options', 'a string or object');
  return value;
}
function encoding(value, fallback) {
  if (value == null || value === '') return fallback;
  if (value !== 'buffer' && !Buffer.isEncoding(value)) throw bad('encoding');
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
fs._toUnixTimestamp = value => timestamp(value, 'time');
// Linux has no lchmod syscall. The Promise API reports that explicitly.
fs.lchmod = fs.lchmodSync = undefined;
promises.lchmod = async () => {
  throw coded(new Error('The lchmod() method is not implemented'), 'ERR_METHOD_NOT_IMPLEMENTED');
};

// Errors re-enter the generator so a failed operation can still close an owned
// descriptor. Never catch an exception from the final user callback.
function syncRequest(request) {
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
function submit(task, cb, includeUndefined = false) {
  validateCallback(cb);
  let initial = true;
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
    initial = false;
    const [name, ...args] = step.value;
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
      nativeAsync(name, advance, ...args);
    } catch (err) {
      process.nextTick(advance, err);
    }
  }
  advance();
}
function asPromise(fn, ...args) {
  return new Promise((resolve, reject) => fn(...args, (err, result) => {
    if (err) reject(err);
    else resolve(result);
  }));
}
function define(name, create, promise = true) {
  fs[name + 'Sync'] = (...args) => sync(create(...args));
  fs[name] = (...args) => {
    const cb = validateCallback(args.pop());
    const include = name === 'stat' || name === 'lstat' ||
      (name === 'mkdir' && args[1]?.recursive === true);
    submit(create(...args), cb, include);
  };
  if (promise) promises[name] = (...args) => asPromise(fs[name], ...args);
}
function simple(name, operation, convert, promise = true) {
  define(name, function* (...args) {
    return yield [operation, ...convert(...args)];
  }, promise);
}

function* whole(read, append, file, data, value) {
  const input = fdOrPath(file);
  const opts = options(value);
  const codec = encoding(opts.encoding, read ? null : 'utf8');
  const own = typeof input !== 'number';
  const mask = flags(opts.flag ?? (read ? 'r' : append ? 'a' : 'w'));
  const permissions = mode(opts.mode, 0o666);
  const signal = opts.signal;
  if (signal != null && typeof signal.aborted !== 'boolean') {
    throw invalid('options.signal', 'an AbortSignal');
  }
  if (opts.flush !== undefined && typeof opts.flush !== 'boolean') {
    throw invalid('options.flush', 'of type boolean');
  }
  if (read && opts.buffer !== undefined && typeof opts.buffer !== 'function' && !ArrayBuffer.isView(opts.buffer)) {
    throw invalid('options.buffer', 'a function or ArrayBufferView');
  }
  let target;
  const payload = read ? null : dataBytes(data, codec);
  const task = F.transfer(read, own, payload?.byteLength || 0, opts.flush === true);
  const chunks = [];
  let fd = own ? -1 : input;
  let result = 0;
  let failure;
  for (;;) {
    const action = F.step(task, result, !!failure, signal?.aborted === true);
    if (action === 'done') {
      if (failure) throw failure;
      if (!read) return;
      const data = target ? target.subarray(0, F.position(task)) :
        chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      return decode(data, codec);
    }
    try {
      switch (action) {
        case 'open':
          fd = yield ['open', input, mask, permissions];
          break;
        case 'fstat': {
          const st = yield ['fstat', fd];
          result = F.fileType(st.mode) === constants.UV_DIRENT_FILE ? st.size : 0;
          if (opts.buffer !== undefined && result <= 0x7fffffff) {
            const view = typeof opts.buffer === 'function' ? opts.buffer(result) : opts.buffer;
            target = bytes(view);
            if (target.byteLength < result) throw bad('options.buffer.byteLength');
          }
          break;
        }
        case 'read': {
          const part = yield ['read', fd, F.amount(task), -1];
          result = part.byteLength;
          if (target) {
            const start = F.position(task);
            if (start + result > target.byteLength) throw bad('options.buffer.byteLength');
            target.set(part, start);
          } else if (result) chunks.push(part);
          break;
        }
        case 'write': {
          const start = F.position(task);
          result = yield ['write', fd, payload.subarray(start, start + F.amount(task)), -1];
          break;
        }
        case 'fsync': case 'close':
          yield [action, fd];
          break;
        case 'abort': throw abortError(signal);
        case 'tooLarge': throw coded(new RangeError('File is too large for this engine'), 'ERR_FS_FILE_TOO_LARGE');
        case 'noProgress': throw coded(new Error('Write made no progress'), 'EIO');
        default: throw new Error('Unknown fs transfer step ' + action);
      }
    } catch (err) {
      failure ||= err;
    }
  }
}
define('readFile', (file, opts) => whole(true, false, file, null, opts));
define('writeFile', (file, data, opts) => whole(false, false, file, data, opts));
define('appendFile', (file, data, opts) => whole(false, true, file, data, opts));

simple('open', 'open', (p, flag, permissions) => [pathOf(p), flags(flag), mode(permissions, 0o666)], false);
simple('close', 'close', fd => [descriptor(fd)], false);
simple('fsync', 'fsync', fd => [descriptor(fd)], false);
simple('fdatasync', 'fdatasync', fd => [descriptor(fd)], false);
simple('ftruncate', 'ftruncate', (fd, size = 0) => [descriptor(fd),
  Math.max(0, integer(size, 'len', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER))], false);
define('truncate', function* (p, size = 0) {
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
simple('access', 'access', (p, mask = constants.F_OK) => [pathOf(p), integer(mask, 'mode', 0, 7)]);
simple('unlink', 'unlink', p => [pathOf(p)]);
simple('rmdir', 'rmdir', p => [pathOf(p)]);
simple('rename', 'rename', (a, b) => [pathOf(a, 'oldPath'), pathOf(b, 'newPath')]);
simple('link', 'link', (a, b) => [pathOf(a, 'existingPath'), pathOf(b, 'newPath')]);
simple('symlink', 'symlink', (target, p, type) => {
  const flag = type === 'dir' ? constants.UV_FS_SYMLINK_DIR :
    type === 'junction' ? constants.UV_FS_SYMLINK_JUNCTION : 0;
  return [pathOf(target, 'target'), pathOf(p), flag];
});
simple('copyFile', 'copyfile', (a, b, mask = 0) => [pathOf(a, 'src'), pathOf(b, 'dest'), integer(mask, 'mode')]);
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
const times = ['atime', 'mtime', 'ctime', 'birthtime'];
class Stats {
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
  Object.defineProperty(Stats.prototype, key, {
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
for (let index = 0; index < kinds.length; ++index) {
  const name = 'is' + kinds[index];
  Stats.prototype[name] = function() { return F.fileType(Number(this.mode)) === index + 1; };
  Dirent.prototype[name] = function() { return this[kind] === index + 1; };
}
fs.Stats = Stats;
fs.Dirent = Dirent;
for (const op of ['stat', 'lstat', 'fstat', 'statfs']) {
  define(op, function* (input, value) {
    const opts = options(value);
    const target = op === 'fstat' ? descriptor(input) : pathOf(input);
    try {
      const raw = yield [op, target, opts.bigint === true];
      return op === 'statfs' ? Object.assign({}, raw) : new Stats(raw);
    } catch (err) {
      if (opts.throwIfNoEntry === false && err.code === 'ENOENT' && (op === 'stat' || op === 'lstat')) return;
      throw err;
    }
  }, op !== 'fstat');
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
define('mkdtemp', function* (prefix, value) {
  const opts = nameOptions(value);
  const template = concatPath(pathOf(prefix, 'prefix'), 'XXXXXX');
  return outputName(yield ['mkdtemp', template, opts.raw], opts);
});
define('mkstemp', function* (prefix, value) {
  const opts = nameOptions(value);
  const template = concatPath(pathOf(prefix, 'prefix'), 'XXXXXX');
  const file = yield ['mkstemp', template, opts.raw];
  return { path: outputName(file.path, opts), fd: file.fd };
}, false);

function* makeDirectory(p, value) {
  const opts = typeof value === 'object' && value ? value : { mode: value };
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
function position(value) {
  if (value == null) return -1;
  if (typeof value === 'bigint') {
    if (value < -1n || value > 0x7fffffffffffffffn) {
      throw coded(new RangeError('position is out of range'), 'ERR_OUT_OF_RANGE');
    }
    return value;
  }
  return integer(value, 'position', -1, Number.MAX_SAFE_INTEGER);
}
function span(view, offset, length, pos) {
  const data = bytes(view);
  if (offset && typeof offset === 'object') {
    pos = offset.position;
    length = offset.length;
    offset = offset.offset;
  }
  const start = integer(offset ?? 0, 'offset', 0, data.byteLength);
  const count = integer(length ?? data.byteLength - start, 'length', 0, data.byteLength - start);
  return { data: data.subarray(start, start + count), pos: position(pos) };
}
function readView(fd, buffer, offset, length, pos) {
  descriptor(fd);
  if (!ArrayBuffer.isView(buffer)) {
    const opts = options(buffer);
    buffer = opts.buffer ?? Buffer.alloc(16384);
    offset = opts;
  }
  const range = span(buffer, offset, length, pos);
  function* read() {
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
  if (!Array.isArray(buffers)) throw invalid('buffers', 'an array');
  const views = buffers.map(bytes);
  const at = position(pos);
  function* transfer() {
    if (!views.length) return 0;
    // A single syscall preserves append atomicity and partial I/O counts.
    if (!read) return yield ['write', fd, Buffer.concat(views), at];
    const length = views.reduce((n, buf) => n + buf.length, 0);
    integer(length, 'length');
    const payload = yield ['read', fd, length, at];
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
function viewMethod(name, prepare, sizeKey, viewKey) {
  fs[name + 'Sync'] = (...args) => sync(prepare(...args)[0]);
  fs[name] = (...args) => {
    const cb = validateCallback(args.pop());
    const [task, original] = prepare(...args);
    submit(task, (err, size) => cb(err, size ?? 0, original));
  };
  fs[name][custom] = (...args) => new Promise((resolve, reject) => {
    fs[name](...args, (err, size, original) => {
      if (err) reject(err);
      else resolve({ [sizeKey]: size, [viewKey]: original });
    });
  });
}
viewMethod('read', readView, 'bytesRead', 'buffer');
viewMethod('write', writeView, 'bytesWritten', 'buffer');
viewMethod('readv', (...args) => vector(true, ...args), 'bytesRead', 'buffers');
viewMethod('writev', (...args) => vector(false, ...args), 'bytesWritten', 'buffers');

class FileHandle extends R.builtins.events {
  #fd;
  #closing;
  #pending = 0;
  #drained;
  #webLocked = false;
  constructor(fd) {
    super();
    this.#fd = fd;
    this.close = this.close.bind(this);
  }
  get fd() { return this.#fd; }
  async #use(name, fn, args) {
    if (this.#closing || this.#fd < 0) {
      throw Object.assign(coded(new Error('file closed'), 'EBADF'), { syscall: name });
    }
    this.#pending++;
    try { return await fn(this.#fd, ...args); }
    finally {
      if (--this.#pending === 0) this.#drained?.();
    }
  }
  async #release() {
    if (this.#pending) await new Promise(resolve => { this.#drained = resolve; });
    const fd = this.#fd;
    this.#fd = -1;
    try { await asPromise(fs.close, fd); }
    finally { this.emit('close'); }
  }
  close() { return this.#closing ??= this.#release(); }
  read(...args) { return this.#use('read', fs.read[custom], args); }
  write(...args) { return this.#use('write', fs.write[custom], args); }
  readv(...args) { return this.#use('readv', fs.readv[custom], args); }
  writev(...args) { return this.#use('writev', fs.writev[custom], args); }
  readFile(...args) { return this.#use('readFile', asPromise.bind(null, fs.readFile), args); }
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
  async *readLines(opts = {}) {
    const source = this.createReadStream({
      ...opts, encoding: opts.encoding || 'utf8'
    });
    let tail = '';
    for await (const chunk of source) {
      const lines = (tail + chunk).split(/\r?\n/);
      tail = lines.pop();
      yield* lines;
    }
    if (tail) yield tail;
  }
  readableWebStream(opts = {}) {
    if (!opts || typeof opts !== 'object') throw invalid('options', 'of type object');
    if (this.#closing || this.#fd < 0 || this.#webLocked) {
      const reason = this.#fd < 0 ? 'closed' : this.#closing ? 'closing' : 'locked';
      throw coded(new Error('Invalid state: The FileHandle is ' + reason), 'ERR_INVALID_STATE');
    }
    if (opts.autoClose !== undefined && typeof opts.autoClose !== 'boolean') {
      throw invalid('options.autoClose', 'of type boolean');
    }
    const handle = this;
    const auto = !!opts.autoClose;
    let closed = false;
    let onClose;
    const stop = async () => {
      if (closed) return;
      closed = true;
      handle.removeListener('close', onClose);
      if (auto) await handle.close();
    };
    const stream = new ReadableStream({
      type: 'bytes',
      start(controller) {
        onClose = () => {
          if (!closed) {
            closed = true;
            controller.close();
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
    this.#webLocked = true;
    return stream;
  }
}
if (Symbol.asyncDispose) FileHandle.prototype[Symbol.asyncDispose] = FileHandle.prototype.close;
promises.open = async (...args) => new FileHandle(await asPromise(fs.open, ...args));
promises.mkstemp = async (...args) => {
  const { path, fd } = await asPromise(fs.mkstemp, ...args);
  return { path, handle: new FileHandle(fd) };
};
function iterableData(data) {
  return data != null && typeof data !== 'string' && !ArrayBuffer.isView(data) &&
    (typeof data[Symbol.iterator] === 'function' || typeof data[Symbol.asyncIterator] === 'function');
}
async function writeContents(fd, data, opts) {
  if (!iterableData(data)) return asPromise(fs.writeFile, fd, data, opts);
  const { signal, flush = false, encoding: enc } = options(opts);
  const codec = encoding(enc, 'utf8');
  if (typeof flush !== 'boolean') throw invalid('options.flush', 'of type boolean');
  if (signal?.aborted) throw abortError(signal);
  for await (const chunk of data) {
    if (signal?.aborted) throw abortError(signal);
    const bytes = ArrayBuffer.isView(chunk) ? chunk : Buffer.from(chunk, codec);
    await asPromise(fs.writeFile, fd, bytes, { signal });
  }
  if (flush) await asPromise(fs.fsync, fd);
}
for (const op of ['readFile', 'writeFile', 'appendFile']) {
  promises[op] = async (file, ...args) => {
    if (file instanceof FileHandle) return file[op](...args);
    if (op !== 'readFile' && iterableData(args[0])) {
      const opts = options(args[1]);
      if (opts.signal?.aborted) throw abortError(opts.signal);
      const handle = await promises.open(file, opts.flag ?? (op === 'appendFile' ? 'a' : 'w'), opts.mode);
      try { await handle[op](...args); }
      finally { await handle.close(); }
      return;
    }
    return asPromise(fs[op], pathOf(file), ...args);
  };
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
define('rm', function* (p, opts = {}) {
  const root = pathOf(p);
  const limit = integer(opts.maxRetries ?? 0, 'maxRetries');
  const wait = integer(opts.retryDelay ?? 100, 'retryDelay');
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
fs.mkdtempDisposableSync = (...args) => {
  const path = fs.mkdtempSync(...args);
  const remove = () => fs.rmSync(path, { recursive: true });
  const result = { path, remove };
  if (Symbol.dispose) result[Symbol.dispose] = remove;
  return result;
};
promises.mkdtempDisposable = async (...args) => {
  const path = await promises.mkdtemp(...args);
  const remove = () => promises.rm(path, { recursive: true });
  const result = { path, remove };
  if (Symbol.asyncDispose) result[Symbol.asyncDispose] = remove;
  return result;
};

// A pending libuv read or write must finish before close. Otherwise a reused
// fd could receive the old operation. Only the host completion resumes I/O.
const { Readable, Writable } = R.builtins.stream;
const streamState = Symbol('fs.stream');
function initializeStream(stream, file, opts, reading) {
  const handle = opts.fd instanceof FileHandle ? opts.fd : null;
  const fd = handle ? handle.fd : opts.fd;
  const api = opts.fs || fs;
  const start = opts.start === undefined ? undefined :
    integer(opts.start, 'start', 0, Number.MAX_SAFE_INTEGER);
  const end = opts.end == null || opts.end === Infinity ? Infinity :
    integer(opts.end, 'end', 0, Number.MAX_SAFE_INTEGER);
  if (reading && start !== undefined && start > end) {
    throw coded(new RangeError('start must be <= end'), 'ERR_OUT_OF_RANGE');
  }
  if (fd == null && typeof api.open !== 'function') throw invalid('options.fs.open', 'a function');
  if (opts.autoClose !== false && typeof api.close !== 'function') throw invalid('options.fs.close', 'a function');
  if (reading && typeof api.read !== 'function') throw invalid('options.fs.read', 'a function');
  if (!reading && typeof api.write !== 'function' && typeof api.writev !== 'function') {
    throw invalid('options.fs.write', 'a function');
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
function constructFile(done) {
  if (this.fd != null) return done();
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
  if (!state || this.fd == null) return done(error);
  const release = () => {
    const fd = this.fd;
    this.fd = null;
    const close = flushError => {
      const finish = closeError => done(error || flushError || closeError);
      if (state.handle) state.handle.close().then(() => finish(), finish);
      else state.api.close(fd, finish);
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
    autoClose: { get() { return this[side].autoDestroy; },
                 set(value) { this[side].autoDestroy = !!value; } }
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
  initializeStream(this, path, opts, true);
  Readable.call(this, {
    ...opts,
    highWaterMark: opts.highWaterMark ?? 64 * 1024,
    autoDestroy: opts.autoClose !== false
  });
}
streamPrototype(ReadStream, Readable, '_readableState');
ReadStream.prototype._read = function (size) {
  const state = this[streamState];
  const count = F.readSize(this.pos ?? this.bytesRead, this.end, Math.max(1, size));
  if (!count) return this.push(null);
  const buffer = Buffer.allocUnsafe(count);
  state.active = true;
  state.api.read(this.fd, buffer, 0, count, this.pos, (err, n, data) => {
    state.active = false;
    if (this.destroyed) {
      state.release?.();
      return;
    }
    if (err) return this.destroy(err);
    if (!n) return this.push(null);
    this.bytesRead += n;
    if (this.pos !== undefined) this.pos += n;
    const payload = data || buffer;
    this.push(n === payload.length ? payload : payload.subarray(0, n));
  });
};
ReadStream.prototype.close = function (cb) {
  if (typeof cb === 'function') R.builtins.stream.finished(this, cb);
  this.destroy();
};

function WriteStream(path, value) {
  if (!(this instanceof WriteStream)) return new WriteStream(path, value);
  const opts = options(value);
  initializeStream(this, path, opts, false);
  Writable.call(this, {
    ...opts,
    defaultEncoding: opts.encoding || 'utf8',
    decodeStrings: true,
    autoDestroy: opts.autoClose !== false
  });
}
streamPrototype(WriteStream, Writable, '_writableState');
WriteStream.prototype._write = function (chunk, codec, done) {
  const state = this[streamState];
  const task = F.transfer(false, false, chunk.length, false);
  state.active = true;
  const next = (error, written = 0) => {
    this.bytesWritten += written;
    if (this.pos !== undefined) this.pos += written;
    const action = F.step(task, written, !!error, false);
    if (action === 'write' && !this.destroyed) {
      const offset = F.position(task);
      const payload = chunk.subarray(offset, offset + F.amount(task));
      if (state.api.write) state.api.write(this.fd, payload, 0, payload.length, this.pos, next);
      else state.api.writev(this.fd, [payload], this.pos, next);
      return;
    }
    if (action === 'noProgress') error = coded(new Error('Write made no progress'), 'EIO');
    state.active = false;
    done(error);
    state.release?.();
  };
  next();
};
WriteStream.prototype._writev = function (entries, done) {
  this._write(Buffer.concat(entries.map(item => item.chunk)), 'buffer', done);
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
const watchControl = (id, state) => H.fsWatchControl(id, state < 0 ? null : state > 0);

class FSWatcher extends R.builtins.events {
  #handles;
  #codec;
  #recursive;
  #signal;
  #abort;
  constructor(file, opts) {
    super();
    this.#handles = W.create(opts.persistent !== false, watchControl);
    this.#codec = opts.codec;
    this.#recursive = !!opts.recursive;
    try {
      this.#track(file, Buffer.alloc(0));
      if (opts.signal) {
        this.#signal = opts.signal;
        this.#abort = () => this.close();
        if (opts.signal.aborted) process.nextTick(this.#abort);
        else opts.signal.addEventListener('abort', this.#abort, { once: true });
      }
    } catch (err) {
      W.close(this.#handles);
      throw err;
    }
  }
  #track(path, relative) {
    // Latin-1 is a reversible map of path bytes, even for non-UTF-8 names.
    const key = relative.toString('latin1');
    const id = H.fsWatch(path, (err, mask, raw) => {
      if (!W.owns(this.#handles, key, id)) return;
      if (err) return this.#fail(err);
      const name = !raw ? null : relative.length ? join(relative, raw) : raw;
      if (this.#recursive && name && mask & 1) {
        try {
          W.detach(this.#handles, Buffer.from(name).toString('latin1'));
          const child = join(path, raw);
          if (fs.lstatSync(child, { throwIfNoEntry: false })?.isDirectory()) {
            this.#track(child, Buffer.from(name));
          }
        } catch (error) {
          if (error.code !== 'ENOENT') return this.#fail(error);
        }
      }
      this.emit('change', mask & 1 ? 'rename' : 'change', name && decode(name, this.#codec));
    }, 0);
    W.attach(this.#handles, key, id);
    if (!this.#recursive || !fs.lstatSync(path).isDirectory()) return;
    const children = fs.readdirSync(path, { withFileTypes: true, encoding: 'buffer' });
    for (const child of children) {
      if (!child.isDirectory()) continue;
      try {
        this.#track(join(path, child.name), relative.length ? join(relative, child.name) : child.name);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
  }
  #fail(err) {
    this.close();
    this.emit('error', err);
  }
  ref() { W.ref(this.#handles, true); return this; }
  unref() { W.ref(this.#handles, false); return this; }
  close() {
    if (!W.close(this.#handles)) return;
    this.#signal?.removeEventListener('abort', this.#abort);
    process.nextTick(() => this.emit('close'));
  }
}
fs.watch = (p, value, listener) => {
  if (typeof value === 'function') { listener = value; value = undefined; }
  if (listener !== undefined) validateCallback(listener);
  const opts = nameOptions(value);
  if (opts.signal != null && typeof opts.signal.addEventListener !== 'function') {
    throw invalid('options.signal', 'an AbortSignal');
  }
  const watcher = new FSWatcher(pathOf(p), opts);
  if (listener) watcher.on('change', listener);
  return watcher;
};
promises.watch = async function* (p, value = {}) {
  const opts = options(value);
  const { signal, overflow = 'ignore', maxQueue = 2048 } = opts;
  if (signal?.aborted) throw abortError(signal);
  integer(maxQueue, 'options.maxQueue');
  if (overflow !== 'ignore' && overflow !== 'error') throw bad('options.overflow');
  const queue = W.backlog(maxQueue, overflow === 'error');
  let wake, failure, closed = false;
  function notify() { wake?.(); wake = undefined; }
  const watcher = fs.watch(p, opts, (eventType, filename) => {
    const status = W.enqueue(queue, { eventType, filename });
    if (status === 'error') {
      failure = coded(new Error('fs.watch queue overflow'), 'ERR_FS_WATCH_QUEUE_OVERFLOW');
      watcher.close();
    } else if (status === 'drop') process.emitWarning('fs.watch maxQueue exceeded');
    notify();
  });
  watcher.on('error', err => { failure = err; notify(); });
  watcher.on('close', () => { closed = true; notify(); });
  try {
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      const next = W.take(queue, null);
      if (next) yield next;
      else if (failure) throw failure;
      else if (closed) return;
      else await new Promise(resolve => { wake = resolve; });
    }
  } finally {
    watcher.close();
  }
};

const pollers = new Map();
class StatWatcher extends R.builtins.events {
  #handles;
  #path;
  constructor(file, opts) {
    super();
    this.#path = file;
    this.#handles = W.create(opts.persistent !== false, watchControl);
    const interval = integer(opts.interval ?? 5007, 'interval', 1, 0xffffffff);
    const id = H.fsWatch(file, (err, current, previous) => {
      if (!W.owns(this.#handles, '', id)) return;
      if (err) this.emit('error', err);
      else this.emit('change', new Stats(current), new Stats(previous));
    }, interval, opts.bigint === true);
    W.attach(this.#handles, '', id);
  }
  ref() { W.ref(this.#handles, true); return this; }
  unref() { W.ref(this.#handles, false); return this; }
  stop() {
    if (!W.close(this.#handles)) return;
    pollers.delete(this.#path);
    process.nextTick(() => this.emit('stop'));
  }
}
const pollPath = p => R.builtins.path.resolve(Buffer.from(pathOf(p)).toString());
fs.watchFile = (p, value, listener) => {
  if (typeof value === 'function') { listener = value; value = undefined; }
  validateCallback(listener);
  const path = pollPath(p);
  if (!pollers.has(path)) pollers.set(path, new StatWatcher(path, options(value)));
  const watcher = pollers.get(path);
  watcher.on('change', listener);
  return watcher;
};
fs.unwatchFile = (p, listener) => {
  const watcher = pollers.get(pollPath(p));
  if (!watcher) return;
  if (listener) watcher.removeListener('change', listener);
  else watcher.removeAllListeners('change');
  if (!watcher.listenerCount('change')) watcher.stop();
};

// uv_dir_t is an opaque native cursor. MoonBit orders concurrent read/close
// requests, including the choice to reject a synchronous call during a read.
const D = R.fsDirCore;
const directoryState = new WeakMap();
const dirSecret = Symbol('directory');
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
      const id = yield ['opendir', path];
      frames.push({ id, path, entries: [], index: 0 });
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
      return;
  }
  if (!synchronous) return run();
  try { return sync(task); }
  finally { D.finish(state.order); }
}
class Dir {
  constructor(key, id, path, opts) {
    if (key !== dirSecret) throw invalid('handle', 'an open directory');
    directoryState.set(this, { path, opts, order: D.create(), frames: [{ id, path, entries: [], index: 0 }] });
  }
  get path() { return dirState(this).path; }
  readSync() { return dirRun(this, false, true); }
  closeSync() { return dirRun(this, true, true); }
  read(cb) {
    if (cb === undefined) return asPromise(this.read.bind(this));
    return dirRun(this, false, false, validateCallback(cb));
  }
  close(cb) {
    if (cb === undefined) return asPromise(this.close.bind(this));
    return dirRun(this, true, false, validateCallback(cb));
  }
  [Symbol.asyncIterator]() {
    const directory = this;
    let finished = false;
    const end = () => ({ done: true, value: undefined });
    return {
      [Symbol.asyncIterator]() { return this; },
      async next() {
        if (finished) return end();
        let entry;
        try { entry = await directory.read(); }
        catch (error) {
          await this.return().catch(() => {});
          throw error;
        }
        if (entry == null) return this.return();
        return { done: false, value: entry };
      },
      return() {
        // Reserve close immediately on break, before any later read.
        if (finished) return Promise.resolve(end());
        finished = true;
        return directory.close().then(end);
      }
    };
  }
}
if (Symbol.dispose) Dir.prototype[Symbol.dispose] = Dir.prototype.closeSync;
if (Symbol.asyncDispose) Dir.prototype[Symbol.asyncDispose] = Dir.prototype.close;
fs.Dir = Dir;
define('opendir', function* (p, value) {
  const path = pathOf(p);
  const opts = nameOptions(value);
  const size = opts.bufferSize === undefined ? 32 :
    integer(opts.bufferSize, 'options.bufferSize', 1, 0xffffffff);
  opts.bufferSize = Math.min(size, 4096);
  const id = yield ['opendir', path];
  return new Dir(dirSecret, id, path, opts);
});

// File-backed blobs keep a path and an identity snapshot. Each materialization
// checks that the descriptor still names the same file before and after I/O.
function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}
function* blobSegment(path, snapshot, start, size) {
  function verify(raw) {
    const st = new Stats(raw);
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
  const bound = n => {
    n = Math.trunc(n) || 0;
    return n < 0 ? Math.max(0, size + n) : Math.min(n, size);
  };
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
          if (offset === size) controller.close();
        },
        cancel() { canceled = true; }
      });
    }
  }, sliced);
}
fs.openAsBlobSync = (file, opts = {}) => {
  const path = pathOf(file);
  if (!opts || typeof opts !== 'object') throw invalid('options', 'of type object');
  const { type = '' } = opts;
  if (typeof type !== 'string') throw invalid('options.type', 'of type string');
  const snapshot = fs.statSync(path, { bigint: true });
  const source = typeof path === 'string' ? path : Buffer.from(path);
  return fileBlob(source, snapshot, 0, Number(snapshot.size), type, false);
};
fs.openAsBlob = async (...args) => fs.openAsBlobSync(...args);

const tree = R.fsTreeCore;
const posix = R.builtins.path.posix;
function printablePath(path) {
  return typeof path === 'string' ? path : Buffer.from(path).toString();
}
function parentPath(path) {
  if (typeof path === 'string') return posix.dirname(path);
  return Buffer.from(posix.dirname(Buffer.from(path).toString('latin1')), 'latin1');
}
function copyError(reason, source, destination, synchronous) {
  const src = printablePath(source);
  const dest = printablePath(destination);
  const descriptions = {
    same: ['EINVAL', 22, 'Invalid src or dest', 'src and dest cannot be the same', 'EINVAL'],
    descendant: ['EINVAL', 22, 'Invalid src or dest',
      'cannot copy ' + src + ' to a subdirectory of self ' + dest, 'EINVAL'],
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
    };
    return coded(new Error(details[reason] || message[0].toUpperCase() + message.slice(1)), name);
  }
  const path = reason === 'isDirectory' ? src : dest;
  const info = { message, path, syscall: 'cp', errno, code };
  return Object.assign(coded(new Error(label + ': cp returned ' + code + ' (' + message + ') ' + path), name),
    { name: 'SystemError', info, errno, syscall: 'cp', path });
}
function* maybeStat(path, follow) {
  try { return new Stats(yield [follow ? 'stat' : 'lstat', path, true]); }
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
function* copyTree(source, destination, opts = {}, synchronous) {
  if (!opts || typeof opts !== 'object') throw invalid('options', 'an object');
  for (const key of ['dereference', 'errorOnExist', 'force', 'preserveTimestamps',
                    'recursive', 'verbatimSymlinks']) {
    if (opts[key] !== undefined && typeof opts[key] !== 'boolean') {
      throw invalid('options.' + key, 'of type boolean');
    }
  }
  const {
    dereference = false, errorOnExist = false, force = true, preserveTimestamps = false,
    recursive = false, verbatimSymlinks = false, filter, mode = 0,
  } = opts;
  if (filter !== undefined && typeof filter !== 'function') throw invalid('options.filter', 'a function');
  integer(mode, 'mode', 0, 7);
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
      if (item.permissions !== undefined) yield ['chmod', to, item.permissions];
      continue;
    }
    if (filter && !(yield ['predicate', filter, from, to])) continue;
    const input = new Stats(yield [dereference ? 'stat' : 'lstat', from, true]);
    const output = yield* maybeStat(to, dereference);
    const ownType = F.fileType(Number(input.mode));
    const otherType = output ? F.fileType(Number(output.mode)) : 0;
    const id = input.dev + ':' + input.ino;
    const same = !!output && sameFile(input, output);
    let inside = active.has(id);
    if (!same && !inside && root && input.isDirectory()) {
      inside = tree.descendant(posix.resolve(printablePath(from)), posix.resolve(printablePath(to))) ||
        (yield* includesParent(input, to));
    }
    const action = tree.step(ownType, otherType, same, inside, recursive, force, errorOnExist);
    if (action === 'skip') continue;
    if (!['mkdir', 'merge', 'copy', 'symlink'].includes(action)) {
      throw copyError(action, from, to, synchronous);
    }
    if (root && !output) yield* makeDirectory(parentPath(to), { recursive: true });
    const permissions = Number(input.mode & 0o7777n);
    if (action === 'mkdir' || action === 'merge') {
      if (action === 'mkdir') yield ['mkdir', to, permissions | 0o700];
      active.add(id);
      stack.push({ leaving: id, to, permissions: action === 'mkdir' ? permissions : undefined });
      const names = yield ['scandir', from, true];
      for (let i = names.length - 2; i >= 0; i -= 2) {
        const raw = Buffer.from(names[i]);
        const decoded = raw.toString();
        const name = Buffer.from(decoded).equals(raw) ? decoded : raw;
        stack.push({ from: join(from, name), to: join(to, name) });
      }
      continue;
    }
    if (action === 'symlink') {
      let target = yield ['readlink', from, true];
      if (!verbatimSymlinks && target[0] !== 47) {
        const base = parentPath(from);
        const absolute = posix.resolve(Buffer.from(base).toString('latin1'), Buffer.from(target).toString('latin1'));
        target = Buffer.from(absolute, 'latin1');
      }
      if (output) yield ['unlink', to];
      yield ['symlink', target, to, 0];
    } else {
      if (output) yield ['unlink', to];
      yield ['copyfile', from, to, mode];
      if (preserveTimestamps) {
        const current = new Stats(yield ['stat', from]);
        yield ['utime', to, current.atimeMs / 1000, current.mtimeMs / 1000];
      }
      yield ['chmod', to, permissions];
    }
  }
}
fs.cpSync = (src, dest, opts) => sync(copyTree(src, dest, opts, true));
fs.cp = (src, dest, opts, callback) => {
  if (typeof opts === 'function') { callback = opts; opts = undefined; }
  submit(copyTree(src, dest, opts, false), callback);
};
promises.cp = (...args) => asPromise(fs.cp, ...args);
