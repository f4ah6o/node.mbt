const {Transform} = R.builtins.stream;
const core = R.crypto;
const states = new WeakMap();
const initCopy = Symbol('copy');
function invalid(name) {
  throw Object.assign(new TypeError('Invalid ' + name), { code:'ERR_INVALID_ARG_TYPE' });
}
function bounds(name, n, max = 2147483647, min = 0) {
  if (typeof n !== 'number') invalid(name);
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw Object.assign(new RangeError('Value out of range for ' + name), { code:'ERR_OUT_OF_RANGE' });
  return n;
}
function view(value) {
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer))
    return new Uint8Array(value);
  invalid('buffer');
}
function raw(data) {
  const array = view(data);
  if (array.buffer instanceof ArrayBuffer && array.byteOffset === 0 && array.byteLength === array.buffer.byteLength)
    return array.buffer;
  return array.slice().buffer;
}
function input(value, encoding) {
  return raw(typeof value === 'string' ? Buffer.from(value, encoding) : value);
}
function output(value, encoding) {
  const bytes = Buffer.from(value);
  return encoding && encoding !== 'buffer' ? bytes.toString(encoding) : bytes;
}
function digestName(name) {
  if (typeof name !== 'string') invalid('algorithm');
  if (name.includes('\0') || name.toLowerCase() === 'null') throw new Error('Digest method not supported');
  return name;
}
function lengthOption(options) {
  return options?.outputLength == null ? -1 : bounds('outputLength', options.outputLength);
}
function attach(owner, handle, hmac, length) {
  if (length >= 0) H.digestStep(handle, 3, length);
  states.set(owner, {handle, state:core.state(hmac), length});
}
function action(owner, finish) {
  const record = states.get(owner);
  if (!record) invalid('receiver');
  const status = core.action(record.state, finish);
  if (status === 'empty') return null;
  if (status !== 'ok') throw Object.assign(new Error('Digest already called'), {code:status});
  return record;
}
class Digest extends Transform {
  update(data, encoding) {
    const {handle} = action(this, false);
    if (typeof data !== 'string' && !ArrayBuffer.isView(data)) invalid('data');
    H.digestStep(handle, 0, input(data, encoding));
    return this;
  }
  digest(encoding) {
    const record = action(this, true);
    return output(record ? H.digestStep(record.handle, 1, record.length) : new ArrayBuffer(0), encoding);
  }
  _transform(chunk, encoding, done) {
    try { this.update(chunk, encoding); } catch (error) { return done(error); }
    done();
  }
  _flush(done) {
    let result;
    try { result = this.digest(); } catch (error) { return done(error); }
    done(null, result);
  }
}
class Hash extends Digest {
  constructor(name, options, copy) {
    super(options);
    const handle = name === initCopy ? copy : H.digestBegin(digestName(name), null);
    attach(this, handle, false, lengthOption(options));
  }
  copy(options) {
    const {handle} = action(this, false);
    return new Hash(initCopy, options, H.digestStep(handle, 2, 0));
  }
}
class Hmac extends Digest {
  constructor(name, key, options) {
    super(options);
    const data = input(key, options?.encoding);
    let handle;
    try { handle = H.digestBegin(digestName(name), data); }
    catch (e) {
      if (typeof name !== 'string') throw e;
      throw Object.assign(new TypeError('Invalid digest: ' + name), {code:'ERR_CRYPTO_INVALID_DIGEST'});
    }
    attach(this, handle, true, -1);
  }
}
function createHash(name, opts) { return new Hash(name, opts); }
function createHmac(name, key, options) { return new Hmac(name, key, options); }
function hash(name, data, options) {
  const encoding = typeof options === 'string' ? options : options?.outputEncoding ?? 'hex';
  return createHash(name, options).update(data).digest(encoding);
}
function timingSafeEqual(left, right) {
  const a = raw(left), b = raw(right);
  if (a.byteLength !== b.byteLength) {
    throw Object.assign(new RangeError('Input buffers must have the same byte length'),
      {code:'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH'});
  }
  return H.timingSafeEqual(a, b);
}
function getHashes() {
  return Array.from(new Set(H.hashNames().map(s => s.toLowerCase()))).sort();
}
function fill(buffer, offset = 0, size) {
  const target = view(buffer);
  const width = buffer.BYTES_PER_ELEMENT || 1;
  bounds('offset', offset, target.length / width);
  if (size === undefined) size = target.length / width - offset;
  bounds('size', size, target.length / width - offset);
  if (offset === 0 && size * width === target.length && target.byteOffset === 0 &&
      target.length === target.buffer.byteLength && target.buffer instanceof ArrayBuffer) {
    H.randomBytes(target.buffer);
  } else {
    const bytes = new Uint8Array(size * width);
    H.randomBytes(bytes.buffer);
    target.set(bytes, offset * width);
  }
  return buffer;
}
function later(fn, callback) {
  if (typeof callback !== 'function') invalid('callback');
  setImmediate(() => {
    let result;
    try { result = fn(); } catch (error) { callback(error); return; }
    callback(null, result);
  });
}
function randomFill(buffer, offset, size, callback) {
  if (typeof offset === 'function') { callback = offset; offset = size = undefined; }
  else if (typeof size === 'function') { callback = size; size = undefined; }
  const bytes = view(buffer);
  const width = buffer.BYTES_PER_ELEMENT || 1;
  bounds('offset', offset ?? 0, bytes.length / width);
  if (size !== undefined) bounds('size', size, bytes.length / width - (offset ?? 0));
  return later(() => fill(buffer, offset, size), callback);
}
function randomBytes(size, callback) {
  const buffer = Buffer.alloc(bounds('size', size));
  if (callback === undefined) return fill(buffer);
  return randomFill(buffer, callback);
}
function randomInt(min, max, callback) {
  if (max === undefined || typeof max === 'function') { callback = max; max = min; min = 0; }
  bounds('min', min, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER);
  bounds('max', max, Number.MAX_SAFE_INTEGER, min + 1);
  const width = bounds('range', max - min, 2 ** 48 - 1, 1);
  const produce = () => H.randomInt(width) + min;
  return callback === undefined ? produce() : later(produce, callback);
}
function randomUUID(options) {
  if (options != null && typeof options !== 'object') invalid('options');
  if (options?.disableEntropyCache != null && typeof options.disableEntropyCache !== 'boolean')
    invalid('options.disableEntropyCache');
  return core.uuid(randomBytes(16));
}
function getRandomValues(array) {
  if (!ArrayBuffer.isView(array)) throw new TypeError('Expected an integer array');
  if (!/^\[object (?:Uint8Clamped|U?Int(?:8|16|32)|Uint(?:8|16|32)|Big(?:U?Int|Uint)64)Array\]$/.test(Object.prototype.toString.call(array)))
    throw new DOMException('Expected an integer array', 'TypeMismatchError');
  if (array.byteLength > 65536) throw new DOMException('Requested more than 65536 bytes','QuotaExceededError');
  return fill(array);
}
const construct = Symbol('construct');
class SubtleCrypto {
  constructor(token) { if (token !== construct) throw new TypeError('Illegal constructor'); }
  async digest(algorithm, data) {
    const name = core.web(String(typeof algorithm === 'string' ? algorithm : algorithm?.name));
    if (!name) throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
    return hash(name, view(data), 'buffer').buffer;
  }
  get [Symbol.toStringTag]() { return 'SubtleCrypto'; }
}
const subtle = new SubtleCrypto(construct);
class Crypto {
  constructor(token) { if (token !== construct) throw new TypeError('Illegal constructor'); }
  get subtle() { return subtle; }
  getRandomValues(array) { return getRandomValues(array); }
  randomUUID() { return randomUUID(); }
  get [Symbol.toStringTag]() { return 'Crypto'; }
}
const webcrypto = new Crypto(construct);
Object.defineProperties(globalThis, {
  Crypto: {value:Crypto, configurable:true, writable:true},
  SubtleCrypto: {value:SubtleCrypto, configurable:true, writable:true},
  crypto: {value:webcrypto, configurable:true, enumerable:true}
});
R.builtins.crypto = {
  Hash, Hmac, hash, createHash, createHmac, getHashes, timingSafeEqual,
  randomBytes, randomFill, randomFillSync:fill, randomInt, randomUUID,
  webcrypto, subtle, getRandomValues
};
