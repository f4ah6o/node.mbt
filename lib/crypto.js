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

// Only opaque references live in these maps. A certificate and a secret
// share the KeyObject API without exposing their native handles as fields.
const keyToken = Symbol('construct key');
const keyHandles = new WeakMap();
const webKeys = new WeakMap();
class KeyObject {
  constructor(token, type, handle) {
    if (token !== keyToken) invalid('KeyObject constructor');
    keyHandles.set(this, { type, handle });
  }
  static from(value) {
    const key = webKeys.get(value);
    if (!key) invalid('key');
    if (!key.extractable) throw new DOMException('Key is not extractable', 'InvalidAccessError');
    return new SecretKeyObject(keyToken, key.handle);
  }
  toCryptoKey(algorithm, extractable, usages) {
    const key = keyHandles.get(this);
    if (!key || key.type !== 'secret') R.unsupported('crypto.KeyObject.toCryptoKey (HMAC secret keys only)');
    return webHmacKey(key.handle, hmacParams(algorithm, extractable, usages));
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
  return new SecretKeyObject(keyToken, H.secretGenerate(keySize(type, options)));
}
function generateKey(type, options, callback) {
  const size = keySize(type, options);
  return later(() => new SecretKeyObject(keyToken, H.secretGenerate(size)), callback);
}
R.keyObjects = {
  KeyObject, token: keyToken, handles: keyHandles,
  handle: value => keyHandles.get(value)?.handle,
  isCryptoKey: value => webKeys.has(value),
  // Comparison is available to util without making a nonextractable
  // CryptoKey exportable or exposing its native handle to JS callers.
  sameCryptoKey(left, right) {
    const a = webKeys.get(left), b = webKeys.get(right);
    return !!a && !!b && a.extractable === b.extractable &&
      a.permissions === b.permissions && a.hash === b.hash && a.bits === b.bits &&
      H.secretEqual(a.handle, b.handle);
  },
};
function digestName(name) {
  if (typeof name !== 'string') invalid('algorithm');
  if (name.includes('\0') || name.toLowerCase() === 'null') throw new Error('Digest method not supported');
  return name;
}
function lengthOption(options) {
  return options?.outputLength == null ? -1 : bounds('outputLength', options.outputLength);
}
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
    attach(this, handle, false, lengthOption(options), name === initCopy);
  }
  copy(options) {
    const {handle} = action(this, false);
    return new Hash(initCopy, options, H.digestStep(handle, 2, 0));
  }
}
class Hmac extends Digest {
  constructor(name, key, options) {
    super(options);
    const record = keyHandles.get(key);
    if (record && record.type !== 'secret') {
      throw Object.assign(new TypeError('Expected a secret key'), { code: 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE' });
    }
    const webKey = webKeys.get(key);
    if (webKey && (!(webKey.permissions & core.usage('sign')) ||
        digestName(name).toUpperCase().replace('-', '') !== webKey.hash)) {
      throw new DOMException('Key does not allow the requested HMAC operation', 'InvalidAccessError');
    }
    const data = record ? record.handle : webKey ? webKey.handle : input(key, options?.encoding);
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
  let operation;
  try { operation = createHash(name, options); }
  catch (err) {
    if (err.code !== 'ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH') throw err;
    throw new Error('Output length ' + options.outputLength + ' is invalid for ' + name +
      ', which does not support XOF');
  }
  return operation.update(data).digest(encoding);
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
const now = Date.now;
function uuidInput(options) {
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) invalid('options');
  if (options?.disableEntropyCache !== undefined && typeof options.disableEntropyCache !== 'boolean')
    invalid('options.disableEntropyCache');
  return randomBytes(16);
}
function randomUUID(options) { return core.uuid(uuidInput(options)); }
function randomUUIDv7(options) { return core.uuid7(uuidInput(options), now()); }
function getRandomValues(array) {
  if (!ArrayBuffer.isView(array)) throw new TypeError('Expected an integer array');
  if (!/^\[object (?:Uint8Clamped|U?Int(?:8|16|32)|Uint(?:8|16|32)|Big(?:U?Int|Uint)64)Array\]$/.test(Object.prototype.toString.call(array)))
    throw new DOMException('Expected an integer array', 'TypeMismatchError');
  if (array.byteLength > 65536) throw new DOMException('Requested more than 65536 bytes','QuotaExceededError');
  return fill(array);
}
const construct = Symbol('construct');
class CryptoKey {
  constructor(token, record) {
    if (token !== construct) throw new TypeError('Illegal constructor');
    webKeys.set(this, record);
  }
  get type() { return 'secret'; }
  get extractable() { return webKeys.get(this).extractable; }
  get algorithm() { return webKeys.get(this).algorithm; }
  get usages() { return webKeys.get(this).usages; }
  get [Symbol.toStringTag]() { return 'CryptoKey'; }
}
function nameOf(algorithm) {
  return String(typeof algorithm === 'string' ? algorithm : algorithm?.name).toUpperCase();
}
function requireHmac(algorithm) {
  if (nameOf(algorithm) !== 'HMAC') throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
}
function hmacUsages(mask) {
  return ['sign', 'verify'].filter(name => mask & core.usage(name));
}
function hmacParams(algorithm, extractable, usages) {
  requireHmac(algorithm);
  if (algorithm.hash == null) {
    throw Object.assign(new TypeError('HMAC requires a hash'), {code:'ERR_MISSING_OPTION'});
  }
  const hash = core.web(nameOf(algorithm.hash));
  if (!hash) throw new DOMException('Unrecognized hash', 'NotSupportedError');
  if (!Array.isArray(usages)) invalid('keyUsages');
  let permissions = 0;
  for (const name of usages) {
    const permission = core.usage(String(name));
    if (!permission) throw new DOMException('Unsupported key usage', 'SyntaxError');
    permissions |= permission;
  }
  if (!permissions) throw new DOMException('Usages cannot be empty', 'SyntaxError');
  const length = algorithm.length;
  if (length !== undefined) bounds('length', length, 2147483647);
  return { hash, length, extractable: !!extractable, permissions };
}
function webHmacKey(handle, params) {
  const { hash, extractable, permissions } = params;
  const size = H.secretSize(handle);
  const bits = params.length ?? size * 8;
  if (!size || Math.ceil(bits / 8) !== size) throw new DOMException('Invalid HMAC key length', 'DataError');
  // Visible metadata objects are mutable. Authorization always uses the
  // separate fields captured when the CryptoKey was constructed.
  return new CryptoKey(construct, {
    handle, hash, bits, extractable, permissions, usages: hmacUsages(permissions),
    algorithm: { name: 'HMAC', length: bits, hash: {name: 'SHA-' + hash.slice(3)} },
  });
}
function keyRecord(key) {
  const record = webKeys.get(key);
  if (!record) invalid('key');
  return record;
}
function webMac(algorithm, key, data, usage) {
  requireHmac(algorithm);
  const record = keyRecord(key);
  if (!(record.permissions & core.usage(usage))) {
    throw new DOMException('Key does not allow the requested operation', 'InvalidAccessError');
  }
  const message = raw(data);
  const handle = H.digestBegin(record.hash, record.handle);
  H.digestStep(handle, 0, message);
  return H.digestStep(handle, 1, -1);
}
class SubtleCrypto {
  constructor(token) { if (token !== construct) throw new TypeError('Illegal constructor'); }
  async digest(algorithm, data) {
    const name = core.web(String(typeof algorithm === 'string' ? algorithm : algorithm?.name));
    if (!name) throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
    return hash(name, view(data), 'buffer').buffer;
  }
  async generateKey(algorithm, extractable, usages) {
    const params = hmacParams(algorithm, extractable, usages);
    const bits = params.length ?? core.block(params.hash);
    if (!bits) throw new DOMException('Invalid HMAC key length', 'OperationError');
    return webHmacKey(H.secretGenerate(Math.ceil(bits / 8)), params);
  }
  async importKey(format, data, algorithm, extractable, usages) {
    const params = hmacParams(algorithm, extractable, usages);
    if (format === 'raw') return webHmacKey(H.secretKey(raw(data)), params);
    if (format !== 'jwk') throw new DOMException('Unsupported HMAC import format', 'NotSupportedError');
    const { kty, k, alg, ext, use, key_ops: ops } = data ?? {};
    if (kty !== 'oct' || typeof k !== 'string' || !/^[A-Za-z0-9_-]+$/.test(k) ||
        (alg !== undefined && alg !== 'HS' + params.hash.slice(3)) ||
        (ext !== undefined && typeof ext !== 'boolean') || (ext === false && params.extractable) ||
        (use !== undefined && use !== 'sig') || (ops !== undefined &&
          (!Array.isArray(ops) || new Set(ops).size !== ops.length ||
           hmacUsages(params.permissions).some(usage => !ops.includes(usage))))) {
      throw new DOMException('Invalid JWK HMAC key', 'DataError');
    }
    const decoded = Buffer.from(k, 'base64url');
    try {
      if (decoded.toString('base64url') !== k) throw new DOMException('Invalid JWK encoding', 'DataError');
      return webHmacKey(H.secretKey(raw(decoded)), params);
    } finally { decoded.fill(0); }
  }
  async exportKey(format, key) {
    const record = keyRecord(key);
    if (!record.extractable) throw new DOMException('Key is not extractable', 'InvalidAccessError');
    if (format === 'raw') return H.secretExport(record.handle);
    if (format !== 'jwk') throw new DOMException('Unsupported HMAC export format', 'NotSupportedError');
    const secret = new SecretKeyObject(keyToken, record.handle);
    return {
      key_ops: hmacUsages(record.permissions), ext: true, alg: 'HS' + record.hash.slice(3),
      ...secret.export({format:'jwk'}),
    };
  }
  async sign(algorithm, key, data) {
    return webMac(algorithm, key, data, 'sign');
  }
  async verify(algorithm, key, signature, data) {
    const actual = raw(signature);
    const expected = webMac(algorithm, key, data, 'verify');
    try { return expected.byteLength === actual.byteLength && H.timingSafeEqual(expected, actual); }
    finally { new Uint8Array(expected).fill(0); }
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
  CryptoKey: {value:CryptoKey, configurable:true, writable:true},
  SubtleCrypto: {value:SubtleCrypto, configurable:true, writable:true},
  crypto: {value:webcrypto, configurable:true, enumerable:true}
});
R.builtins.crypto = {
  KeyObject, createSecretKey, generateKeySync, generateKey,
  Hash, Hmac, hash, createHash, createHmac, getHashes, timingSafeEqual,
  randomBytes, randomFill, randomFillSync:fill, randomInt, randomUUID, randomUUIDv7,
  webcrypto, subtle, getRandomValues
};
