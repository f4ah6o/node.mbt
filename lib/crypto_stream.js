// Streaming OpenSSL actions remain synchronous. A Transform is initialized
// only when the stream interface is used, independently from update/final.
const { Transform } = R.builtins.stream;
const { webKeys, legacyWebKey, keyHandles, kHandle, digestData, input, derivationInput, derivationInt } =
  R.streamCryptoBindings;
delete R.streamCryptoBindings;
const core = R.crypto;
const cipherStates = new WeakMap();
const { inspect } = R.builtins.util;
const UPDATE = 0, FINAL = 1, GET_TAG = 2, PADDING = 3, SET_TAG = 4, AAD = 5;

function getCiphers() {
  return [...new Set(H.cipherNames())].sort();
}
function lookupCipher(name) {
  const info = H.cipherInfo(name);
  if (info) {
    info.name = info.name.toLowerCase();
    Object.setPrototypeOf(info, Object.prototype);
  }
  return info;
}
function getCipherInfo(nameOrNid, options = undefined) {
  if (typeof nameOrNid !== 'string' && typeof nameOrNid !== 'number')
    throw R.codedError(new TypeError('The "nameOrNid" argument must be one of type string or number. Received ' +
      R.received(nameOrNid)), 'ERR_INVALID_ARG_TYPE');
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options)))
    throw R.invalidArgType('options', 'object', options);
  const key = options?.keyLength;
  const iv = options?.ivLength;
  if (key !== undefined) derivationInt(key, 'options.keyLength', 0, 0xffffffff);
  if (iv !== undefined) derivationInt(iv, 'options.ivLength', 0, 0xffffffff);
  if (typeof nameOrNid === 'number' && (!Number.isInteger(nameOrNid) ||
      nameOrNid < 0 || nameOrNid > 0x7fffffff)) return;
  const info = lookupCipher(nameOrNid);
  if (!info || (key !== undefined && key !== info.keyLength)) return;
  if (iv !== undefined) {
    if (info.mode !== 'gcm' && !core.ivLength(info.mode, iv, info.ivLength ?? 0)) return;
    if (iv) info.ivLength = iv;
    else delete info.ivLength;
  }
  return info;
}

function cipherValue(name, value, rule = 'is invalid') {
  throw R.codedError(new TypeError("The property 'options." + name + "' " + rule +
    '. Received ' + inspect(value)), 'ERR_INVALID_ARG_VALUE');
}
function optionalLength(name, value) {
  if (value == null) return -1;
  if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a number');
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) cipherValue(name, value);
  return value === 0xffffffff ? -1 : value;
}
function modeOption(name, value) {
  if (value != null && typeof value !== 'string') throw R.invalidArgType('options.' + name, 'string', value);
  return value;
}
function modeChoice(name, value, choices) {
  if (value == null) return 0;
  const number = choices.indexOf(value);
  if (number < 0) cipherValue(name, value, "must be one of: '" + choices.join("', '") + "'");
  return number + 1;
}
function cipherInput(value, name, encoding, key = false) {
  if (typeof value === 'string') return input(value, encoding);
  if (key) {
    const record = keyHandles.get(value) ?? legacyWebKey(value);
    if (record) {
      if (record.type && record.type !== 'secret')
        throw R.codedError(new TypeError('Invalid key object type ' + record.type +
          ', expected secret.'), 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE');
      return record.handle;
    }
    return derivationInput(value, name, 'ArrayBuffer, Buffer, TypedArray, DataView, KeyObject, or CryptoKey');
  }
  return derivationInput(value, name);
}
function dispatch(fn, ...args) {
  try { return fn(...args); }
  catch (e) {
    if (e.code === 'ERR_CRYPTO_INVALID_IV' || e.code === 'ERR_CRYPTO_INVALID_AUTH_TAG' ||
        e.code === 'ERR_MISSING_ARGS')
      throw R.codedError(new TypeError(e.message), e.code);
    if (e.code === 'ERR_CRYPTO_INVALID_KEYLEN' || e.code === 'ERR_CRYPTO_INVALID_MESSAGELEN')
      throw R.codedError(new RangeError(e.message), e.code);
    throw e;
  }
}
function initialize(owner, encrypt, name, key, iv, options) {
  if (typeof name !== 'string') throw R.invalidArgType('cipher', 'string', name);
  const encoding = options?.encoding;
  const secret = cipherInput(key, 'key', encoding, true);
  const vector = iv === null ? new ArrayBuffer(0) : cipherInput(iv, 'iv', encoding);
  const supplied = optionalLength('authTagLength', options?.authTagLength);
  const ctsMode = modeOption('ctsMode', options?.ctsMode);
  const xtsStandard = modeOption('xtsStandard', options?.xtsStandard);
  const cts = modeChoice('ctsMode', ctsMode, ['CS1', 'CS2', 'CS3']);
  const xts = modeChoice('xtsStandard', xtsStandard, ['GB', 'IEEE']);
  const info = lookupCipher(name);
  if (!info) throw R.codedError(new Error('Unknown cipher'), 'ERR_CRYPTO_UNKNOWN_CIPHER');
  // Keep the CryptoKey's algorithm and usages bound to its private slots.
  // Public algorithm/usages objects may have been modified by the caller.
  const webKey = webKeys.get(key);
  if (webKey) {
    const aes = /^(?:id-)?aes-?(?:128|192|256)-(cbc|ctr|gcm|ocb)$/.exec(info.name);
    if (!aes || webKey.name !== 'AES-' + aes[1].toUpperCase() ||
        !webKey.permissions.split(',').includes(encrypt ? 'encrypt' : 'decrypt'))
      throw new DOMException('Key does not allow the requested cipher operation', 'InvalidAccessError');
  }
  const invalidMode = cts && !info.name.endsWith('-cbc-cts') ? 'ctsMode'
    : xts && info.mode !== 'xts' ? 'xtsStandard' : undefined;
  if (invalidMode)
    throw R.codedError(new Error(name + ' does not support the ' + invalidMode + ' option'),
      'ERR_CRYPTO_UNSUPPORTED_OPERATION');
  const mode = info.name === 'chacha20-poly1305' ? info.name : info.mode;
  if (!core.ivLength(info.mode, vector.byteLength, info.ivLength ?? 0))
    throw R.codedError(new TypeError('Invalid initialization vector'), 'ERR_CRYPTO_INVALID_IV');
  const tag = core.tagLength(mode, supplied);
  if (tag < 0) {
    const description = supplied < 0 ? 'authTagLength required for ' + name :
      'Invalid authentication tag length: ' + supplied;
    throw R.codedError(new TypeError(description), 'ERR_CRYPTO_INVALID_AUTH_TAG');
  }
  const handle = dispatch(H.cipherOpen, name, secret, vector, encrypt, tag, cts, xts);
  cipherStates.set(owner, handle);
  owner._decoder = null;
  owner._options = options;
  owner[kHandle] = handle;
}

function LazyTransform() {}
Object.setPrototypeOf(LazyTransform.prototype, Transform.prototype);
Object.setPrototypeOf(LazyTransform, Transform);
for (const field of ['_readableState', '_writableState']) {
  Object.defineProperty(LazyTransform.prototype, field, {
    configurable: true,
    get() {
      Transform.call(this, this._options);
      return this[field];
    },
    set(value) {
      Object.defineProperty(this, field, { value, writable: true, enumerable: true, configurable: true });
    },
  });
}
function Cipheriv(cipher, key, iv, options) {
  if (!new.target) return new Cipheriv(cipher, key, iv, options);
  initialize(this, true, cipher, key, iv, options);
}
function Decipheriv(cipher, key, iv, options) {
  if (!new.target) return new Decipheriv(cipher, key, iv, options);
  initialize(this, false, cipher, key, iv, options);
}
function createCipheriv(cipher, key, iv, options) { return new Cipheriv(cipher, key, iv, options); }
function createDecipheriv(cipher, key, iv, options) { return new Decipheriv(cipher, key, iv, options); }

function step(self, op, ...args) {
  const handle = cipherStates.get(self);
  if (!handle) throw R.codedError(new TypeError('Invalid cipher receiver'), 'ERR_INVALID_THIS');
  return dispatch(H.cipherStep, handle, op, ...args);
}
function convert(self, data, encoding, final) {
  const buffer = Buffer.from(data);
  if (!encoding || encoding === 'buffer') return buffer;
  const decoder = self._decoder ??= new R.builtins.string_decoder.StringDecoder(encoding);
  if (decoder.encoding !== encoding && decoder.encoding !== R.bytes.encoding(String(encoding)))
    throw R.codedError(new TypeError("The argument 'outputEncoding' cannot be changed from '" +
      decoder.encoding + "'. Received " + inspect(encoding)), 'ERR_INVALID_ARG_VALUE');
  return final ? decoder.end(buffer) : decoder.write(buffer);
}
function update(data, inputEncoding, outputEncoding) {
  digestData(data, 'data');
  if (typeof data === 'string' && typeof inputEncoding === 'string' &&
      inputEncoding.toLowerCase() === 'hex' && data.length % 2)
    throw R.codedError(new TypeError("The argument 'encoding' is invalid for data of length " +
      data.length + ". Received '" + inputEncoding + "'"), 'ERR_INVALID_ARG_VALUE');
  const bytes = typeof data === 'string'
    ? input(data, Buffer.isEncoding(inputEncoding) ? inputEncoding : undefined)
    : derivationInput(data, 'data');
  return convert(this, step(this, UPDATE, bytes), outputEncoding, false);
}
function final(outputEncoding) {
  return convert(this, step(this, FINAL), outputEncoding, true);
}
function setAutoPadding(value) {
  step(this, PADDING, value === undefined || !!value);
  return this;
}
function getAuthTag() { return Buffer.from(step(this, GET_TAG)); }
function setAuthTag(value, encoding) {
  step(this, SET_TAG, cipherInput(value, 'buffer', encoding));
  return this;
}
function setAAD(value, options) {
  const bytes = cipherInput(value, 'aadbuf', options?.encoding);
  const length = optionalLength('plaintextLength', options?.plaintextLength);
  step(this, AAD, bytes, length);
  return this;
}
function _transform(chunk, encoding, done) {
  let result;
  try { result = Buffer.from(step(this, UPDATE, derivationInput(chunk, 'data'))); }
  catch (error) { return done(error); }
  done(null, result);
}
function _flush(done) {
  let result;
  try { result = Buffer.from(step(this, FINAL)); }
  catch (error) { return done(error); }
  done(null, result);
}
for (const ctor of [Cipheriv, Decipheriv]) {
  Object.setPrototypeOf(ctor, LazyTransform);
  Object.setPrototypeOf(ctor.prototype, LazyTransform.prototype);
  Object.assign(ctor.prototype, { _transform, _flush, update, final, setAutoPadding },
    ctor === Cipheriv ? {getAuthTag} : {setAuthTag}, {setAAD});
}
Object.assign(R.builtins.crypto, { Cipheriv, Decipheriv, createCipheriv, createDecipheriv,
  getCiphers, getCipherInfo });
