// Compression state lives in the host. MoonBit determines framing, continuation,
// and completion. This adapter connects those transitions to Transform and to
// the callback and synchronous convenience methods.
const Z = R.zlibCore;
const { Transform } = R.builtins.stream;
const constants = Object.freeze(Object.assign(H.zlibConstants, {
  Z_MIN_WINDOWBITS: 8, Z_MAX_WINDOWBITS: 15, Z_DEFAULT_WINDOWBITS: 15,
  Z_MIN_CHUNK: 64, Z_MAX_CHUNK: Infinity, Z_DEFAULT_CHUNK: 16384,
  Z_MIN_MEMLEVEL: 1, Z_MAX_MEMLEVEL: 9, Z_DEFAULT_MEMLEVEL: 8,
  Z_MIN_LEVEL: -1, Z_MAX_LEVEL: 9, Z_DEFAULT_LEVEL: -1,
}));
Object.assign(process.versions, H.zlibVersions);
const codes = {};
for (const code of ['Z_OK', 'Z_STREAM_END', 'Z_NEED_DICT', 'Z_ERRNO', 'Z_STREAM_ERROR',
                    'Z_DATA_ERROR', 'Z_MEM_ERROR', 'Z_BUF_ERROR', 'Z_VERSION_ERROR']) {
  codes[code] = constants[code];
  codes[constants[code]] = code;
}
const zlib = { crc32, crc32c };
for (const key of Object.keys(constants)) {
  if (!key.startsWith('BROTLI_')) Object.defineProperty(zlib, key, { value: constants[key] });
}

function error(Type, code, message) {
  return Object.assign(new Type(message), { code });
}
function invalid(name, expected, value) {
  const label = name.startsWith('options.') ? 'property' : 'argument';
  return error(TypeError, 'ERR_INVALID_ARG_TYPE',
    'The "' + name + '" ' + label + ' must be ' + expected + '. Received ' + R.received(value));
}
function range(name, value, min, max) {
  throw error(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "' + name +
    '" is out of range. It must be >= ' + min + (max === Infinity ? '' : ' and <= ' + max) +
    '. Received ' + value);
}
function numeric(name, value, min, max, fallback) {
  if (value === undefined || Number.isNaN(value)) return fallback;
  if (typeof value !== 'number') throw invalid(name, 'of type number', value);
  if (!Number.isFinite(value)) {
    throw error(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "' + name +
      '" is out of range. It must be a finite number. Received ' + value);
  }
  if (value < min || value > max) range(name, value, min, max);
  return Math.trunc(value);
}
const actualSize = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype), 'byteLength').get;
function input(value, name = 'buffer') {
  if (ArrayBuffer.isView(value)) {
    if (value instanceof Uint8Array && value.byteLength > actualSize.call(value)) {
      throw error(RangeError, 'ERR_OUT_OF_RANGE', 'input buffer is out of bounds');
    }
    return value instanceof Uint8Array ? value :
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === 'string' && name !== 'options.dictionary') return Buffer.from(value);
  if (name !== 'data' && value instanceof ArrayBuffer) return new Uint8Array(value);
  const expected = name === 'options.dictionary'
    ? 'an instance of Buffer, TypedArray, DataView, or ArrayBuffer'
    : 'of type string or an instance of Buffer, TypedArray, ' +
      (name === 'buffer' ? 'DataView, or ArrayBuffer' : 'or DataView');
  throw invalid(name, expected, value);
}
function buffer(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
function seed(value) {
  if (typeof value !== 'number') throw invalid('value', 'of type number', value);
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) range('value', value, 0, 0xffffffff);
  return value;
}
function crc32(data, value = 0) { return H.zlibCrc32(input(data, 'data'), seed(value)); }
function crc32c(data, value = 0) { return Z.crc32c(input(data, 'data'), seed(value)) >>> 0; }

function codecOptions(mode, opts, iterable = false) {
  const parameters = [];
  let bits = 15, level = -1, mem = 8, strategy = 0, dictionary = null, pledged = -1;
  if (opts.dictionary !== undefined) dictionary = input(opts.dictionary, 'options.dictionary');
  if (mode < 8) {
    const value = opts.windowBits;
    const auto = !iterable && Z.validWindow(mode, 0) && (value == null || value === 0);
    bits = auto ? 0 : numeric('options.windowBits', value, mode === constants.GZIP ? 9 : 8, 15, 15);
    level = numeric('options.level', opts.level, -1, 9, iterable ? 4 : -1);
    mem = numeric('options.memLevel', opts.memLevel, 1, 9, iterable ? 9 : 8);
    strategy = numeric('options.strategy', opts.strategy, 0, 4, 0);
  } else {
    const brotli = mode < 10;
    const maximum = brotli ? constants.BROTLI_PARAM_NDIRECT : constants.ZSTD_c_overlapLog;
    const seen = new Set();
    const params = iterable && mode === constants.BROTLI_ENCODE ?
      { [constants.BROTLI_PARAM_QUALITY]: 6, [constants.BROTLI_PARAM_LGWIN]: 20, ...opts.params } :
      opts.params;
    for (const [key, value] of Object.entries(params || {})) {
      const id = Number(key);
      if (!Number.isInteger(id) || id < 0 || id > maximum || seen.has(id)) {
        throw error(RangeError, brotli ? 'ERR_BROTLI_INVALID_PARAM' : 'ERR_ZSTD_INVALID_PARAM',
          key + ' is not a valid ' + (brotli ? 'Brotli' : 'zstd') + ' parameter');
      }
      if (typeof value !== 'number' && typeof value !== 'boolean') {
        throw invalid('options.params[key]', 'of type number', value);
      }
      seen.add(id);
      parameters.push(id, Number(value));
    }
    if (mode === constants.ZSTD_COMPRESS) {
      if (typeof opts.pledgedSrcSize === 'number' && !Number.isSafeInteger(opts.pledgedSrcSize)) {
        range('options.pledgedSrcSize', opts.pledgedSrcSize, 0, Number.MAX_SAFE_INTEGER);
      }
      pledged = numeric('options.pledgedSrcSize', opts.pledgedSrcSize, 0, Number.MAX_SAFE_INTEGER, -1);
    }
  }
  return [mode, Z.window(mode, bits), level, mem, strategy, dictionary, pledged, ...parameters];
}

const settings = Symbol('codec.options');
const resumeRead = Symbol('codec.resumeRead');
const frame = Symbol('codec.frame');
const collecting = Symbol('codec.collecting');
const flushKinds = new WeakMap();
function open(codec) {
  const handle = H.zlibOpen(...codec[settings], codec._rejectGarbageAfterEnd);
  // A synchronous consumer may retain a handle across _processChunk calls
  // by overriding close and restoring the handle for the following chunk.
  Object.defineProperties(handle, {
    reset: { value() { codec.reset(); }, writable: true, configurable: true },
    close: { value() { H.zlibClose(this); }, writable: true, configurable: true },
  });
  return handle;
}
function Codec(name, opts) {
  opts = opts || {};
  const mode = Z.codec(name);
  const args = codecOptions(mode, opts);
  this._chunkSize = numeric('options.chunkSize', opts.chunkSize, 64, Infinity, 16384);
  this._outOffset = 0;
  this._defaultFlushFlag = numeric('options.flush', opts.flush, 0, Z.maxFlush(mode), 0);
  this._finishFlushFlag = numeric('options.finishFlush', opts.finishFlush, 0, Z.maxFlush(mode), Z.finish(mode));
  this._defaultFullFlushFlag = Z.full(mode);
  this._maxOutputLength = numeric('options.maxOutputLength', opts.maxOutputLength,
    1, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  if (opts.rejectGarbageAfterEnd !== undefined && typeof opts.rejectGarbageAfterEnd !== 'boolean') {
    throw invalid('options.rejectGarbageAfterEnd', 'of type boolean', opts.rejectGarbageAfterEnd);
  }
  this._rejectGarbageAfterEnd = !!opts.rejectGarbageAfterEnd;
  this._info = !!opts.info;
  this._mode = mode;
  this._level = args[2];
  this._strategy = args[4];
  this.bytesWritten = 0;
  this[settings] = args;
  this[frame] = Z.frame(mode);
  Transform.call(this, {
    ...opts, objectMode: false, writableObjectMode: false, readableObjectMode: false,
    decodeStrings: true, transform: undefined, flush: undefined, final: undefined,
  });
  this._handle = open(this);
}
function inherit(child, base) {
  Object.setPrototypeOf(child, base);
  Object.setPrototypeOf(child.prototype, base.prototype);
}
inherit(Codec, Transform);
Object.defineProperty(Codec.prototype, '_closed', { get() { return this._handle === null; } });
function close(codec) {
  if (codec._handle) {
    codec._handle.close();
    codec._handle = null;
  }
}
function ensureOpen(codec) {
  if (!codec._handle) throw error(Error, 'ERR_INTERNAL_ASSERTION', 'zlib binding closed');
}
Codec.prototype.reset = function reset() {
  ensureOpen(this);
  const status = Z.reset(this[frame]);
  if (status === 'busy') throw new Error('Cannot reset zlib stream while a write is in progress');
  if (status !== 'reset') {
    const message = status === 'gzip'
      ? 'Cannot reset a gzip stream with an incomplete member; end the stream or start a new gzip compressor'
      : 'Cannot reset a zstd stream with an incomplete frame; end the frame or discard the output produced so far';
    this.destroy(error(Error, 'ERR_ZLIB_INCOMPLETE_FRAME', message));
    return;
  }
  const fresh = open(this);
  close(this);
  this._handle = fresh;
};
Codec.prototype.close = function closeStream(callback) {
  if (callback) {
    if (this.closed) process.nextTick(callback);
    else this.once('close', callback);
  }
  this.destroy();
};
Codec.prototype._destroy = function _destroy(err, done) {
  close(this);
  const resume = this[resumeRead];
  this[resumeRead] = undefined;
  if (resume) resume();
  done(err);
};
Codec.prototype.flush = function flush(kind, callback) {
  if (typeof kind === 'function') { callback = kind; kind = undefined; }
  kind = numeric('kind', kind, 0, Z.maxFlush(this._mode), this._defaultFullFlushFlag);
  if (this.writableFinished) {
    if (callback) process.nextTick(callback);
  } else if (this.writableEnded) {
    if (callback) this.once('end', callback);
  } else {
    // Empty marker chunks travel through the same queue as data writes.
    const marker = Buffer.alloc(0);
    flushKinds.set(marker, kind);
    this.write(marker, callback);
  }
};
function params(level, strategy, callback) {
  level = numeric('level', level, -1, 9, this._level);
  strategy = numeric('strategy', strategy, 0, 4, this._strategy);
  if (level === this._level && strategy === this._strategy) {
    if (callback) process.nextTick(callback);
    return;
  }
  this.flush(constants.Z_SYNC_FLUSH, err => {
    if (err || this.destroyed) {
      if (callback) callback(err || error(Error, 'ERR_STREAM_DESTROYED',
        'Cannot call params after a stream was destroyed'));
      return;
    }
    let bytes;
    try { bytes = H.zlibParams(this._handle, level, strategy); }
    catch (cause) { this.destroy(cause); return; }
    this[settings][2] = this._level = level;
    this[settings][4] = this._strategy = strategy;
    if (bytes.length) this.push(buffer(bytes));
    if (callback) callback();
  });
}
function transition(codec, pump, result) {
  codec.bytesWritten += result.consumed;
  const action = Z.advance(pump, result.bytes.length, result.remaining,
    result.ended, result.more, result.chain);
  switch (action) {
    case 'junk':
      throw error(TypeError, 'ERR_TRAILING_JUNK_AFTER_STREAM_END',
        'Trailing junk found after the end of the compressed stream');
    case 'limit':
      throw error(RangeError, 'ERR_BUFFER_TOO_LARGE',
        'Cannot create a Buffer larger than ' + codec._maxOutputLength + ' bytes');
    case 'incomplete':
      throw Object.assign(error(Error, 'Z_BUF_ERROR', 'unexpected end of file'), { errno: -5 });
    default: return action;
  }
}
// Both public entry points share parameter validation and native framing.
// An iterator allocates one handle per consumption, without a Transform.
R.zlibIterOpen = (name, opts) => {
  const mode = Z.codec(name);
  const width = numeric('options.chunkSize', opts.chunkSize, 64, Infinity, 65536);
  if (mode >= 8 && opts.params !== undefined &&
      (opts.params === null || typeof opts.params !== 'object')) {
    throw invalid('options.params', 'an object', opts.params);
  }
  const handle = H.zlibOpen(...codecOptions(mode, opts, true), false);
  return { mode, width: Math.min(width, 1024 * 1024), handle, bytesWritten: 0 };
};
R.zlibIterResult = transition;
// Each step owns at most one bounded output buffer. A null input continues the
// previous native snapshot. JS buffers can be changed or detached between steps.
function syncChunk(codec, data, flush) {
  ensureOpen(codec);
  const pump = Z.pump(codec._mode, flush, codec._maxOutputLength, codec._rejectGarbageAfterEnd);
  const chunks = [];
  Z.start(codec[frame]);
  try {
    for (;;) {
      R.traceSyncIO?.();
      const result = H.zlibStep(codec._handle, data, flush, Math.min(codec._chunkSize, 1024 * 1024));
      Z.complete(codec[frame], result.bytes.length, result.ended);
      const action = transition(codec, pump, result);
      if (result.bytes.length) chunks.push(buffer(result.bytes));
      if (action !== 'again') break;
      data = null;
      Z.start(codec[frame]);
    }
  } catch (err) {
    Z.complete(codec[frame], 0, false);
    // Codec failures enter the binding's error callback even for sync calls.
    // Option, output-limit and trailing-data errors are raised directly.
    if (err.errno !== undefined && R.zlibSyncError) {
      throw R.zlibSyncError(codec._handle, () => err);
    }
    throw err;
  } finally { close(codec); }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}
function asyncChunk(codec, data, flush, done) {
  const owner = codec._handle;
  const pump = Z.pump(codec._mode, flush, Infinity, codec._rejectGarbageAfterEnd);
  let size = Math.min(codec._chunkSize, 1024 * 1024);
  function next() {
    if (!owner || owner !== codec._handle || codec.destroyed) return done();
    Z.start(codec[frame]);
    try { H.zlibStep(owner, data, flush, size, after); }
    catch (err) { Z.complete(codec[frame], 0, false); done(err); }
    data = null;
  }
  function after(err, result) {
    Z.complete(codec[frame], result?.bytes.length ?? 0, result?.ended ?? false);
    if (owner !== codec._handle || codec.destroyed) return done();
    // A native codec failure is terminal. Acknowledge neither this write
    // nor queued writes as completed before the error and close events.
    if (err) return codec.destroy(err);
    let action;
    try { action = transition(codec, pump, result); }
    catch (cause) { return done(cause); }
    const ready = !result.bytes.length || codec.push(buffer(result.bytes));
    if (action === 'again') {
      size = Z.nextCapacity(size, !!codec[collecting]);
      if (ready || codec.destroyed) next();
      else codec[resumeRead] = next;
    } else {
      if (action === 'trailing') codec.push(null);
      done();
    }
  }
  next();
}
Codec.prototype._read = function _read(size) {
  const resume = this[resumeRead];
  if (resume) {
    this[resumeRead] = undefined;
    resume();
  } else Transform.prototype._read.call(this, size);
};
Codec.prototype._transform = function _transform(chunk, encoding, done) {
  const flush = this[collecting] ? this._finishFlushFlag : Z.outputFlush(
    flushKinds.get(chunk) ?? this._defaultFlushFlag, this._finishFlushFlag,
    this.writableEnded, this.writableLength - chunk.byteLength);
  asyncChunk(this, chunk, flush, done);
};
// Writable completion starts the independent, asynchronous readable flush
// from Transform's prefinish listener.
Codec.prototype._final = function _final(done) { done(); };
Codec.prototype._flush = function _flush(done) {
  if (this[collecting]) return done();
  this._transform(Buffer.alloc(0), '', done);
};
Codec.prototype._processChunk = function _processChunk(chunk, kind, callback) {
  if (this._outOffset < 0 || this._outOffset > this._chunkSize) {
    throw error(RangeError, 'ERR_OUT_OF_RANGE', 'output buffer is out of bounds');
  }
  const bytes = input(chunk);
  if (typeof callback === 'function') return asyncChunk(this, bytes, kind, callback);
  return syncChunk(this, bytes, kind);
};
function collect(codec, data, callback) {
  // The complete input is known. Send the end flag with its sole write,
  // unless the caller requested a separate non-default flush operation.
  codec[collecting] = codec._defaultFlushFlag === 0;
  const chunks = [];
  let total = 0;
  function finish(err) {
    codec.removeListener('end', finish);
    codec.removeListener('error', finish);
    codec.destroy();
    if (err) return callback(err);
    const output = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    callback(null, codec._info ? { buffer: output, engine: codec } : output);
  }
  codec.on('error', finish);
  codec.on('end', finish);
  codec.on('data', value => {
    total += value.length;
    if (total > codec._maxOutputLength) {
      codec.destroy(error(RangeError, 'ERR_BUFFER_TOO_LARGE',
        'Cannot create a Buffer larger than ' + codec._maxOutputLength + ' bytes'));
    } else chunks.push(value);
  });
  codec.end(data);
}

const types = [
  'Deflate', 'Inflate', 'Gzip', 'Gunzip', 'DeflateRaw', 'InflateRaw', 'Unzip',
  'BrotliCompress', 'BrotliDecompress', 'ZstdCompress', 'ZstdDecompress',
];
let warnedConstructor = false;
for (const name of types) {
  function Type(opts) {
    if (!(this instanceof Type)) {
      if (name.startsWith('Zstd')) throw new TypeError("Class constructor " + name + " cannot be invoked without 'new'");
      if (!warnedConstructor && !process.noDeprecation) {
        warnedConstructor = true;
        process.emitWarning("Instantiating " + name + " without the 'new' keyword has been deprecated.",
          'DeprecationWarning', 'DEP0184');
      }
      return new Type(opts);
    }
    Codec.call(this, name, opts);
  }
  inherit(Type, Codec);
  Object.defineProperty(Type, 'name', { value: name });
  if (!name.startsWith('Zstd')) Type.prototype.params = params;
  zlib[name] = Type;
  const factory = 'create' + name;
  zlib[factory] = { [factory]: opts => new Type(opts) }[factory];
  const method = name[0].toLowerCase() + name.slice(1);
  zlib[method + 'Sync'] = function syncBufferWrapper(data, opts) {
    const bytes = input(data);
    const engine = new Type(opts);
    const result = syncChunk(engine, bytes, engine._finishFlushFlag);
    return engine._info ? { buffer: result, engine } : result;
  };
  zlib[method] = function asyncBufferWrapper(data, opts, callback) {
    if (typeof opts === 'function') { callback = opts; opts = undefined; }
    if (typeof callback !== 'function') throw invalid('callback', 'of type function', callback);
    const bytes = data == null ? Buffer.alloc(0) : typeof data === 'string'
      ? Buffer.from(data, opts?.defaultEncoding) : input(data, 'chunk');
    if (name === 'ZstdCompress' && opts?.pledgedSrcSize === undefined) {
      opts = { ...opts, pledgedSrcSize: bytes.byteLength };
    }
    collect(new Type(opts), bytes, callback);
  };
}
Object.defineProperties(zlib, {
  constants: { value: constants, enumerable: true },
  codes: { value: Object.freeze(codes), enumerable: true },
});
R.builtins.zlib = zlib;
