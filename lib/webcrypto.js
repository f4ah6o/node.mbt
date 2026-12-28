// Web Crypto validation and CryptoKey metadata live in this realm.
// Only the host sees key bytes during an operation on an opaque handle.
const core = R.crypto;
const { webKeys, SecretKeyObject, keyToken, raw, invalid, randomPrefix,
  typedAccessors, dataAccessors, derivationInput, PBKDF2Job, HKDFJob } = R.webCryptoBindings;
delete R.webCryptoBindings;
const { randomUUID, getRandomValues } = R.builtins.crypto;

const construct = Symbol('construct');
function brandError(type) {
  webType('Value of "this" must be of type ' + type, 'ERR_INVALID_THIS');
}
function cryptoKeySlots(receiver) {
  const record = webKeys.get(receiver);
  if (!record) brandError('CryptoKey');
  return record;
}
class CryptoKey {
  constructor(token = undefined, record) {
    if (token !== construct) webType('Illegal constructor', 'ERR_ILLEGAL_CONSTRUCTOR');
    record.descriptor ??= copyKeyAlgorithm(record.algorithm);
    webKeys.set(this, record);
  }
  get type() { return cryptoKeySlots(this).type ?? 'secret'; }
  get extractable() { return cryptoKeySlots(this).extractable; }
  get algorithm() { return cryptoKeySlots(this).algorithm; }
  get usages() { return cryptoKeySlots(this).usages; }
  [Symbol.for('nodejs.util.inspect.custom')](depth, options, inspect = R.builtins.util.inspect) {
    const key = cryptoKeySlots(this);
    if (depth < 0) return 'CryptoKey {}';
    const info = { type: key.type ?? 'secret', extractable: key.extractable,
      algorithm: key.algorithm, usages: key.usages };
    return 'CryptoKey ' + inspect(info, { ...options, depth });
  }
}
function nameOf(algorithm) {
  const object = algorithm !== null && (typeof algorithm === 'object' || typeof algorithm === 'function');
  const value = object ? algorithm.name : algorithm;
  if (object && value === undefined) webMissing('Algorithm', 'name');
  if (typeof value === 'symbol')
    webType(normalizePrefix + 'name in passed algorithm is a Symbol and cannot be converted to a string.');
  // Web Crypto compares algorithm identifiers with ASCII case folding.
  // Unicode uppercasing would alias the long s to an ASCII S.
  const name = String(value);
  if (/[^\x00-\x7f]/.test(name))
    throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
  return name.toUpperCase();
}
function requireHmac(name) {
  if (name !== 'HMAC') throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
}
function hmacUsages(mask) {
  return ['sign', 'verify'].filter(name => mask & core.usage(name));
}
function hmacParams(name, algorithm, extractable, usages, generate = false) {
  requireHmac(name);
  const hashInput = algorithm.hash;
  if (hashInput === undefined) webMissing(generate ? 'HmacKeyGenParams' : 'HmacImportParams', 'hash');
  const inputLength = algorithm.length;
  const length = inputLength === undefined ? undefined :
    webNumber(inputLength, normalizePrefix + 'length in passed algorithm');
  const [hash] = webDigestParameters(hashInput);
  if (hash.startsWith('SHAKE')) throw new DOMException('Only SHA hashes are supported in ' +
    (generate ? 'HmacKeyGenParams' : 'HmacImportParams'), 'NotSupportedError');
  if (!Array.isArray(usages)) invalid('keyUsages');
  let permissions = 0;
  for (const name of usages) {
    const permission = core.usage(String(name));
    if (!permission) throw new DOMException('Unsupported key usage', 'SyntaxError');
    permissions |= permission;
  }
  if (!permissions) throw new DOMException('Usages cannot be empty', 'SyntaxError');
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
    name: 'HMAC', handle, hash, bits, extractable, permissions, usages: hmacUsages(permissions),
    algorithm: { name: 'HMAC', length: bits, hash: {name: hash.startsWith('SHA3-') ? hash : 'SHA-' + hash.slice(3)} },
  });
}
function keyRecord(key) {
  const record = webKeys.get(key);
  if (!record) invalid('key');
  return record;
}
function webMac(algorithm, key, data, usage) {
  requireHmac(nameOf(algorithm));
  const record = keyRecord(key);
  if (record.name !== 'HMAC') throw new DOMException('Key algorithm mismatch', 'InvalidAccessError');
  if (!(record.permissions & core.usage(usage))) {
    throw new DOMException('Unable to use this key to ' + usage, 'InvalidAccessError');
  }
  const message = raw(data);
  const handle = H.digestBegin(record.hash, record.handle);
  H.digestStep(handle, 0, message);
  return H.digestStep(handle, 1, -1);
}
const digestPrefix = "Failed to execute 'digest' on 'SubtleCrypto': ";
const normalizePrefix = 'Failed to normalize algorithm: ';
const experimentalHashes = new Set();

function webType(message, code = 'ERR_INVALID_ARG_TYPE') {
  throw R.codedError(new TypeError(message), code);
}
function webMissing(dictionary, field) {
  webType(normalizePrefix + "passed algorithm cannot be converted to '" + dictionary +
    "' because '" + field + "' is required in '" + dictionary + "'.", 'ERR_MISSING_OPTION');
}
function webBuffer(value, where) {
  const types = R.builtins.util.types;
  if (types.isArrayBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) {
    const getter = types.isDataView(value) ? dataAccessors[0] : typedAccessors[0];
    if (types.isSharedArrayBuffer(getter.call(value)))
      webType(where + ' is a view on a SharedArrayBuffer, which is not allowed.');
    return derivationInput(value, 'data');
  }
  webType(where + ' is not instance of ArrayBuffer, Buffer, TypedArray, or DataView.');
}
function warnExperimental(name) {
  if (experimentalHashes.has(name)) return;
  experimentalHashes.add(name);
  process.emitWarning('The ' + name +
    ' Web Crypto API algorithm is an experimental feature and might change at any time',
    'ExperimentalWarning');
}
function webHashName(name) {
  const hash = core.web(name);
  if (!hash) throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
  if (hash.startsWith('SHA3-')) warnExperimental(hash);
  if (hash.startsWith('SHAKE')) warnExperimental('c' + hash);
  return hash;
}
function webOutputLength(value) {
  if (value === undefined) webMissing('CShakeParams', 'outputLength');
  const where = normalizePrefix + 'outputLength in passed algorithm';
  const bits = webNumber(value, where);
  if (bits % 8) throw new DOMException('Invalid CShakeParams outputLength', 'NotSupportedError');
  return bits / 8;
}
function webDigestParameters(algorithm) {
  const hash = webHashName(nameOf(algorithm));
  if (!hash.startsWith('SHAKE')) return [hash, -1];
  // This provider implements SHAKE. Without a function name or customization
  // cSHAKE is exactly the corresponding SHAKE operation. Nonempty parameters
  // require provider support for cSHAKE, so they must never be discarded.
  for (const field of ['customization', 'functionName']) {
    const parameter = algorithm[field];
    if (parameter === undefined) continue;
    const buf = webBuffer(parameter, normalizePrefix + field + ' in passed algorithm');
    if (new Uint8Array(buf).byteLength)
      throw new DOMException('Unsupported CShakeParams ' + field, 'NotSupportedError');
  }
  return [hash, webOutputLength(algorithm.outputLength)];
}

class HashJob {}
function queueWebDigest(hash, bytes, length) {
  return new Promise((resolve, reject) => {
    const dispatch = (error, result) => error ? reject(error) : resolve(result);
    H.digestAsync(hash, bytes, length, (error, result) => complete(error, result));
    R.asyncOwners.set(dispatch, new HashJob());
    const complete = R.captureAsync(dispatch, 'HASHREQUEST');
  });
}

const keyUsages = ['encrypt', 'decrypt', 'sign', 'verify', 'deriveKey', 'deriveBits',
  'wrapKey', 'unwrapKey', 'encapsulateBits', 'decapsulateBits', 'encapsulateKey', 'decapsulateKey'];
const kdfNames = new Set(['HKDF', 'PBKDF2']);
const aesNames = new Set(['AES-CTR', 'AES-CBC', 'AES-GCM', 'AES-KW', 'AES-OCB']);

function webPrefix(method) {
  return "Failed to execute '" + method + "' on 'SubtleCrypto': ";
}
function webNumber(value, where, max = 0xffffffff) {
  if (typeof value === 'symbol' || typeof value === 'bigint')
    webType(where + ' is a ' + (typeof value === 'symbol' ? 'Symbol' : 'BigInt') +
      ' and cannot be converted to a number.');
  const n = Math.trunc(+value);
  if (!Number.isFinite(n)) webType(where + ' is not a finite number.');
  if (n < 0 || n > max)
    webType(where + ' is outside the expected range of 0 to ' + max + '.', 'ERR_OUT_OF_RANGE');
  return n + 0;
}
function webUsageList(usages, method) {
  const index = method === 'generateKey' ? '3rd' : method === 'getPublicKey' ? '2nd' : '5th';
  const where = webPrefix(method) + index + ' argument';
  // Web IDL reads @@iterator once and converts each value before taking
  // another step. In particular a later getter must not mask a bad usage.
  const isObject = value => value != null && (typeof value === 'object' || typeof value === 'function');
  const fail = () => webType(where + ' cannot be converted to sequence.');
  const iter = isObject(usages) && usages[Symbol.iterator];
  if (typeof iter !== 'function') fail();
  const iterator = Reflect.apply(iter, usages, []);
  if (!isObject(iterator)) fail();
  const next = iterator.next;
  if (typeof next !== 'function') fail();
  const names = [];
  for (;;) {
    const step = Reflect.apply(next, iterator, []);
    if (!isObject(step)) fail();
    if (step.done) break;
    const value = step.value;
    if (typeof value === 'symbol')
      webType(where + '[' + names.length + '] is a Symbol and cannot be converted to a string.');
    const usage = String(value);
    if (!keyUsages.includes(usage))
      webType(where + '[' + names.length + "] '" + usage + "' is not a valid enum value of type KeyUsage.",
        'ERR_INVALID_ARG_VALUE');
    names.push(usage);
  }
  return keyUsages.filter(usage => names.includes(usage));
}
function checkUsages(name, requested, allowed, generate = false) {
  if (requested.some(usage => !allowed.includes(usage)))
    throw new DOMException('Unsupported key usage for a ' + name + ' key', 'SyntaxError');
  if (!requested.length)
    throw new DOMException('Usages cannot be empty when ' + (generate ? 'creating' : 'importing') +
      ' a secret key.', 'SyntaxError');
}
function webSecret(name, handle, bits, extractable, usages) {
  // Never authorize an operation against application-mutable key metadata.
  const algorithm = bits == null ? {name} : {name, length: bits};
  return new CryptoKey(construct, { name, handle, bits, extractable: !!extractable, algorithm,
    usages: usages.slice(), permissions: usages.join(',') });
}
function importBaseKey(name, format, data, extractable, usages) {
  if (format !== 'raw' && format !== 'raw-secret')
    throw new DOMException('Unable to import ' + name + ' using ' + format + ' format', 'NotSupportedError');
  if (extractable) throw new DOMException(name + ' keys are not extractable', 'SyntaxError');
  checkUsages(name, usages, ['deriveBits', 'deriveKey']);
  const input = webBuffer(data, webPrefix('importKey') + '2nd argument');
  return webSecret(name, H.secretKey(input), null, false, usages);
}
function normalizeKdf(algorithm) {
  const name = nameOf(algorithm);
  if (!kdfNames.has(name)) throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
  const hkdf = name === 'HKDF', dict = hkdf ? 'HkdfParams' : 'Pbkdf2Params';
  const take = field => {
    const value = algorithm[field];
    if (value === undefined) webMissing(dict, field);
    return value;
  };
  const hashInput = take('hash');
  const info = hkdf ? webBuffer(take('info'), normalizePrefix + 'info in passed algorithm') : null;
  const iterations = hkdf ? 0 : webNumber(take('iterations'), normalizePrefix + 'iterations in passed algorithm');
  const salt = webBuffer(take('salt'), normalizePrefix + 'salt in passed algorithm');
  const [hash] = webDigestParameters(hashInput);
  if (hash.startsWith('SHAKE')) throw new DOMException('Only SHA hashes are supported in ' + dict, 'NotSupportedError');
  if (hkdf && new Uint8Array(info).byteLength > 1024)
    throw new DOMException('algorithm.info must be at most 1024 bytes', 'OperationError');
  return { name, hash, info, iterations, salt };
}
function checkBitLength(params, length) {
  if (length === null) throw new DOMException('length cannot be null', 'OperationError');
  if (length % 8) throw new DOMException('length must be a multiple of 8', 'OperationError');
  if (params.name === 'HKDF') {
    const sizes = { SHA1:160, SHA256:256, SHA384:384, SHA512:512,
      'SHA3-256':256, 'SHA3-384':384, 'SHA3-512':512 };
    if (length > 255 * sizes[params.hash])
      throw new DOMException('length exceeds the maximum derived bit length', 'OperationError');
  } else {
    if (!params.iterations) throw new DOMException('iterations cannot be zero', 'OperationError');
    if (length && params.iterations > 0x7fffffff)
      throw new DOMException('iterations exceeds the implementation limit', 'OperationError');
  }
}
function webDerivation(params, record, length, usage) {
  if (record.name !== params.name) throw new DOMException('Key algorithm mismatch', 'InvalidAccessError');
  if (!record.permissions.split(',').includes(usage))
    throw new DOMException('baseKey does not have ' + usage + ' usage', 'InvalidAccessError');
  checkBitLength(params, length);
  if (length === 0) return Promise.resolve(new ArrayBuffer(0));
  const hkdf = params.name === 'HKDF';
  const job = hkdf ? new HKDFJob() : new PBKDF2Job();
  return new Promise((resolve, reject) => {
    const dispatch = (error, result) => error
      ? reject(new DOMException('The operation failed for an operation-specific reason', 'OperationError'))
      : resolve(result);
    const start = hkdf ? H.hkdf : H.pbkdf2;
    const status = start(record.handle, params.salt, hkdf ? params.info : params.iterations,
      length / 8, params.hash, (error, result) => complete(error, result));
    if (status === null || status === false)
      throw new DOMException('Unable to initialize key derivation', 'OperationError');
    R.asyncOwners.set(dispatch, job);
    const complete = R.captureAsync(dispatch, hkdf ? 'DERIVEBITSREQUEST' : 'PBKDF2REQUEST');
  });
}
function derivedKeySpec(algorithm, extractable, usages, name = nameOf(algorithm)) {
  if (name === 'HMAC') {
    const params = hmacParams(name, algorithm, extractable, usages);
    if (params.length === 0)
      webType("The property 'algorithm.length' must not be zero. Received 0", 'ERR_INVALID_ARG_VALUE');
    const bits = params.length ?? core.block(params.hash);
    if (!bits) throw new DOMException('Explicit algorithm length member is required', 'NotSupportedError');
    return { bits, wrap: handle => webHmacKey(handle, params) };
  }
  if (!aesNames.has(name)) throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
  const bits = aesKeyLength(algorithm);
  aesUsages(name, usages, false);
  return { bits, wrap: handle => webSecret(name, handle, bits, extractable, usages) };
}
function aesKeyLength(algorithm, name, usages) {
  const length = algorithm.length;
  if (length === undefined) webMissing('AesKeyGenParams', 'length');
  const bits = webNumber(length, normalizePrefix + 'length in passed algorithm', 65535);
  if (usages?.length) aesUsages(name, usages, true);
  if (![128,192,256].includes(bits))
    throw new DOMException('AES key length must be 128, 192, or 256 bits', 'OperationError');
  return bits;
}
function requireKey(key, method) {
  const record = webKeys.get(key);
  if (!record) webType(webPrefix(method) + '2nd argument is not of type CryptoKey.');
  return record;
}
function supportsOperation(op, algorithm, third) {
  if (op === 'digest') { webDigestParameters(algorithm); return true; }
  if (op === 'deriveBits' || op === 'deriveKey') {
    const params = normalizeKdf(algorithm);
    if (op === 'deriveKey') {
      const target = nameOf(third);
      const usages = target === 'HMAC' ? ['sign'] : target === 'AES-KW' ? ['wrapKey'] : ['encrypt'];
      third = derivedKeySpec(third, false, usages, target).bits;
    }
    if (typeof third !== 'number') return false;
    checkBitLength(params, third);
    return true;
  }
  const name = nameOf(algorithm);
  if (name === 'HMAC') {
    if (['sign', 'verify', 'exportKey'].includes(op)) return true;
    if (op === 'generateKey' || op === 'importKey') {
      const params = hmacParams(name, algorithm, false, ['sign'], op === 'generateKey');
      return params.length !== 0 && (op === 'importKey' || !!params.length || !!core.block(params.hash));
    }
  }
  if (aesNames.has(name)) {
    if (['encrypt', 'decrypt', 'wrapKey', 'unwrapKey'].includes(op)) {
      validateCipher(cipherParameters(algorithm, op.endsWith('Key'), name));
      return true;
    }
    if (op === 'generateKey') { aesKeyLength(algorithm); return true; }
    return op === 'importKey' || op === 'exportKey';
  }
  if (pairNames.has(name)) {
    if (op === 'generateKey') { validatePairSpec(asymmetricSpec(algorithm, pairNames.get(name))); return true; }
    return op === 'exportKey' || op === 'getPublicKey';
  }
  if (kdfNames.has(name)) return op === 'importKey';
  return false;
}

const pairNames = new Map([
  ['ECDH', 'ECDH'], ['ECDSA', 'ECDSA'], ['RSA-PSS', 'RSA-PSS'], ['RSA-OAEP', 'RSA-OAEP'],
  ['RSASSA-PKCS1-V1_5', 'RSASSA-PKCS1-v1_5'], ['ED25519', 'Ed25519'], ['X25519', 'X25519'],
]);
const webCurves = new Map([['P-256', 'prime256v1'], ['P-384', 'secp384r1'], ['P-521', 'secp521r1']]);
class EcKeyPairGenJob {}
class RsaKeyPairGenJob {}
class NamedKeyPairGenJob {}
class SecretKeyGenJob {}

function keyGenerationJob(resource, type, start) {
  return new Promise((resolve, reject) => {
    const dispatch = (error, handle) => error
      ? reject(new DOMException('The operation failed for an operation-specific reason', 'OperationError'))
      : resolve(handle);
    start((error, handle) => complete(error, handle));
    R.asyncOwners.set(dispatch, resource);
    const complete = R.captureAsync(dispatch, type);
  });
}
function generateSecret(bits) {
  return keyGenerationJob(new SecretKeyGenJob(), 'KEYGENREQUEST',
    callback => H.secretGenerateAsync(Math.ceil(bits / 8), callback));
}
function asymmetricSpec(algorithm, name) {
  if (name === 'ECDSA' || name === 'ECDH') {
    const curve = algorithm.namedCurve;
    if (curve === undefined) webMissing('EcKeyGenParams', 'namedCurve');
    const namedCurve = String(curve);
    return { provider: 'EC', Job: EcKeyPairGenJob, curve: webCurves.get(namedCurve),
      algorithm: {name, namedCurve} };
  }
  if (name.startsWith('RSA')) {
    const length = algorithm.modulusLength;
    if (length === undefined) webMissing('RsaHashedKeyGenParams', 'modulusLength');
    const bits = webNumber(length, normalizePrefix + 'modulusLength in passed algorithm');
    const supplied = algorithm.publicExponent;
    if (supplied === undefined) webMissing('RsaHashedKeyGenParams', 'publicExponent');
    if (!R.builtins.util.types.isUint8Array(supplied))
      webType(normalizePrefix + 'publicExponent in passed algorithm is not an Uint8Array object.');
    const publicExponent = new Uint8Array(webBuffer(supplied, normalizePrefix +
      'publicExponent in passed algorithm')).slice();
    const descriptor = algorithm.hash;
    if (descriptor === undefined) webMissing('RsaHashedKeyGenParams', 'hash');
    const [hash] = webDigestParameters(descriptor);
    if (hash.startsWith('SHAKE'))
      throw new DOMException('Only SHA hashes are supported in RsaHashedKeyGenParams', 'NotSupportedError');
    return { provider: 'RSA', Job: RsaKeyPairGenJob, bits, hash,
      algorithm: { name, modulusLength: bits, publicExponent,
        hash: {name: hash.startsWith('SHA3-') ? hash : 'SHA-' + hash.slice(3)} } };
  }
  return { provider: name.toUpperCase(), Job: NamedKeyPairGenJob, algorithm: {name} };
}
// Web IDL conversion comes first. Next check whether each usage belongs
// to the algorithm, then check the curve or the numeric provider limits.
function validatePairSpec(spec) {
  if (spec.provider === 'EC' && !spec.curve)
    throw new DOMException('Unrecognized namedCurve', 'NotSupportedError');
  if (spec.provider !== 'RSA') return;
  if (spec.bits < 512)
    throw new DOMException('algorithm.modulusLength must be at least 512', 'OperationError');
  if (spec.bits > 0x7fffffff)
    throw new DOMException('algorithm.modulusLength exceeds the implementation limit', 'OperationError');
  let exponent = 0;
  for (const value of spec.algorithm.publicExponent) {
    exponent = exponent * 256 + value;
    if (exponent > 0xffffffff)
      throw new DOMException('algorithm.publicExponent must fit in an unsigned 32-bit integer', 'OperationError');
  }
  if (exponent < 3)
    throw new DOMException('algorithm.publicExponent must be at least 3', 'OperationError');
  if (!(exponent & 1))
    throw new DOMException('algorithm.publicExponent must be odd', 'OperationError');
  spec.exponent = exponent;
}
function pairPermissions(name, usages) {
  let pub = ['verify'], priv = ['sign'];
  if (name === 'ECDH' || name === 'X25519') {
    pub = []; priv = ['deriveKey', 'deriveBits'];
  } else if (name === 'RSA-OAEP') {
    pub = ['encrypt', 'wrapKey']; priv = ['decrypt', 'unwrapKey'];
  }
  if (usages.some(usage => !pub.includes(usage) && !priv.includes(usage)))
    throw new DOMException('Unsupported key usage for ' + name + ' key', 'SyntaxError');
  const privateUsages = priv.filter(usage => usages.includes(usage));
  return [pub.filter(usage => usages.includes(usage)), privateUsages];
}
function copyKeyAlgorithm(algorithm) {
  const copy = { ...algorithm };
  if (algorithm.hash) copy.hash = { ...algorithm.hash };
  if (algorithm.publicExponent) copy.publicExponent = algorithm.publicExponent.slice();
  return copy;
}
function webAsymmetricKey(type, handle, spec, extractable, usages) {
  const { name, namedCurve } = spec.algorithm;
  return new CryptoKey(construct, { name, type, handle, namedCurve, hash: spec.hash,
    extractable: !!extractable, permissions: usages.join(','), usages,
    algorithm: copyKeyAlgorithm(spec.algorithm) });
}
async function generateAsymmetric(algorithm, name, extractable, usages) {
  const spec = asymmetricSpec(algorithm, name);
  const [pub, priv] = pairPermissions(name, usages);
  validatePairSpec(spec);
  if (!priv.length)
    throw new DOMException('Usages cannot be empty when creating a key.', 'SyntaxError');
  const pair = await keyGenerationJob(new spec.Job(), 'KEYPAIRGENREQUEST', callback =>
    H.keyPair(spec.provider, spec.curve || '', spec.bits || 0, spec.exponent || 0, callback));
  return {
    publicKey: webAsymmetricKey('public', pair[0], spec, true, pub),
    privateKey: webAsymmetricKey('private', pair[1], spec, extractable, priv),
  };
}
function aesUsages(name, usages, generate) {
  if (name === 'AES-OCB') warnExperimental(name);
  const allowed = name === 'AES-KW' ? ['wrapKey','unwrapKey'] : ['encrypt','decrypt','wrapKey','unwrapKey'];
  if (usages.some(usage => !allowed.includes(usage)))
    throw new DOMException('Unsupported key usage for ' + name + ' key', 'SyntaxError');
  if (!usages.length) throw new DOMException(generate ? 'Usages cannot be empty when creating a key.' :
    'Usages cannot be empty when importing a secret key.', 'SyntaxError');
}
function aesJwkName(name, bits) {
  return 'A' + bits + name.slice(4);
}
function importAes(name, format, data, extractable, usages) {
  aesUsages(name, usages, false);
  let bytes, decoded;
  if (format === 'jwk') {
    const { k, kty, alg, ext, use, key_ops: ops } = data ?? {};
    if (kty !== 'oct' || typeof k !== 'string' || !/^[A-Za-z0-9_-]+$/.test(k) ||
        (ext !== undefined && typeof ext !== 'boolean') || (ext === false && extractable) ||
        (use !== undefined && use !== 'enc') || (ops !== undefined &&
        (!Array.isArray(ops) || new Set(ops).size !== ops.length || usages.some(u => !ops.includes(u)))))
      throw new DOMException('Invalid JWK AES key', 'DataError');
    decoded = Buffer.from(k, 'base64url');
    if (alg !== undefined && alg !== aesJwkName(name, decoded.length * 8)) {
      decoded.fill(0);
      throw new DOMException('JWK "alg" does not match the requested algorithm', 'DataError');
    }
    bytes = raw(decoded);
  } else if (format === 'raw-secret' || (format === 'raw' && name !== 'AES-OCB')) {
    bytes = webBuffer(data, webPrefix('importKey') + '2nd argument');
  } else {
    throw new DOMException('Unable to import ' + name + ' using ' + format + ' format', 'NotSupportedError');
  }
  try {
    const bits = new Uint8Array(bytes).byteLength * 8;
    if (![128,192,256].includes(bits)) throw new DOMException('Invalid key length', 'DataError');
    return webSecret(name, H.secretKey(bytes), bits, extractable, usages);
  } finally {
    if (decoded) { decoded.fill(0); new Uint8Array(bytes).fill(0); }
  }
}

function exportWebKey(format, key) {
  const record = keyRecord(key);
  if (!record.extractable) throw new DOMException('key is not extractable', 'InvalidAccessError');
  if (record.type) {
    if (record.type === 'private' && format === 'pkcs8')
      return H.x509ExportPrivate(record.handle, true, true, null, null);
    const info = H.x509KeyInfo(record.handle);
    if (record.type === 'public' && format === 'spki') return info.spki;
    if (record.type === 'public' && (format === 'raw' || format === 'raw-public') && info.pubkey)
      return info.pubkey;
    throw new DOMException('Unsupported asymmetric export format', 'NotSupportedError');
  }
  if (format === 'raw' && record.name === 'AES-OCB')
    throw new DOMException('Unable to export AES-OCB secret key using raw format', 'NotSupportedError');
  if (format === 'raw' || format === 'raw-secret') return H.secretExport(record.handle);
  if (aesNames.has(record.name)) {
    if (format !== 'jwk') throw new DOMException('Unsupported AES export format', 'NotSupportedError');
    const secret = new SecretKeyObject(keyToken, record.handle);
    return { key_ops: record.permissions.split(','), ext: true, alg: aesJwkName(record.name, record.bits),
      ...secret.export({format:'jwk'}) };
  }
  if (format !== 'jwk') throw new DOMException('Unsupported HMAC export format', 'NotSupportedError');
  const secret = new SecretKeyObject(keyToken, record.handle);
  return {
    key_ops: hmacUsages(record.permissions), ext: true,
    ...(record.hash.startsWith('SHA3-') ? {} : {alg: 'HS' + record.hash.slice(3)}),
    ...secret.export({format:'jwk'}),
  };
}

const cipherModes = ['AES-CTR', 'AES-CBC', 'AES-GCM', 'AES-OCB', 'AES-KW'];
const emptyBytes = new ArrayBuffer(0);
class AESCipherJob {}
function cipherParameters(algorithm, wrapping, name = nameOf(algorithm)) {
  const mode = cipherModes.indexOf(name);
  if (mode < 0 || (name === 'AES-KW' && !wrapping))
    throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
  if (name === 'AES-OCB') warnExperimental(name);
  const params = { name, mode, iv: emptyBytes, aad: emptyBytes, tag: 0, bits: 0 };
  if (name === 'AES-KW') return params;
  const ctr = name === 'AES-CTR', cbc = name === 'AES-CBC';
  const dict = ctr ? 'AesCtrParams' : cbc ? 'AesCbcParams' : 'AeadParams';
  const field = ctr ? 'counter' : 'iv';
  const additional = (ctr || cbc) ? undefined : algorithm.additionalData;
  if (additional !== undefined)
    params.aad = webBuffer(additional, normalizePrefix + 'additionalData in passed algorithm');
  const iv = algorithm[field];
  if (iv === undefined) webMissing(dict, field);
  params.iv = webBuffer(iv, normalizePrefix + field + ' in passed algorithm');
  const size = new Uint8Array(params.iv).byteLength;
  if ((ctr || cbc) && size !== 16)
    throw new DOMException('algorithm.' + field + ' must contain exactly 16 bytes', 'OperationError');
  if (name === 'AES-OCB' && size > 15)
    throw new DOMException('AES-OCB algorithm.iv must be no more than 15 bytes', 'OperationError');
  if (ctr) {
    const length = algorithm.length;
    if (length === undefined) webMissing(dict, 'length');
    params.bits = webNumber(length, normalizePrefix + 'length in passed algorithm', 255);
  } else if (!cbc) {
    const requested = algorithm.tagLength;
    const bits = requested === undefined ? 128 :
      webNumber(requested, normalizePrefix + 'tagLength in passed algorithm', 255);
    const permitted = name === 'AES-OCB' ? [64,96,128] : [32,64,96,104,112,120,128];
    if (!permitted.includes(bits))
      throw new DOMException(bits + ' is not a valid ' + name + ' tag length', 'OperationError');
    params.tag = bits / 8;
  }
  return params;
}
function validateCipher(params) {
  if (params.name === 'AES-CTR' && (params.bits < 1 || params.bits > 128))
    throw new DOMException('AES-CTR algorithm.length must be between 1 and 128', 'OperationError');
}
function permitCipher(params, key, usage) {
  const record = requireKey(key, usage);
  if (record.name !== params.name) throw new DOMException('Key algorithm mismatch', 'InvalidAccessError');
  if (!record.permissions.split(',').includes(usage))
    throw new DOMException('Unable to use this key to ' + usage, 'InvalidAccessError');
  validateCipher(params);
  return record;
}
function queueCipher(params, record, input, encrypt) {
  return new Promise((resolve, reject) => {
    const dispatch = (error, result) => error
      ? reject(new DOMException('The operation failed for an operation-specific reason', 'OperationError'))
      : resolve(result);
    H.cipher(params.mode, record.handle, input, params.iv, params.aad, params.tag, params.bits, encrypt,
      (error, output) => complete(error, output));
    R.asyncOwners.set(dispatch, new AESCipherJob());
    const complete = R.captureAsync(dispatch, 'CIPHERREQUEST');
  });
}
function webCipher(algorithm, key, data, method) {
  const bytes = webBuffer(data, webPrefix(method) + '3rd argument');
  const params = cipherParameters(algorithm, false);
  return queueCipher(params, permitCipher(params, key, method), bytes, method === 'encrypt');
}
const stringifyJwk = JSON.stringify;
const parseJwk = JSON.parse;
function wrappedMaterial(format, key, mode) {
  const exported = exportWebKey(format, key);
  if (format !== 'jwk') return exported;
  // An inherited toJSON hook must not receive internally exported material.
  Object.setPrototypeOf(exported, null);
  if (exported.key_ops) Object.setPrototypeOf(exported.key_ops, null);
  let json = stringifyJwk(exported);
  if (mode === 'AES-KW') json += ' '.repeat((8 - json.length % 8) % 8);
  return raw(Buffer.from(json));
}

class SubtleCrypto {
  encrypt(algorithm, key, data) {
    return webCipher(algorithm, key, data, 'encrypt');
  }
  decrypt(algorithm, key, data) {
    return webCipher(algorithm, key, data, 'decrypt');
  }
  wrapKey(format, key, wrappingKey, wrapAlgorithm) {
    const params = cipherParameters(wrapAlgorithm, true);
    const record = permitCipher(params, wrappingKey, 'wrapKey');
    const input = wrappedMaterial(format, key, params.name);
    try { return queueCipher(params, record, input, true); }
    finally { new Uint8Array(input).fill(0); }
  }
  async unwrapKey(format, wrappedKey, unwrappingKey, unwrapAlgorithm,
                  unwrappedKeyAlgorithm, extractable, keyUsages) {
    const bytes = webBuffer(wrappedKey, webPrefix('unwrapKey') + '2nd argument');
    const params = cipherParameters(unwrapAlgorithm, true);
    const record = permitCipher(params, unwrappingKey, 'unwrapKey');
    const input = await queueCipher(params, record, bytes, false);
    try {
      let data = input;
      if (format === 'jwk') {
        try { data = parseJwk(Buffer.from(input).toString('utf8')); }
        catch { throw new DOMException('Invalid wrapped JWK key', 'DataError'); }
      }
      return await Reflect.apply(importWebKey, subtle,
        [format, data, unwrappedKeyAlgorithm, extractable, keyUsages]);
    } finally { new Uint8Array(input).fill(0); }
  }
  static supports(operation, algorithm, third = undefined) {
    const prefix = webPrefix('supports');
    if (arguments.length < 2)
      webType(prefix + '2 arguments required, but only ' + arguments.length + ' present.', 'ERR_MISSING_ARGS');
    for (const [n, value] of [operation, algorithm, third].entries()) {
      if (typeof value === 'symbol') webType(prefix + ['1st','2nd','3rd'][n] +
        ' argument is a Symbol and cannot be converted to a string.');
    }
    if (typeof third === 'number') third = webNumber(third, prefix + '3rd argument');
    const op = String(operation);
    try { return supportsOperation(op, algorithm, third); }
    catch { return false; }
  }
  deriveBits(algorithm, baseKey, length = null) {
    const record = requireKey(baseKey, 'deriveBits');
    const bits = length === null ? null : webNumber(length, webPrefix('deriveBits') + '3rd argument');
    return webDerivation(normalizeKdf(algorithm), record, bits, 'deriveBits');
  }
  async deriveKey(algorithm, baseKey, derivedKeyType, extractable, keyUsages) {
    const record = requireKey(baseKey, 'deriveKey');
    const usages = webUsageList(keyUsages, 'deriveKey');
    const params = normalizeKdf(algorithm);
    const target = derivedKeySpec(derivedKeyType, extractable, usages);
    const material = await webDerivation(params, record, target.bits, 'deriveKey');
    try { return target.wrap(H.secretKey(material)); }
    finally { new Uint8Array(material).fill(0); }
  }
  constructor(token = undefined) { if (token !== construct) webType('Illegal constructor', 'ERR_ILLEGAL_CONSTRUCTOR'); }
  digest(algorithm, data) {
    if (typeof algorithm === 'symbol')
      webType(digestPrefix + '1st argument is a Symbol and cannot be converted to a string.');
    const bytes = webBuffer(data, digestPrefix + '2nd argument');
    const [hash, length] = webDigestParameters(algorithm);
    return queueWebDigest(hash, bytes, length);
  }
  async generateKey(algorithm, extractable, usages) {
    if (typeof algorithm === 'symbol')
      webType(webPrefix('generateKey') + '1st argument is a Symbol and cannot be converted to a string.');
    usages = webUsageList(usages, 'generateKey');
    const name = nameOf(algorithm);
    if (pairNames.has(name)) return generateAsymmetric(algorithm, pairNames.get(name), extractable, usages);
    if (aesNames.has(name)) {
      const bits = aesKeyLength(algorithm, name, usages);
      if (!usages.length) aesUsages(name, usages, true);
      return webSecret(name, await generateSecret(bits), bits, extractable, usages);
    }
    const params = hmacParams(name, algorithm, extractable, usages, true);
    if (params.hash.startsWith('SHA3-') && params.length === undefined)
      throw new DOMException('Explicit algorithm length member is required', 'NotSupportedError');
    const bits = params.length ?? core.block(params.hash);
    if (!bits) throw new DOMException('Invalid HMAC key length', 'OperationError');
    return webHmacKey(await generateSecret(bits), params);
  }
  async importKey(format, data, algorithm, extractable, usages) {
    if (data != null && typeof data !== 'object')
      webType(webPrefix('importKey') + '2nd argument cannot be converted to a dictionary');
    if (typeof algorithm === 'symbol')
      webType(webPrefix('importKey') + '3rd argument is a Symbol and cannot be converted to a string.');
    usages = webUsageList(usages, 'importKey');
    const name = nameOf(algorithm);
    if (aesNames.has(name)) return importAes(name, format, data, extractable, usages);
    if (kdfNames.has(name)) return importBaseKey(name, format, data, extractable, usages);
    const params = hmacParams(name, algorithm, extractable, usages);
    if (format === 'raw' || format === 'raw-secret')
      return webHmacKey(H.secretKey(webBuffer(data, webPrefix('importKey') + '2nd argument')), params);
    if (format !== 'jwk') throw new DOMException('Unsupported HMAC import format', 'NotSupportedError');
    const { kty, k, alg, ext, use, key_ops: ops } = data ?? {};
    if (kty !== 'oct' || typeof k !== 'string' || !/^[A-Za-z0-9_-]+$/.test(k) ||
        (alg !== undefined && (params.hash.startsWith('SHA3-') || alg !== 'HS' + params.hash.slice(3))) ||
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
  async exportKey(format, key) { return exportWebKey(format, key); }
  async sign(algorithm, key, data) {
    return webMac(algorithm, key, data, 'sign');
  }
  async verify(algorithm, key, signature, data) {
    const actual = raw(signature);
    const expected = webMac(algorithm, key, data, 'verify');
    try { return expected.byteLength === actual.byteLength && H.timingSafeEqual(expected, actual); }
    finally { new Uint8Array(expected).fill(0); }
  }
  async getPublicKey(key, keyUsages) {
    const record = webKeys.get(key);
    if (!record) webType(webPrefix('getPublicKey') + '1st argument is not of type CryptoKey.');
    const usages = webUsageList(keyUsages, 'getPublicKey');
    if (record.type !== 'private') throw new DOMException('key must be a private key',
      record.type === 'public' ? 'InvalidAccessError' : 'NotSupportedError');
    const [allowed, privateOnly] = pairPermissions(record.name, usages);
    if (privateOnly.length)
      throw new DOMException('Unsupported key usage for ' + record.name + ' key', 'SyntaxError');
    // Re-import only the public SPKI, including for a non-extractable
    // private key. Do not share the private handle or mutable metadata.
    const spki = new Uint8Array(H.x509KeyInfo(record.handle).spki);
    const handle = H.x509ImportPublic(spki, true);
    return webAsymmetricKey('public', handle,
      { algorithm: record.descriptor, hash: record.hash }, true, allowed);
  }
}
// Web IDL presents ordinary methods. Brand errors and too few arguments
// reject a Promise before conversion of any user-provided object.
for (const name of ['encrypt', 'decrypt', 'sign', 'verify', 'digest', 'generateKey', 'deriveKey',
                    'deriveBits', 'importKey', 'exportKey', 'wrapKey', 'unwrapKey', 'getPublicKey']) {
  const implementation = SubtleCrypto.prototype[name];
  const required = implementation.length;
  const operation = {
    [name](...args) {
      try {
        if (this !== subtle) brandError('SubtleCrypto');
        if (args.length < required)
          webType(webPrefix(name) + required + ' arguments required, but only ' + args.length + ' present.',
            'ERR_MISSING_ARGS');
        return Reflect.apply(implementation, this, args);
      } catch (error) { return Promise.reject(error); }
    }
  }[name];
  Object.defineProperty(operation, 'length', { value: required });
  Object.defineProperty(SubtleCrypto.prototype, name, { enumerable: true, value: operation });
}
Object.defineProperty(SubtleCrypto, 'supports', {enumerable:true});
const importWebKey = SubtleCrypto.prototype.importKey;
const subtle = new SubtleCrypto(construct);
class Crypto {
  constructor(token = undefined) { if (token !== construct) webType('Illegal constructor', 'ERR_ILLEGAL_CONSTRUCTOR'); }
  get subtle() {
    if (this !== webcrypto) brandError('Crypto');
    return subtle;
  }
  getRandomValues(array) {
    if (this !== webcrypto) brandError('Crypto');
    if (!arguments.length)
      throw R.codedError(new TypeError(randomPrefix +
        '1 argument required, but only 0 present.'), 'ERR_MISSING_ARGS');
    return getRandomValues(array);
  }
  randomUUID() {
    if (this !== webcrypto) brandError('Crypto');
    return randomUUID();
  }
}
for (const ctor of [Crypto, CryptoKey, SubtleCrypto])
  Object.defineProperty(ctor.prototype, Symbol.toStringTag, { value: ctor.name, configurable: true });
for (const name of ['type', 'extractable', 'algorithm', 'usages'])
  Object.defineProperty(CryptoKey.prototype, name, { enumerable: true });
for (const name of ['subtle', 'getRandomValues', 'randomUUID'])
  Object.defineProperty(Crypto.prototype, name, { enumerable: true });
const webcrypto = new Crypto(construct);
Object.defineProperties(globalThis, {
  Crypto: {value:Crypto, configurable:true, writable:true},
  CryptoKey: {value:CryptoKey, configurable:true, writable:true},
  SubtleCrypto: {value:SubtleCrypto, configurable:true, writable:true},
  crypto: {value:webcrypto, configurable:true, enumerable:true}
});

Object.assign(R.builtins.crypto, { webcrypto, subtle });
R.keyObjects.toCryptoKey = (handle, algorithm, extractable, usages) => {
  const name = nameOf(algorithm);
  if (aesNames.has(name)) {
    const bits = H.secretSize(handle) * 8;
    if (![128,192,256].includes(bits)) throw new DOMException('Invalid key length', 'DataError');
    const allowed = webUsageList(usages, 'importKey');
    aesUsages(name, allowed, false);
    return webSecret(name, handle, bits, extractable, allowed);
  }
  return webHmacKey(handle, hmacParams(name, algorithm, extractable, usages));
};
R.keyObjects.cloneCryptoKey = value => {
  const record = webKeys.get(value);
  const usages = record.name === 'HMAC' ? hmacUsages(record.permissions) :
    record.permissions ? record.permissions.split(',') : [];
  return new CryptoKey(construct, { ...record, usages, algorithm: copyKeyAlgorithm(record.descriptor) });
};
