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
  return encoding && Buffer.isEncoding(encoding) ? bytes.toString(encoding) : bytes;
}

// Only opaque references live in these maps. A certificate and a secret
// share the KeyObject API without exposing their native handles as fields.
const keyToken = Symbol('construct key');
const keyHandles = new WeakMap();
const webKeys = new WeakMap();
let warnedLegacyWebKey = false;
function legacyWebKey(key) {
  const record = webKeys.get(key);
  if (record && !warnedLegacyWebKey) {
    warnedLegacyWebKey = true;
    process.emitWarning('Passing a CryptoKey to node:crypto functions is deprecated.',
      'DeprecationWarning', 'DEP0203');
  }
  return record;
}
class KeyObject {
  constructor(token, type, handle) {
    if (token !== keyToken) invalid('KeyObject constructor');
    keyHandles.set(this, { type, handle });
  }
  static from(value) {
    const key = webKeys.get(value);
    if (!key) invalid('key');
    if (!key.extractable) throw new DOMException('Key is not extractable', 'InvalidAccessError');
    if (key.type === 'public') return R.keyObjects.createPublicKey(key.handle);
    if (key.type === 'private') return R.keyObjects.createPrivateKey(key.handle);
    return new SecretKeyObject(keyToken, key.handle);
  }
  toCryptoKey(algorithm, extractable, usages) {
    const key = keyHandles.get(this);
    if (!key || key.type !== 'secret') R.unsupported('crypto.KeyObject.toCryptoKey (HMAC and AES secret keys only)');
    return R.keyObjects.toCryptoKey(key.handle, algorithm, extractable, usages);
  }
  get type() { return keyHandles.get(this).type; }
  get [Symbol.toStringTag]() { return 'KeyObject'; }
  equals(other) {
    const a = keyHandles.get(this), b = keyHandles.get(other);
    if (!a || !b) invalid('key');
    if (a.type !== b.type) return false;
    return a.type === 'secret' ? H.secretEqual(a.handle, b.handle) : H.x509EqualKeys(a.handle, b.handle);
  }
}
class SecretKeyObject extends KeyObject {
  constructor(token, handle) { super(token, 'secret', handle); }
  get symmetricKeySize() { return H.secretSize(keyHandles.get(this).handle); }
  export(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('options');
    const { format = 'buffer' } = options;
    if (format !== 'buffer' && format !== 'jwk') {
      throw Object.assign(new TypeError('Expected buffer or jwk'), { code: 'ERR_INVALID_ARG_VALUE' });
    }
    const data = Buffer.from(H.secretExport(keyHandles.get(this).handle));
    if (format === 'buffer') return data;
    try { return { kty: 'oct', k: data.toString('base64url') }; }
    finally { data.fill(0); }
  }
}
function createSecretKey(value, encoding) {
  const handle = H.secretKey(input(value, encoding));
  return new SecretKeyObject(keyToken, handle);
}
function keySize(type, options) {
  if (typeof type !== 'string') throw R.invalidArgType('type', 'string', type);
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw R.invalidArgType('options', 'object', options);
  }
  const bits = options.length;
  if (type === 'hmac') {
    if (typeof bits !== 'number') throw R.invalidArgType('options.length', 'number', bits);
    bounds('options.length', bits, 2147483647, 8);
  }
  const size = Number.isSafeInteger(bits) && bits <= 2147483647 && bits > 0 ? core.size(type, bits) : -1;
  if (size < 0) {
    const message = type === 'aes' ? "The property 'options.length' must be one of: 128, 192, 256" :
      "The argument 'type' must be a supported key type";
    throw Object.assign(new TypeError(message), {code:'ERR_INVALID_ARG_VALUE'});
  }
  return size;
}
function generateKeySync(type, options) {
  const size = keySize(type, options);
  R.traceSyncIO?.();
  return new SecretKeyObject(keyToken, H.secretGenerate(size));
}
function generateKey(type, options, callback) {
  const size = keySize(type, options);
  return later(() => new SecretKeyObject(keyToken, H.secretGenerate(size)), callback);
}
R.keyObjects = {
  KeyObject, token: keyToken, handles: keyHandles, keyInput: derivationInput,
  handle: value => keyHandles.get(value)?.handle,
  isCryptoKey: value => webKeys.has(value),
  // Comparison is available to util without making a nonextractable
  // CryptoKey exportable or exposing its native handle to JS callers.
  sameCryptoKey(left, right) {
    const a = webKeys.get(left), b = webKeys.get(right);
    return !!a && !!b && a.extractable === b.extractable &&
      a.name === b.name && a.type === b.type && a.permissions === b.permissions &&
      a.hash === b.hash && a.bits === b.bits &&
      (a.type ? H.x509EqualKeys(a.handle, b.handle) : H.secretEqual(a.handle, b.handle));
  },
};
// Historical aliases accepted by Node in addition to the names exported
// by OpenSSL. Synchronous jobs share a case-insensitive alias cache in each
// JS realm. Worker-pool jobs do their lookup without consulting that cache.
const legacyDigests = new Map([['dss1', 'SHA1'], ['DSS1', 'SHA1']]);
const resolvedDigests = new Map();
function providerName(name, cached = true) {
  const canonical = legacyDigests.get(name);
  if (cached && canonical) resolvedDigests.set(name.toLowerCase(), canonical);
  return canonical ?? (cached ? resolvedDigests.get(name.toLowerCase()) : undefined) ?? name;
}
function digestName(name) {
  if (typeof name !== 'string') throw R.invalidArgType('algorithm', 'string', name);
  if (name.includes('\0') || name.toLowerCase() === 'null') throw new Error('Digest method not supported');
  return providerName(name);
}
function lengthOption(options) {
  const length = options && typeof options === 'object' ? options.outputLength : undefined;
  return length === undefined ? -1 : derivationInt(length, 'options.outputLength', 0, 0xffffffff);
}
const kHandle = Symbol('kHandle');
const digestHandles = new WeakMap();
R.internalCryptoUtil = { kHandle };

function digestData(value, name) {
  if (typeof value === 'string' || ArrayBuffer.isView(value)) return;
  throw R.codedError(new TypeError('The "' + name + '" argument must be of type string or an instance of ' +
    'Buffer, TypedArray, or DataView. Received ' + R.received(value)), 'ERR_INVALID_ARG_TYPE');
}

function updateFailed() {
  return R.codedError(new Error('Hash update failed'), 'ERR_CRYPTO_HASH_UPDATE_FAILED');
}

// The stream interface flushes the native context independently from the
// public digest() state. A hash can replay that result once to the public
// caller. HMAC returns an empty buffer once its context has been consumed.
const HashHandle = class Hash {
  update(data, encoding) {
    const record = digestHandles.get(this);
    if (record.finished) return false;
    const enc = typeof encoding === 'string' && Buffer.isEncoding(encoding) ? encoding : undefined;
    H.digestStep(record.handle, 0, input(data, enc));
    return true;
  }
  digest(encoding) {
    const record = digestHandles.get(this);
    if (!record.finished) {
      const result = H.digestStep(record.handle, 1, record.length);
      record.finished = true;
      if (record.hmac) return output(result, encoding);
      record.result = result;
    }
    // The caller can write to the returned Buffer without changing the
    // stream result retained by this handle.
    return output(record.hmac ? new ArrayBuffer(0) : record.result.slice(0), encoding);
  }
};
const HmacHandle = class Hmac extends HashHandle {};

let warnedXof = false;
function attach(owner, handle, hmac, length, copied = false) {
  if (length >= 0) H.digestStep(handle, 3, length);
  else if (!hmac && !copied && !warnedXof && H.digestStep(handle, 3, length)) {
    warnedXof = true;
    if (!process.noDeprecation) {
      process.emitWarning('Creating SHAKE128/256 digests without an explicit options.outputLength is deprecated.',
        'DeprecationWarning', 'DEP0198');
    }
  }
  const bridge = hmac ? new HmacHandle() : new HashHandle();
  const record = {handle, state:core.state(hmac), hmac, length, finished:false};
  digestHandles.set(bridge, record);
  owner[kHandle] = bridge;
  states.set(owner, record);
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
    action(this, false);
    digestData(data, 'data');
    if (typeof data === 'string' && typeof encoding === 'string' &&
        encoding.toLowerCase() === 'hex' && data.length % 2)
      throw R.codedError(new TypeError("The argument 'encoding' is invalid for data of length " +
        data.length + ". Received '" + encoding + "'"), 'ERR_INVALID_ARG_VALUE');
    if (!this[kHandle].update(data, encoding)) throw updateFailed();
    return this;
  }
  digest(encoding) {
    if (typeof encoding === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    const enc = encoding && '' + encoding;
    if (!action(this, true)) return output(new ArrayBuffer(0), enc);
    return this[kHandle].digest(enc);
  }
  _transform(chunk, encoding, done) {
    let ok;
    try { ok = this[kHandle].update(chunk, encoding); } catch (error) { return done(error); }
    done(ok ? null : updateFailed());
  }
  _flush(done) {
    let result;
    try { result = this[kHandle].digest(); } catch (error) { return done(error); }
    done(null, result);
  }
}
class Hash extends Digest {
  constructor(name, options, copy = undefined) {
    if (name !== initCopy) name = digestName(name);
    const length = lengthOption(options);
    super(options);
    const handle = name === initCopy ? copy : H.digestBegin(name, null);
    attach(this, handle, false, length, name === initCopy);
  }
  copy(options) {
    const {handle} = action(this, false);
    return new Hash(initCopy, options, H.digestStep(handle, 2, 0));
  }
}
class Hmac extends Digest {
  constructor(name, key, options) {
    if (typeof name !== 'string') throw R.invalidArgType('hmac', 'string', name);
    super(options);
    const record = keyHandles.get(key);
    if (record && record.type !== 'secret') {
      throw Object.assign(new TypeError('Expected a secret key'), { code: 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE' });
    }
    const webKey = legacyWebKey(key);
    if (webKey && (webKey.name !== 'HMAC' || !(webKey.permissions & core.usage('sign')) ||
        digestName(name).toUpperCase().replace(/^SHA-/, 'SHA') !== webKey.hash)) {
      throw new DOMException('Key does not allow the requested HMAC operation', 'InvalidAccessError');
    }
    if (!record && !webKey && typeof key !== 'string' && !ArrayBuffer.isView(key) &&
        !R.builtins.util.types.isAnyArrayBuffer(key))
      throw R.codedError(new TypeError('The "key" argument must be of type string or an instance of ' +
        'ArrayBuffer, Buffer, TypedArray, DataView, KeyObject, or CryptoKey. Received ' +
        R.received(key)), 'ERR_INVALID_ARG_TYPE');
    const data = record ? record.handle : webKey ? webKey.handle : input(key, options?.encoding);
    let handle;
    try { handle = H.digestBegin(digestName(name), data); }
    catch (e) {
      if (e.message !== 'Invalid digest' && e.message !== 'Digest method not supported') throw e;
      throw Object.assign(new TypeError('Invalid digest: ' + name), {code:'ERR_CRYPTO_INVALID_DIGEST'});
    }
    attach(this, handle, true, -1);
  }
}
function createHash(name, opts) { return new Hash(name, opts); }
function createHmac(name, key, options) { return new Hmac(name, key, options); }
function hash(name, data, options) {
  if (typeof name !== 'string') throw R.invalidArgType('algorithm', 'string', name);
  digestData(data, 'input');
  let encoding, length;
  if (typeof options === 'string') encoding = options;
  else if (options !== undefined) {
    if (!options || typeof options !== 'object' || Array.isArray(options))
      throw R.invalidArgType('options', 'object', options);
    length = options.outputLength;
    encoding = options.outputEncoding;
  }
  encoding ??= 'hex';
  if (typeof encoding !== 'string') throw R.invalidArgType('outputEncoding', 'string', encoding);
  if (!encoding) encoding = 'utf8';
  if (!Buffer.isEncoding(encoding) && encoding.toLowerCase() !== 'buffer')
    throw R.codedError(new TypeError("The argument 'outputEncoding' is invalid. Received " +
      R.builtins.util.inspect(encoding)), 'ERR_INVALID_ARG_VALUE');
  if (length !== undefined) length = derivationInt(length, 'outputLength', 0, 0xffffffff);
  let operation;
  try { operation = createHash(name, {outputLength:length}); }
  catch (err) {
    if (err.message === 'Digest method not supported')
      throw new Error('Digest method ' + name + ' is not supported');
    if (err.code !== 'ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH') throw err;
    throw new Error('Output length ' + length + ' is invalid for ' + name +
      ', which does not support XOF');
  }
  return operation.update(data).digest(encoding);
}

// Node's historical constructor exports also work when called without
// new. Factory functions use the classes directly and never warn.
function digestConstructor(Ctor, code) {
  const callable = new Proxy(Ctor, { apply(target, self, args) { return new target(...args); } });
  return R.builtins.util.deprecate(callable, 'crypto.' + Ctor.name + ' constructor is deprecated.', code);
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
  const names = new Map();
  for (const name of H.hashNames()) names.set(name.toLowerCase(), name);
  return Array.from(names.values()).sort();
}
function getFips() { return H.getFips(); }

// A caller can shadow byteLength, byteOffset and buffer on a typed array.
// Use the intrinsic view bounds, in particular for the HKDF info limit.
function viewAccessors(proto) {
  return ['buffer', 'byteOffset', 'byteLength'].map(name =>
    Object.getOwnPropertyDescriptor(proto, name).get);
}
const typedAccessors = viewAccessors(Object.getPrototypeOf(Uint8Array.prototype));
const dataAccessors = viewAccessors(DataView.prototype);
function derivationInput(value, name, types = 'ArrayBuffer, Buffer, TypedArray, or DataView') {
  if (typeof value === 'string') return input(value);
  if (ArrayBuffer.isView(value)) {
    const [buffer, offset, length] = R.builtins.util.types.isDataView(value) ? dataAccessors : typedAccessors;
    return raw(new Uint8Array(buffer.call(value), offset.call(value), length.call(value)));
  }
  if (R.builtins.util.types.isAnyArrayBuffer(value)) return raw(new Uint8Array(value));
  throw R.codedError(new TypeError('The "' + name + '" argument must be of type string or an instance of ' +
    types + '. Received ' + R.received(value)), 'ERR_INVALID_ARG_TYPE');
}
function derivationInt(value, name, minimum, maximum = 0x7fffffff) {
  if (typeof value !== 'number') throw R.invalidArgType(name, 'number', value);
  if (Number.isInteger(value) && value >= minimum && value <= maximum) return value + 0;
  const range = Number.isInteger(value) ? '>= ' + minimum + ' && <= ' + maximum : 'an integer';
  const received = Number.isInteger(value) && Math.abs(value) > 0x100000000
    ? R.builtins.util.inspect(value, { numericSeparator: true }) : Object.is(value, -0) ? '-0' : String(value);
  throw R.codedError(new RangeError('The value of "' + name + '" is out of range. It must be ' +
    range + '. Received ' + received), 'ERR_OUT_OF_RANGE');
}
function pbkdf2Parameters(password, salt, iterations, keylen, digest) {
  if (typeof digest !== 'string') throw R.invalidArgType('digest', 'string', digest);
  return [derivationInput(password, 'password'), derivationInput(salt, 'salt'),
    derivationInt(iterations, 'iterations', 1), derivationInt(keylen, 'keylen', 0), digest];
}
function hkdfParameters(digest, key, salt, info, length) {
  if (typeof digest !== 'string') throw R.invalidArgType('digest', 'string', digest);
  const record = keyHandles.get(key);
  if (record && record.type !== 'secret')
    throw R.codedError(new TypeError('Invalid key object type ' + record.type + ', expected secret.'),
      'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE');
  const sources = 'ArrayBuffer, TypedArray, DataView, or Buffer';
  key = record ? record.handle : derivationInput(key, 'ikm', 'SecretKeyObject, ' + sources);
  salt = derivationInput(salt, 'salt', sources);
  info = derivationInput(info, 'info', sources);
  length = derivationInt(length, 'length', 0, Number.MAX_SAFE_INTEGER);
  // QuickJS has a smaller ArrayBuffer limit. Never truncate to a signed
  // native length or allocate a buffer for an impossible request.
  if (length > R.builtins.buffer.kMaxLength)
    derivationInt(length, 'length', 0, R.builtins.buffer.kMaxLength);
  const size = new Uint8Array(info).byteLength;
  if (size > 1024)
    throw R.codedError(new RangeError('The value of "info" is out of range. It must be ' +
      'must not contain more than 1024 bytes. Received ' + size), 'ERR_OUT_OF_RANGE');
  return [key, salt, info, length, digest];
}
function checkDerivation(result, digest) {
  if (typeof result === 'string')
    throw R.codedError(new RangeError('Invalid scrypt params' + (result ? ': ' + result : '')),
      'ERR_CRYPTO_INVALID_SCRYPT_PARAMS');
  if (result === null)
    throw R.codedError(new TypeError('Invalid digest: ' + digest), 'ERR_CRYPTO_INVALID_DIGEST');
  if (result === false)
    throw R.codedError(new RangeError('Invalid key length'), 'ERR_CRYPTO_INVALID_KEYLEN');
  return result;
}
class PBKDF2Job {}
class HKDFJob {}
class ScryptJob {}
function queueDerivation(start, params, callback, Job, type) {
  if (typeof callback !== 'function') throw R.invalidArgType('callback', 'function', callback);
  // Native work finishes on the owning loop. A rejected request must
  // throw before creating an async resource or scheduling a callback.
  const digest = Job === ScryptJob ? undefined : params[4];
  if (digest !== undefined) params[4] = providerName(digest, false);
  checkDerivation(start(...params, (error, result) => complete(error, result)), digest);
  const job = new Job();
  const dispatch = (error, result) => job.ondone(error, result);
  R.asyncOwners.set(dispatch, job);
  const complete = R.captureAsync(dispatch, type);
  job.ondone = (error, result) => error
    ? Reflect.apply(callback, job, [error])
    : Reflect.apply(callback, job, [null, Job === HKDFJob ? result : Buffer.from(result)]);
}
function pbkdf2(password, salt, iterations, keylen, digest, callback) {
  if (typeof digest === 'function') { callback = digest; digest = undefined; }
  const params = pbkdf2Parameters(password, salt, iterations, keylen, digest);
  queueDerivation(H.pbkdf2, params, callback, PBKDF2Job, 'PBKDF2REQUEST');
}
function pbkdf2Sync(password, salt, iterations, keylen, digest) {
  const params = pbkdf2Parameters(password, salt, iterations, keylen, digest);
  params[4] = providerName(digest);
  R.traceSyncIO?.();
  return Buffer.from(checkDerivation(H.pbkdf2(...params, null), digest));
}
function hkdf(digest, key, salt, info, length, callback) {
  const params = hkdfParameters(digest, key, salt, info, length);
  queueDerivation(H.hkdf, params, callback, HKDFJob, 'DERIVEBITSREQUEST');
}
function hkdfSync(digest, key, salt, info, length) {
  const params = hkdfParameters(digest, key, salt, info, length);
  params[4] = providerName(digest);
  R.traceSyncIO?.();
  return checkDerivation(H.hkdf(...params, null), digest);
}
// Both spellings of each scrypt setting are public. Validate them in
// property access order, before testing the callback or invoking OpenSSL.
function scryptParameters(password, salt, keylen, options) {
  password = derivationInput(password, 'password');
  salt = derivationInput(salt, 'salt');
  keylen = derivationInt(keylen, 'keylen', 0);
  function setting(short, long, fallback) {
    if (!options) return fallback;
    const present = options[short] !== undefined;
    const value = present ? derivationInt(options[short], short, 0, 0xffffffff) : fallback;
    if (options[long] === undefined) return value || fallback;
    if (present) throw R.codedError(new TypeError('Option "' + short +
      '" cannot be used in combination with option "' + long + '"'), 'ERR_INCOMPATIBLE_OPTION_PAIR');
    return derivationInt(options[long], long, 0, 0xffffffff) || fallback;
  }
  const N = setting('N', 'cost', 16384);
  const r = setting('r', 'blockSize', 8);
  const p = setting('p', 'parallelization', 1);
  const maxmem = options && options.maxmem !== undefined
    ? derivationInt(options.maxmem, 'maxmem', 0, Number.MAX_SAFE_INTEGER) : 0;
  return [password, salt, N, r, p, maxmem || (32 << 20), keylen];
}
function scrypt(password, salt, keylen, options, callback = undefined) {
  if (callback === undefined) { callback = options; options = undefined; }
  const params = scryptParameters(password, salt, keylen, options);
  queueDerivation(H.scrypt, params, callback, ScryptJob, 'SCRYPTREQUEST');
}
function scryptSync(password, salt, keylen, options = undefined) {
  const params = scryptParameters(password, salt, keylen, options);
  R.traceSyncIO?.();
  return Buffer.from(checkDerivation(H.scrypt(...params, null)));
}
function later(fn, callback) {
  if (typeof callback !== 'function') invalid('callback');
  setImmediate(() => {
    let result;
    try { result = fn(); } catch (error) { callback(error); return; }
    callback(null, result);
  });
}
const randomLimit = 0x7fffffff;
const elementTag = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get;
const elementWidths = new Map();
for (const Type of [Int16Array, Uint16Array, Int32Array, Uint32Array,
  globalThis.Float16Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array]) {
  if (Type) elementWidths.set(Type.name, Type.BYTES_PER_ELEMENT);
}
function randomTarget(value) {
  if (ArrayBuffer.isView(value)) {
    const tag = elementTag.call(value);
    const [buffer, offset, length] = tag ? typedAccessors : dataAccessors;
    const bytes = new Uint8Array(buffer.call(value), offset.call(value), length.call(value));
    return { bytes, width:elementWidths.get(tag) || 1 };
  }
  if (R.builtins.util.types.isAnyArrayBuffer(value))
    return { bytes:new Uint8Array(value), width:1 };
  throw R.codedError(new TypeError('The "buf" argument must be an instance of ArrayBuffer or ' +
    'ArrayBufferView. Received ' + R.received(value)), 'ERR_INVALID_ARG_TYPE');
}
function randomRangeError(name, rule, value) {
  const received = Number.isInteger(value) && Math.abs(value) > 0x100000000
    ? R.builtins.util.inspect(value, { numericSeparator:true }) : String(value);
  return R.codedError(new RangeError('The value of "' + name + '" is out of range. It must be ' +
    rule + '. Received ' + received), 'ERR_OUT_OF_RANGE');
}
function randomCount(name, value, width, limit) {
  if (typeof value !== 'number') throw R.invalidArgType(name, 'number', value);
  const count = value * width;
  if (!(count >= 0 && count <= limit))
    throw randomRangeError(name, '>= 0 && <= ' + limit, count);
  return count;
}
function fillRange(bytes, width, offset, size) {
  const start = Math.trunc(randomCount('offset', offset, width, Math.min(bytes.length, randomLimit)));
  const length = size === undefined ? bytes.length - start : randomCount('size', size, width, randomLimit);
  if (start + length > bytes.length)
    throw randomRangeError('size + offset', '<= ' + bytes.length, start + length);
  return [start, Math.trunc(length)];
}
function randomFillSync(buf, offset = 0, size) {
  const { bytes, width } = randomTarget(buf);
  const [start, length] = fillRange(bytes, width, offset, size);
  if (length) {
    R.traceSyncIO?.();
    H.randomBytes(bytes.buffer, bytes.byteOffset + start, length);
  }
  return buf;
}

const randomWork = new WeakMap();
class RandomBytesJob {
  constructor(target, offset, size) {
    const done = (error, data) => {
      if (!error) {
        const generated = new Uint8Array(data);
        try { target.set(generated, offset); }
        catch (e) { error = e; }
        finally { generated.fill(0); }
      }
      this.ondone(error ?? undefined);
    };
    R.asyncOwners.set(done, this);
    randomWork.set(this, { size, done:R.captureAsync(done, 'RANDOMBYTESREQUEST') });
  }
  run() {
    const work = randomWork.get(this);
    if (!work) throw new TypeError('Invalid random fill job');
    randomWork.delete(this);
    H.randomBytesAsync(work.size, work.done);
  }
}
R.cryptoBinding = { RandomBytesJob };
function randomFill(buf, offset, size, callback) {
  const { bytes, width } = randomTarget(buf);
  if (typeof offset === 'function') {
    callback = offset;
    offset = 0;
    size = undefined;
  } else if (typeof size === 'function') {
    callback = size;
    size = bytes.length / width - offset;
  } else if (typeof callback !== 'function') {
    throw R.invalidArgType('callback', 'function', callback);
  }
  const [start, length] = fillRange(bytes, width, offset, size);
  if (!length) {
    callback(null, buf);
    return;
  }
  const job = new RandomBytesJob(bytes, start, length);
  job.ondone = error => Reflect.apply(callback, job, error ? [error] : [null, buf]);
  job.run();
}
function randomBytes(size, callback) {
  size = Math.trunc(randomCount('size', size, 1, randomLimit));
  if (callback !== undefined && typeof callback !== 'function')
    throw R.invalidArgType('callback', 'function', callback);
  const buffer = Buffer.alloc(size);
  if (callback === undefined) return randomFillSync(buffer);
  randomFill(buffer, callback);
}

// Consume 48-bit draws from the owning realm's pool. An in-flight refill
// has its own destination, so a synchronous caller cannot consume its bytes
// before the completion callback publishes them.
const intLimit = 0xffffffffffff;
let intPool = new Uint8Array(6 * 1024);
let nextDraw = intPool.length;
let pendingInts = null;
function drawInteger(min, range, callback) {
  for (;;) {
    if (nextDraw === intPool.length) {
      if (callback) {
        const request = { min, range, callback };
        if (pendingInts) {
          pendingInts.push(request);
          return;
        }
        pendingInts = [request];
        randomFill(new Uint8Array(intPool.length), publishIntPool);
        return;
      }
      randomFillSync(intPool);
      nextDraw = 0;
    }
    const value = H.randomInt(range, intPool.buffer, nextDraw);
    nextDraw += 6;
    if (value < 0) continue;
    if (!callback) return min + value;
    process.nextTick(callback, undefined, min + value);
    return;
  }
}
function publishIntPool(error, data) {
  const pending = pendingInts;
  pendingInts = null;
  if (!error) {
    intPool.fill(0);
    intPool = data;
    nextDraw = 0;
  }
  for (let i = error ? 1 : 0; i < pending.length; i++) {
    const { min, range, callback } = pending[i];
    drawInteger(min, range, callback);
  }
  if (error) Reflect.apply(pending[0].callback, undefined, [error]);
}
function randomInt(min, max, callback) {
  const oneBound = max === undefined || typeof max === 'function';
  if (oneBound) { callback = max; max = min; min = 0; }
  if (callback !== undefined && typeof callback !== 'function')
    throw R.invalidArgType('callback', 'function', callback);
  for (const [name, value] of [['min', min], ['max', max]]) {
    if (!Number.isSafeInteger(value))
      throw R.codedError(new TypeError('The "' + name + '" argument must be a safe integer. Received ' +
        R.received(value)), 'ERR_INVALID_ARG_TYPE');
  }
  if (max <= min)
    throw randomRangeError('max', 'greater than the value of "min" (' + min + ')', max);
  const range = max - min;
  if (range > intLimit)
    throw randomRangeError(oneBound ? 'max' : 'max - min', '<= ' + intLimit, range);
  return drawInteger(min, range, callback);
}
const now = Date.now;
// Both UUID versions draw from the same per-realm entropy cache. A
// caller requesting fresh bytes never advances the buffered position.
const UUIDBytes = Uint8Array;
let uuidPool;
let nextUUID = 0;
function uuidInput(options) {
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) invalid('options');
  const uncached = options?.disableEntropyCache;
  if (uncached !== undefined && typeof uncached !== 'boolean') invalid('options.disableEntropyCache');
  if (uncached) return randomFillSync(new UUIDBytes(16));
  uuidPool ??= new UUIDBytes(128 * 16);
  if (!nextUUID) randomFillSync(uuidPool);
  const bytes = new UUIDBytes(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = uuidPool[nextUUID];
    uuidPool[nextUUID++] = 0;
  }
  if (nextUUID === 128 * 16) nextUUID = 0;
  return bytes;
}
function randomUUID(options) { return core.uuid(uuidInput(options)); }
function randomUUIDv7(options) { return core.uuid7(uuidInput(options), now()); }
const resizableBuffer = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'resizable')?.get;
const randomPrefix = "Failed to execute 'getRandomValues' on 'Crypto': ";
function randomViewError(detail) {
  return R.codedError(new TypeError(randomPrefix + '1st argument is ' + detail + '.'), 'ERR_INVALID_ARG_TYPE');
}
function getRandomValues(array) {
  if (!ArrayBuffer.isView(array)) throw randomViewError('not an ArrayBufferView');
  const tag = elementTag.call(array);
  const [storage, , length] = tag ? typedAccessors : dataAccessors;
  const backing = storage.call(array);
  if (R.builtins.util.types.isSharedArrayBuffer(backing))
    throw randomViewError('a view on a SharedArrayBuffer, which is not allowed');
  if (resizableBuffer?.call(backing))
    throw randomViewError('backed by a resizable ArrayBuffer, which is not allowed');
  if (!tag || tag.startsWith('Float'))
    throw new DOMException('The data argument must be an integer-type TypedArray', 'TypeMismatchError');
  if (length.call(array) > 65536)
    throw new QuotaExceededError('The requested length exceeds 65,536 bytes');
  return randomFillSync(array);
}
// The Web Crypto adapter consumes these lexical dependencies at bootstrap.
R.streamCryptoBindings = { webKeys, legacyWebKey, keyHandles, kHandle, digestData, input, derivationInput, derivationInt };
R.webCryptoBindings = { webKeys, SecretKeyObject, keyToken, raw, invalid, randomPrefix,
  typedAccessors, dataAccessors, derivationInput, PBKDF2Job, HKDFJob };
R.builtins.crypto = {
  KeyObject, createSecretKey, generateKeySync, generateKey,
  Hash:digestConstructor(Hash, 'DEP0179'), Hmac:digestConstructor(Hmac, 'DEP0181'),
  hash, createHash, createHmac, getHashes, getFips, timingSafeEqual,
  pbkdf2, pbkdf2Sync, hkdf, hkdfSync, scrypt, scryptSync,
  randomBytes, randomFill, randomFillSync, randomInt, randomUUID, randomUUIDv7,
  getRandomValues
};
for (const name of ['pseudoRandomBytes', 'prng', 'rng']) {
  Object.defineProperty(R.builtins.crypto, name, {
    configurable:true,
    get() {
      const pending = process.execArgv.includes('--pending-deprecation') ||
        process.env.NODE_PENDING_DEPRECATION === '1';
      const value = pending ? R.builtins.util.deprecate(randomBytes,
        'crypto.' + name + ' is deprecated.', 'DEP0115') : randomBytes;
      Object.defineProperty(this, name, { value, configurable:true, writable:true, enumerable:false });
      return value;
    },
    set(value) {
      Object.defineProperty(this, name, { value, configurable:true, writable:true, enumerable:true });
    }
  });
}
