// TLS records travel through an ordinary net.Socket. Keep transport events,
// application events, and the two independent half-closes separate.
const net = R.builtins.net;
const core = R.tls;
const kContext = Symbol('context');
const trustPolicies = new WeakMap();
const kMaxVersion = Symbol('max version');
const kSession = Symbol('session');
const kServer = Symbol('server');
const kManaged = Symbol('managed transport');
const tls = R.builtins.tls = {
  DEFAULT_MIN_VERSION: 'TLSv1.2',
  DEFAULT_MAX_VERSION: 'TLSv1.3',
  getCiphers: () => H.tlsCiphers().map(name => name.toLowerCase()),
};
if (H.opensslVersion) process.versions.openssl = H.opensslVersion.split(' ')[1];

function error(code, message, Type = Error) { return Object.assign(new Type(message), { code }); }
function invalid(name) { throw error('ERR_INVALID_ARG_TYPE', 'Invalid TLS ' + name, TypeError); }
function bytes(input, name) {
  if (input == null) return null;
  if (typeof input === 'string') return Buffer.from(input);
  if (ArrayBuffer.isView(input)) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  invalid(name);
}
function pem(input, name) {
  if (!Array.isArray(input)) return bytes(input, name);
  const parts = [];
  for (const part of input) parts.push(bytes(part, name), Buffer.from('\n'));
  return Buffer.concat(parts);
}
function version(name, bound) {
  const code = core.version(name);
  if (code < 0) {
    throw error('ERR_TLS_INVALID_PROTOCOL_VERSION', '"' + name + '" is not a valid ' + bound + ' TLS protocol version', TypeError);
  }
  return code;
}
function checkPolicy(options) {
  if (options.rejectUnauthorized === false) {
    R.unsupported('tls.rejectUnauthorized=false (verification is required)');
  }
  for (const name of ['ciphers', 'ecdhCurve', 'sigalgs']) {
    if (options[name] != null && typeof options[name] !== 'string') {
      throw R.invalidArgType('options.' + name, 'string', options[name]);
    }
  }
  if (options.ecdhCurve != null && options.ecdhCurve !== 'auto') {
    R.unsupported('tls.ecdhCurve (custom group selection)');
  }
  const { ticketKeys, sessionTimeout } = options;
  if (ticketKeys != null) {
    // Keep secret values out of diagnostics even for invalid options.
    if (!ArrayBuffer.isView(ticketKeys)) {
      throw error('ERR_INVALID_ARG_TYPE', 'The "options.ticketKeys" property must be an instance of Buffer, TypedArray, or DataView.', TypeError);
    }
    if (ticketKeys.byteLength !== 48) {
      throw error('ERR_INVALID_ARG_VALUE', "The property 'options.ticketKeys' must be exactly 48 bytes. Received " + ticketKeys.byteLength, TypeError);
    }
  }
  if (sessionTimeout != null) {
    if (typeof sessionTimeout !== 'number') throw R.invalidArgType('options.sessionTimeout', 'number', sessionTimeout);
    if (!Number.isInteger(sessionTimeout) || sessionTimeout < 0 || sessionTimeout > 2147483647) {
      throw error('ERR_OUT_OF_RANGE', 'Invalid TLS session timeout', RangeError);
    }
  }
  for (const name of ['secureProtocol', 'secureOptions', 'ciphers', 'sigalgs', 'dhparam',
    'pskCallback', 'privateKeyEngine', 'clientCertEngine', 'session', 'ticketKeys', 'sessionTimeout']) {
    if (options[name] != null) R.unsupported('tls.' + name + ' (custom TLS configuration)');
  }
}

function SecureContext(options = {}) {
  if (!(this instanceof SecureContext)) return new SecureContext(options);
  checkPolicy(options);
  const min = version(options.minVersion ?? tls.DEFAULT_MIN_VERSION, 'minimum');
  const max = version(options.maxVersion ?? tls.DEFAULT_MAX_VERSION, 'maximum');
  if (min > max) throw error('ERR_TLS_INVALID_PROTOCOL_VERSION', 'TLS version range is empty');
  let { key, passphrase, pfx } = options;
  if (pfx != null && (key != null || options.cert != null)) {
    R.unsupported('tls.pfx (choose one PKCS#12 or PEM identity)');
  }
  if (Array.isArray(pfx)) {
    if (pfx.length !== 1) R.unsupported('tls.pfx (multiple identities)');
    const item = pfx[0];
    if (item?.buf != null) {
      pfx = item.buf;
      passphrase = item.passphrase ?? passphrase;
    } else pfx = item;
    if (pfx == null) invalid('pfx');
  }
  if (Array.isArray(key)) {
    if (key.length !== 1) R.unsupported('tls.key (multiple identities)');
    key = key[0];
  }
  if (key?.pem != null) { passphrase = key.passphrase ?? passphrase; key = key.pem; }
  if (passphrase != null && typeof passphrase !== 'string' && (pfx == null || !ArrayBuffer.isView(passphrase))) {
    throw error('ERR_INVALID_ARG_TYPE', 'The "options.passphrase" property must be of type string.', TypeError);
  }
  const lists = options.crl == null ? [] : Array.isArray(options.crl) ? options.crl : [options.crl];
  const ca = pem(options.ca, 'ca');
  const crl = lists.map(list => Buffer.from(bytes(list, 'crl')));
  this[kMaxVersion] = options.maxVersion ?? tls.DEFAULT_MAX_VERSION;
  const pass = passphrase == null ? null : typeof passphrase === 'string' ? Buffer.from(passphrase) :
    Buffer.from(bytes(passphrase, 'passphrase'));
  try {
    this[kContext] = H.tlsContext(pem(options.cert, 'cert'), bytes(key, 'key'),
      ca, pfx == null ? pass : null, min, max);
    if (pfx != null) H.tlsPfx(this[kContext], bytes(pfx, 'pfx'), pass);
  } finally { pass?.fill(0); }
  for (const list of crl) H.tlsAddCRL(this[kContext], list);
  // Only public trust inputs are needed to carry a listener's revocation
  // policy into an SNI context. Do not retain keys or passphrases here.
  trustPolicies.set(this, { ca: ca == null ? null : Buffer.from(ca), crl });
}
function createSecureContext(options) { return new SecureContext(options); }
function secureContext(options) {
  if (!options.secureContext) return createSecureContext(options);
  checkPolicy(options);
  if (options.crl != null) R.unsupported('tls.crl (configure it on the supplied secureContext)');
  if (!options.secureContext[kContext]) invalid('secureContext');
  return options.secureContext;
}
// Render a diagnostic only after OpenSSL has rejected the peer name. The
// legacy SAN display string is never used to make an authentication decision.
function identityError(host, cert) {
  const display = cert?.subjectaltname ?? cert?.subjectAltName ?? '';
  const common = cert?.subject?.CN;
  let reason;
  if (net.isIP(host)) {
    const ips = [];
    for (const entry of display.split(', ')) {
      if (!entry.startsWith('IP Address:')) continue;
      const value = entry.slice(11);
      if (net.isIP(value)) ips.push(H.ipInfo(value).address);
    }
    reason = 'IP: ' + host + " is not in the cert's list: " + ips.join(', ');
  } else if (/(^|, )DNS:/.test(display)) {
    reason = 'Host: ' + host + ". is not in the cert's altnames: " + display;
  } else if (common) {
    reason = 'Host: ' + host + ". is not cert's CN: " + common;
  } else {
    reason = 'Cert does not contain a DNS name';
  }
  const message = "Hostname/IP does not match certificate's altnames: " + reason;
  return Object.assign(error('ERR_TLS_CERT_ALTNAME_INVALID', message), { reason, host, cert });
}
function checkServerIdentity(host, cert) {
  const name = core.identity(String(host));
  if (!cert?.raw || !H.tlsCheckName(name, bytes(cert.raw, 'certificate'))) {
    return identityError(name, cert);
  }
}
function validateSNI(name) {
  if (typeof name !== 'string') invalid('servername');
  if (name.includes('\0') || net.isIP(core.identity(name))) {
    throw error('ERR_INVALID_ARG_VALUE', 'TLS servername must be a DNS name', TypeError);
  }
}
function protocols(values) {
  if (!Array.isArray(values)) {
    if (!ArrayBuffer.isView(values)) return undefined;
    const wire = Buffer.from(bytes(values, 'ALPNProtocols'));
    if (!core.protocols(wire)) throw error('ERR_INVALID_ARG_VALUE', 'Invalid ALPN wire format', TypeError);
    return wire;
  }
  const list = [];
  for (const [index, value] of values.entries()) {
    if (typeof value !== 'string') invalid('ALPNProtocols');
    const data = Buffer.from(value);
    if (!data.length) throw error('ERR_INVALID_ARG_VALUE', 'Empty ALPN protocol', TypeError);
    if (data.length > 255) {
      throw error('ERR_OUT_OF_RANGE', 'The byte length of the protocol at index ' + index +
        ' exceeds the maximum length. It must be <= 255. Received ' + data.length, RangeError);
    }
    list.push(Buffer.from([data.length]), data);
  }
  return Buffer.concat(list);
}
function convertALPNProtocols(values, holder) {
  const list = protocols(values);
  if (list) holder.ALPNProtocols = list;
}
function inherit(ctor, base) {
  Object.setPrototypeOf(ctor.prototype, base.prototype);
  Object.setPrototypeOf(ctor, base);
}
// Keep native certificate and public-key references private. Converting a
// legacy certificate to Buffer must not give JS the bytes used for verification.
const { KeyObject, token: keyToken, handles: keyHandles } = R.keyObjects;
const certHandles = new WeakMap();
const certToken = Symbol('construct certificate');

function keyInfo(key) {
  const ref = keyHandles.get(key);
  if (!ref.info) {
    ref.info = H.x509KeyInfo(ref.handle);
    if (ref.info.pubkey) ref.info.pubkey = Buffer.from(ref.info.pubkey);
  }
  return ref.info;
}

class AsymmetricKeyObject extends KeyObject {
  get asymmetricKeyType() { return keyInfo(this).type.toLowerCase(); }
  get asymmetricKeyDetails() {
    const info = keyInfo(this);
    if (info.asn1Curve) return { namedCurve: info.asn1Curve };
    if (info.exponent) return { modulusLength: info.bits, publicExponent: BigInt('0x' + info.exponent) };
    return {};
  }
}

class PublicKeyObject extends AsymmetricKeyObject {
  constructor(token, handle) { super(token, 'public', handle); }
  export(options) {
    if (!options || typeof options !== 'object') invalid('key options');
    if (options.type !== 'spki' || !['pem', 'der'].includes(options.format)) {
      R.unsupported('crypto.KeyObject.export (public keys use PEM or DER SPKI)');
    }
    const info = keyInfo(this);
    if (options.format === 'pem') return info.pem;
    return Buffer.from(new Uint8Array(info.spki));
  }
}

function privateData(value) {
  return typeof value === 'string' || ArrayBuffer.isView(value) || R.builtins.util.types.isAnyArrayBuffer(value);
}
function keyBytes(value, encoding) {
  if (typeof value === 'string') return Buffer.from(value, encoding);
  return new Uint8Array(R.keyObjects.keyInput(value, 'key'));
}
function invalidPrivateData(value, property) {
  const field = property ? '"key.key" property' : '"key" argument';
  throw error('ERR_INVALID_ARG_TYPE', 'The ' + field + ' must be of type string or an instance of ' +
    'ArrayBuffer, Buffer, TypedArray, DataView, or URL. Received ' + R.received(value), TypeError);
}
function invalidKeyOption(name, value) {
  throw error('ERR_INVALID_ARG_VALUE', "The property '" + name + "' is invalid. Received " +
    R.builtins.util.inspect(value), TypeError);
}
function privateEncoding(options, kind) {
  const prefix = kind ? 'options.' : 'key.';
  const format = options.format === undefined && !kind ? 'pem' : options.format;
  if (format !== 'pem' && format !== 'der') {
    if (['jwk', 'raw-private', 'raw-seed'].includes(format))
      R.unsupported('crypto private key format ' + format);
    invalidKeyOption(prefix + 'format', format);
  }
  const type = options.type;
  if (!['pkcs8', 'pkcs1', 'sec1'].includes(type) && (kind || type !== undefined || format !== 'pem'))
    invalidKeyOption(prefix + 'type', type);
  if (kind && ((type === 'pkcs1' && kind !== 'rsa') || (type === 'sec1' && kind !== 'ec')))
    throw error('ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS', 'The selected encoding is incompatible with the key type');
  const { cipher, passphrase, encoding } = options;
  if (kind) {
    if (cipher != null) {
      if (typeof cipher !== 'string') invalidKeyOption(prefix + 'cipher', cipher);
      if (format === 'der' && type !== 'pkcs8')
        throw error('ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS', 'This DER encoding does not support encryption');
    } else if (passphrase !== undefined) {
      invalidKeyOption(prefix + 'cipher', cipher);
    }
  }
  if ((kind ? cipher != null : passphrase !== undefined) && !privateData(passphrase))
    invalidKeyOption(prefix + 'passphrase', passphrase);
  return { binary: format === 'der', pkcs8: type === 'pkcs8', cipher: cipher ?? null,
    pass: passphrase === undefined ? null : keyBytes(passphrase, encoding) };
}

class PrivateKeyObject extends AsymmetricKeyObject {
  constructor(token, handle) { super(token, 'private', handle); }
  export(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options))
      throw R.invalidArgType('options', 'object', options);
    const { binary, pkcs8, cipher, pass } = privateEncoding(options, this.asymmetricKeyType);
    const data = H.x509ExportPrivate(keyHandles.get(this).handle, binary, pkcs8, cipher, pass);
    return binary ? Buffer.from(data) : data;
  }
}

function createPrivateKey(input) {
  const direct = privateData(input);
  if (input === null) throw new TypeError("Cannot destructure property 'key' of 'key' as it is null.");
  if (!direct && (typeof input !== 'object' || keyHandles.has(input))) invalidPrivateData(input, false);
  const options = direct ? { key: input } : input;
  const { key, encoding } = options;
  if (!privateData(key)) invalidPrivateData(key, true);
  const data = keyBytes(key, encoding);
  const { binary, pkcs8, pass } = privateEncoding(options);
  return new PrivateKeyObject(keyToken, H.x509ImportPrivate(data, binary, pkcs8, pass));
}

R.keyObjects.createPrivateKey = handle => new PrivateKeyObject(keyToken, handle);
R.keyObjects.PublicKeyObject = PublicKeyObject;
R.keyObjects.createPublicKey = handle => new PublicKeyObject(keyToken, handle);

function createPublicKey(input) {
  if (keyHandles.has(input)) {
    if (keyHandles.get(input).type !== 'private')
      throw error('ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', 'Expected a private key', TypeError);
    // Decode a fresh SPKI. No private EVP_PKEY reference reaches the public object.
    const spki = new Uint8Array(keyInfo(input).spki);
    return R.keyObjects.createPublicKey(H.x509ImportPublic(spki, true));
  }
  const direct = typeof input === 'string' || input instanceof ArrayBuffer || ArrayBuffer.isView(input);
  const options = direct ? { key: input } : input;
  if (options == null) throw new TypeError('Expected public key material');
  const { key, format = 'pem', type, encoding } = options;
  if (keyHandles.has(key)) return createPublicKey(key);
  if (['pkcs8', 'sec1'].includes(type)) return createPublicKey(createPrivateKey(options));
  if (format !== 'pem' && format !== 'der') R.unsupported('crypto.createPublicKey (SPKI PEM or DER, X509 PEM)');
  if (format === 'der' && !type) throw error('ERR_INVALID_ARG_VALUE', 'DER public keys require a type', TypeError);
  if (type != null && type !== 'spki') R.unsupported('crypto.createPublicKey (SPKI keys)');
  if (typeof key !== 'string' && !(key instanceof ArrayBuffer) && !ArrayBuffer.isView(key)) invalid('public key');
  const data = typeof key === 'string' ? Buffer.from(key, encoding) :
    key instanceof ArrayBuffer ? Buffer.from(key) : bytes(key, 'public key');
  if (format === 'pem' && data.subarray(0, 128).toString('ascii').includes('PRIVATE KEY-----')) {
    return createPublicKey(createPrivateKey(options));
  }
  return R.keyObjects.createPublicKey(H.x509ImportPublic(data, format === 'der'));
}

function certificateInfo(cert) {
  const ref = certHandles.get(cert);
  if (!ref.info) {
    const info = H.x509Describe(ref.handle);
    for (const key of ['raw', 'tbs']) if (info[key]) info[key] = Buffer.from(info[key]);
    for (const part of [info.subjectName, info.issuerName]) part.raw = Buffer.from(part.raw);
    for (const ext of info.extensions) ext.value = Buffer.from(ext.value);
    info.signature.value = Buffer.from(info.signature.value);
    const algorithm = info.signature.algorithm;
    if (algorithm.parameters) algorithm.parameters = Buffer.from(algorithm.parameters);
    ref.info = info;
  }
  return ref.info;
}

function checkIdentity(cert, kind, value, options) {
  if (typeof value !== 'string') invalid('identity');
  if (value.includes('\0') || (kind === 2 && !net.isIP(value))) {
    throw error('ERR_INVALID_ARG_VALUE', 'Invalid certificate identity', TypeError);
  }
  if (options !== undefined && (!options || typeof options !== 'object')) invalid('options');
  let flags = 0;
  if (options) {
    if (options.subject === 'never') flags |= 1;
    else if (options.subject && options.subject !== 'default') {
      R.unsupported('crypto.X509Certificate.checkHost (custom subject fallback)');
    }
    for (const key of ['wildcards', 'partialWildcards', 'multiLabelWildcards', 'singleLabelSubdomains']) {
      if (options[key] !== undefined && typeof options[key] !== 'boolean') invalid('options.' + key);
    }
    if (options.wildcards === false) flags |= 2;
    if (options.partialWildcards === false) flags |= 4;
    if (options.multiLabelWildcards || options.singleLabelSubdomains) {
      R.unsupported('crypto.X509Certificate.checkHost (custom wildcard matching)');
    }
  }
  return H.x509Match(certHandles.get(cert).handle, kind, value, flags);
}

class X509Certificate {
  constructor(input, handle) {
    if (input !== certToken) {
      if (typeof input !== 'string' && !ArrayBuffer.isView(input)) invalid('certificate');
      handle = H.x509Decode(bytes(input, 'certificate'));
    }
    certHandles.set(this, { handle });
  }
  get validFromDate() { return new Date(certificateInfo(this).fromEpoch); }
  get validToDate() { return new Date(certificateInfo(this).toEpoch); }
  get issuerCertificate() { return certHandles.get(this).issuer; }
  get publicKey() {
    const ref = certHandles.get(this);
    if (!ref.key) ref.key = R.keyObjects.createPublicKey(H.x509PublicKey(ref.handle));
    return ref.key;
  }
  checkHost(value, options) { return checkIdentity(this, 0, value, options); }
  checkEmail(value, options) { return checkIdentity(this, 1, value, options); }
  checkIP(value) { return checkIdentity(this, 2, value); }
  checkIssued(other) {
    if (!certHandles.has(other)) invalid('issuer');
    return H.x509Issued(certHandles.get(this).handle, certHandles.get(other).handle);
  }
  checkPrivateKey(key) {
    if (!keyHandles.has(key)) invalid('private key');
    const record = keyHandles.get(key);
    if (record.type !== 'private') throw error('ERR_INVALID_ARG_VALUE', 'Expected a private key', TypeError);
    return H.x509CheckPrivate(certHandles.get(this).handle, record.handle);
  }
  verify(key) {
    if (!keyHandles.has(key)) invalid('public key');
    if (key.type !== 'public') throw error('ERR_INVALID_ARG_VALUE', 'Expected a public key', TypeError);
    return H.x509Verify(certHandles.get(this).handle, keyHandles.get(key).handle);
  }
  toString() { return certificateInfo(this).pem; }
  toJSON() { return this.toString(); }
  toLegacyObject() {
    const info = certificateInfo(this);
    const key = keyInfo(this.publicKey);
    const exponent = key.exponent ? '0x' + BigInt('0x' + key.exponent).toString(16) : undefined;
    const legacy = {
      subject: info.subjectObject, issuer: info.issuerObject, subjectaltname: info.subjectAltName,
      infoAccess: info.infoAccess, ca: info.ca, modulus: key.modulus, exponent,
      pubkey: key.pubkey ?? (key.modulus ? Buffer.from(key.spki) : undefined), bits: key.bits,
      valid_from: info.validFrom, valid_to: info.validTo, fingerprint: info.fingerprint,
      fingerprint256: info.fingerprint256, fingerprint512: info.fingerprint512,
      ext_key_usage: info.keyUsage, serialNumber: info.serialNumber, raw: info.raw,
    };
    if (key.asn1Curve) Object.assign(legacy, { asn1Curve: key.asn1Curve, nistCurve: key.nistCurve });
    return legacy;
  }
}
for (const key of ['subject', 'subjectAltName', 'issuer', 'infoAccess', 'validFrom', 'validTo', 'fingerprint',
  'fingerprint256', 'fingerprint512', 'keyUsage', 'serialNumber', 'signatureAlgorithm', 'signatureAlgorithmOid',
  'version', 'subjectName', 'issuerName', 'extensions', 'tbs', 'signature', 'raw', 'ca']) {
  Object.defineProperty(X509Certificate.prototype, key, {
    configurable: true, get() { return certificateInfo(this)[key]; },
  });
}
Object.assign(R.builtins.crypto, { X509Certificate, createPublicKey, createPrivateKey });

R.isX509Certificate = value => certHandles.has(value);
R.snapshotX509 = cert => {
  if (!certHandles.has(cert)) invalid('certificate');
  const chain = [];
  // The public .raw property is mutable. Serialize the native certificate
  // itself and never carry an authorization result across the boundary.
  for (let ref = certHandles.get(cert); ref; ref = certHandles.get(ref.issuer)) {
    chain.push(Buffer.from(H.x509Encode(ref.handle)));
  }
  return chain;
};
R.restoreX509 = chain => {
  if (!Array.isArray(chain) || !chain.length) invalid('certificate chain');
  const handles = [];
  for (const raw of chain) {
    if (!(raw instanceof Uint8Array)) invalid('certificate data');
    handles.push(H.x509Decode(raw));
  }
  return wrapChain(handles)[0];
};

function certificateChain(socket, local, verified = false) {
  const handle = socket[kSession]?.handle;
  if (!handle) return [];
  return wrapChain(H.tlsChain(handle, local, verified));
}
function wrapChain(handles) {
  const chain = handles.map(ref => new X509Certificate(certToken, ref));
  for (let i = 1; i < chain.length; i++) certHandles.get(chain[i - 1]).issuer = chain[i];
  return chain;
}
function peerCertificate(socket, local, detailed) {
  if (!socket[kSession]?.handle) return null;
  return legacyCertificate(certificateChain(socket, local, detailed), detailed);
}
function legacyCertificate(chain, detailed) {
  if (!chain.length) return {};
  const first = chain[0].toLegacyObject();
  if (detailed) {
    let current = first;
    for (let i = 1; i < chain.length; i++) current = current.issuerCertificate = chain[i].toLegacyObject();
    const last = chain[chain.length - 1];
    if (last.checkIssued(last)) current.issuerCertificate = current;
  }
  return first;
}

function begin(socket) {
  const q = socket[kSession];
  if (!core.step(q.state, 'start')) return;
  try {
    q.handle = H.tlsSession(q.context[kContext], q.server, core.identity(q.host), q.sendSNI, q.requestCert, q.alpn, !!q.select, !!q.sni);
    if (q.disableRenegotiation) H.tlsDisableRenegotiation(q.handle);
    if (q.fragment && !H.tlsFragment(q.handle, q.fragment)) {
      throw error('ERR_TLS_INVALID_STATE', 'Could not set TLS fragment length');
    }
  } catch (err) { socket.destroy(err); return; }
  exchange(socket, 'start', null);
  // A plaintext protocol may pause the existing stream before handing it
  // to TLS. Handshake reads must start even without a plaintext consumer.
  if (!socket.destroyed && q.raw.isPaused?.() && core.step(q.state, 'pending') &&
      !core.step(q.state, 'selecting') && !core.step(q.state, 'paused')) q.raw.resume();
}

// A generic Duplex has no socket timer. Keep the timeout on the TLS layer
// in that case, with the same idle-time semantics as a TCP transport.
function refreshTimeout(socket) {
  const q = socket[kSession];
  if (q.raw.setTimeout) return;
  clearTimeout(q.idleTimer);
  if (!q.timeout || socket.destroyed) return;
  q.idleTimer = setTimeout(() => {
    if (!socket.destroyed) socket.emit('timeout');
  }, q.timeout);
  q.idleTimer.unref();
}

function established(socket) {
  const q = socket[kSession];
  const info = H.tlsInfo(q.handle);
  q.info = info;
  const check = q.check;
  q.check = null;
  // The provider authenticates the peer first. Keep application I/O pending
  // until the caller's additional identity policy has also accepted it.
  if (!q.server && info.authorized && check) {
    let failure;
    try { failure = check(q.host, socket.getPeerCertificate(true)); }
    catch (e) { failure = e; }
    if (failure) { socket.destroy(failure); return; }
    if (socket.destroyed) return;
  }
  const event = core.ready(q.state, !!info.authorized);
  if (event === 'reject') {
    socket.destroy(error('ERR_TLS_CERT_VERIFICATION_FAILED', 'Peer authentication required'));
    return;
  }
  if (!event) return;
  clearTimeout(q.timer);
  socket.authorized = !!info.authorized;
  socket.alpnProtocol = info.alpn || false;
  socket.servername = info.servername || false;
  socket._secureEstablished = true;
  socket.secureConnecting = false;
  socket.emit('secure');
  if (q.pending && !socket.destroyed) {
    const task = q.pending;
    q.pending = null;
    task.run();
  }
}

function selectProtocol(socket, result) {
  if (!result.offer) return;
  const offer = Buffer.from(result.offer);
  const names = [], start = [];
  for (let i = 0; i < offer.length;) {
    start.push(i);
    const size = offer[i++];
    names.push(offer.toString('utf8', i, i + size));
    i += size;
  }
  const value = socket[kSession].select.call(socket, { servername: result.servername, protocols: names.slice() });
  if (value === undefined) return;
  const index = names.indexOf(value);
  if (index < 0) throw error('ERR_TLS_ALPN_CALLBACK_INVALID_RESULT', 'Protocol was not offered', TypeError);
  return offer.subarray(start[index], start[index + 1]);
}

function selectedTrust(q, selected) {
  const original = trustPolicies.get(q.context), next = trustPolicies.get(selected);
  if (!next) invalid('SNI context');
  const same = original.crl.length === next.crl.length &&
    original.crl.every((value, i) => value.equals(next.crl[i]));
  switch (core.trust(q.requestCert, original.crl.length, next.crl.length, same)) {
    case 'identity': return null;
    case 'selected': return selected[kContext];
    case 'retain':
      // Use the chosen CA set (including system defaults when omitted).
      // Never modify an SNI context shared with another listener.
      return createSecureContext({ ca: next.ca, crl: original.crl })[kContext];
    default: R.unsupported('tls.SNICallback (conflicting listener and SNI revocation policies)');
  }
}

function chooseIdentity(socket, result) {
  const q = socket[kSession];
  if (!core.step(q.state, 'choose')) return;
  q.raw.pause();
  let selected;
  try { selected = selectProtocol(socket, result); }
  catch (err) { socket.destroy(err); return; }
  if (socket.destroyed) return;
  function done(err, context) {
    if (socket.destroyed) return;
    if (!core.step(q.state, 'selected')) {
      socket.destroy(error('ERR_MULTIPLE_CALLBACK', 'SNI callback already completed'));
      return;
    }
    if (err) { socket.destroy(err); return; }
    try {
      if (context) {
        if (!context[kContext]) invalid('SNI context');
        H.tlsIdentity(q.handle, context[kContext], selectedTrust(q, context));
      }
    } catch (err) { socket.destroy(err); return; }
    if (!socket.destroyed) exchange(socket, 'select', selected);
    if (!socket.destroyed) q.raw.resume();
  }
  if (q.sni && result.servername && (!result.offer || selected)) {
    try { q.sni.call(socket, result.servername, done); }
    catch (err) { socket.destroy(err); }
  } else done();
}

function receiveEnd(socket) {
  if (core.step(socket[kSession].state, 'peerClose')) {
    socket.push(null);
    socket.read(0);
  }
}

// A pause stops the transport's next read. Like TLSWrap, finish delivery of
// the authenticated plaintext and close_notify from the current read first.
function directRead(socket) {
  const q = socket[kSession];
  if (q.delivering || socket.destroyed) return;
  q.delivering = true;
  try {
    while (q.buffered) {
      const storage = q.onread.buffer;
      const target = typeof storage === 'function' ? storage() : storage;
      if (!(target instanceof Uint8Array) || !target.byteLength) {
        socket.destroy(error('ERR_INVALID_ARG_VALUE', 'Invalid TLS onread buffer', TypeError));
        return;
      }
      const n = Math.min(target.byteLength, q.buffered.length);
      target.set(q.buffered.subarray(0, n));
      q.buffered = n === q.buffered.length ? null : q.buffered.subarray(n);
      core.account(q.state, false, n);
      if (q.onread.callback.call(socket, n, target) === false) core.step(q.state, 'pause');
      if (socket.destroyed) return;
    }
    if (q.finalRead) receiveEnd(socket);
    else if (core.step(q.state, 'paused')) q.raw.pause();
    else q.raw.resume();
  } finally { q.delivering = false; }
}

function exchange(socket, op, data) {
  const q = socket[kSession];
  if (socket.destroyed) return;
  refreshTimeout(socket);
  if (op === 'feed' && q.timer && core.step(q.state, 'pending')) q.timer.refresh();
  let result;
  try { result = H.tlsExchange(q.handle, op, data); }
  catch (err) { socket.destroy(err); return; }
  if (result.error) {
    if (result.encrypted) q.alert = Buffer.from(result.encrypted);
    let failure = result.error;
    if (q.server && q.requestCert && result.verificationFailed) {
      // Servers report a failed client certificate on the socket and a
      // reset to the listener. Always keep OpenSSL's fatal alert intact.
      socket.authorizationError = failure.code;
      failure = error('ECONNRESET', 'socket hang up');
    } else if (failure.code === 'ERR_TLS_CERT_ALTNAME_INVALID' && result.rejectedChain?.length) {
      try {
        const cert = legacyCertificate(wrapChain(result.rejectedChain), true);
        failure = identityError(core.identity(q.host), cert);
      } catch {
        // A malformed display value must never overrule a verification error.
      }
    }
    socket.destroy(failure);
    return;
  }
  if (result.hello) {
    q.resource.runInAsyncScope(chooseIdentity, null, socket, result);
    return;
  }
  if (result.encrypted) q.raw.write(Buffer.from(result.encrypted));
  if (result.secure && core.step(q.state, 'pending')) {
    q.resource.runInAsyncScope(established, null, socket);
  }
  if (!socket.destroyed && (result.clear || result.ended)) {
    q.resource.runInAsyncScope(plaintext, null, socket, result);
  }
}

// A TLS peer can be wrapped around any Duplex. A read from that transport
// may have been initiated by another request, with unrelated local stores.
// Only authenticated data is delivered in the receiving TLS resource.
function plaintext(socket, result) {
  const q = socket[kSession];
  if (q.onread && core.step(q.state, 'receive')) {
    if (result.clear) {
      const bytes = Buffer.from(result.clear);
      q.buffered = q.buffered ? Buffer.concat([q.buffered, bytes]) : bytes;
    }
    if (result.ended) q.finalRead = true;
    directRead(socket);
    return;
  }
  if (result.clear && core.step(q.state, 'receive')) {
    core.account(q.state, false, result.clear.byteLength);
    if (!socket.push(Buffer.from(result.clear))) q.raw.pause();
  }
  if (result.ended) receiveEnd(socket);
}

function applicationWrite(socket, data, cb) {
  core.account(socket[kSession].state, true, data.byteLength);
  send(socket, 'write', data, cb);
}

function encoded(chunk, encoding) {
  return typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk;
}

function send(socket, op, data, cb) {
  const q = socket[kSession];
  refreshTimeout(socket);
  if (core.step(q.state, 'pending')) {
    q.pending = { run: () => send(socket, op, data, cb), cb };
    return;
  }
  const finish = op === 'shutdown';
  if (!core.step(q.state, finish ? 'finish' : 'send')) {
    cb(error('ERR_SOCKET_CLOSED', 'TLS socket is closed'));
    return;
  }
  let result;
  try { result = H.tlsExchange(q.handle, op, data); }
  catch (err) { cb(err); return; }
  if (result.error) { cb(result.error); return; }
  const encrypted = result.encrypted ? Buffer.from(result.encrypted) : undefined;
  if (finish) q.raw.end(encrypted, cb);
  else if (encrypted) q.raw.write(encrypted, cb);
  else process.nextTick(cb);
}

function closed(socket) {
  const q = socket[kSession];
  if (q.closed) return;
  q.closed = true;
  q.resource = q.wrapper = null;
  if (q.initialAbort) {
    process.nextTick(() => socket.emit('close'));
    return;
  }
  if (!socket.destroyed) {
    const clean = core.step(q.state, 'ended');
    socket.destroy(clean ? undefined : error('ECONNRESET', 'Peer closed during TLS exchange'));
  }
  process.nextTick(() => socket.emit('close', q.hadError));
}

// The async_hooks owner carries no OpenSSL state. Releasing the native
// session on close is independent of collecting the public JS wrapper.
class TLSWrap extends R.net.AsyncWrap {
  #owner;
  constructor(socket, q) {
    super();
    this.#owner = socket;
    q.resource = R.net.createAsyncWrap('TLSWRAP', this, { autoDestroy: true });
  }
  get owner() { return this.#owner; }
  hasRef() { return this.#owner[kSession].raw._handle?.hasRef?.() ?? !this.#owner.destroyed; }
  ref() { this.#owner.ref(); }
  unref() { this.#owner.unref(); }
  get bytesRead() { return this.#owner.bytesRead; }
  get bytesWritten() { return this.#owner.bytesWritten; }
}

function TLSSocket(transport, options = {}) {
  if (!(this instanceof TLSSocket)) return new TLSSocket(transport, options);
  if (transport && ['on', 'write', 'read', 'pause', 'resume', 'end', 'destroy'].some(key =>
    typeof transport[key] !== 'function')) invalid('transport');
  const raw = transport || new net.Socket({ allowHalfOpen: true });
  const server = !!options.isServer;
  if (!server && options.servername != null) validateSNI(options.servername);
  if (options.SNICallback != null && typeof options.SNICallback !== 'function') invalid('SNICallback');
  if (options.ALPNCallback != null && typeof options.ALPNCallback !== 'function') invalid('ALPNCallback');
  if (options.ALPNCallback && options.ALPNProtocols) {
    throw error('ERR_TLS_ALPN_CALLBACK_WITH_PROTOCOLS', 'ALPNCallback and ALPNProtocols are mutually exclusive', TypeError);
  }
  if (options.checkServerIdentity != null && typeof options.checkServerIdentity !== 'function') invalid('checkServerIdentity');
  const host = options.servername || options.host || raw._host || raw.remoteAddress || 'localhost';
  if (typeof host !== 'string') invalid('servername');
  const onread = (!transport || (options[kManaged] && !server && !options.socket)) && options.onread;
  const q = this[kSession] = {
    raw, server, context: secureContext(options), handle: null,
    host, sendSNI: !!options.servername, requestCert: !!options.requestCert,
    check: options.checkServerIdentity, alpn: protocols(options.ALPNProtocols),
    select: server ? options.ALPNCallback : undefined, sni: server ? options.SNICallback : undefined,
    state: core.session(server, !!options.requestCert), info: null,
    pending: null, closed: false, hadError: false,
    awaitConnect: !transport || (raw instanceof net.Socket && raw.pending),
    onread: typeof onread?.callback === 'function' &&
      (typeof onread.buffer === 'function' || onread.buffer instanceof Uint8Array) ? onread : null,
  };
  const allowHalfOpen = transport && !options[kManaged] ? transport.allowHalfOpen : options.allowHalfOpen;
  net.Socket.call(this, {
    allowHalfOpen: !!allowHalfOpen, highWaterMark: options.highWaterMark, decodeStrings: false,
  });
  q.wrapper = new TLSWrap(this, q);
  this.encrypted = true;
  this.authorized = false;
  this.authorizationError = null;
  this.alpnProtocol = null;
  this.servername = null;
  this._secureEstablished = false;
  this.secureConnecting = true;
  raw.allowHalfOpen = true;
  raw.on('error', err => this.destroy(err));
  raw.on('close', () => closed(this));
  raw.on('timeout', () => this.emit('timeout'));
  raw.on('lookup', (...args) => this.emit('lookup', ...args));
  raw.on('connect', () => {
    q.awaitConnect = false;
    this.emit('connect');
    begin(this);
  });
  raw.on('ready', () => this.emit('ready'));
  raw.on('data', chunk => {
    if (!q.handle) begin(this);
    if (!this.destroyed) exchange(this, 'feed', chunk);
  });
  raw.on('end', () => {
    if (this.destroyed || q.finalRead || core.step(q.state, 'ended')) return;
    this.destroy(error('ECONNRESET', 'TLS stream ended without close_notify'));
  });
  if (server || (options[kManaged] && !raw.pending)) process.nextTick(() => begin(this));
  const timeout = options[kManaged] && !server ? 0 : (options.handshakeTimeout ?? (server ? 120000 : 0));
  if (timeout > 0) {
    // Timeout listeners must see a live socket so they can decide how to
    // close the transport. No application data is available at this point.
    q.timer = setTimeout(() => {
      q.timer = null;
      if (this.destroyed || !core.step(q.state, 'pending')) return;
      this.emit('_tlsError', error('ERR_TLS_HANDSHAKE_TIMEOUT', 'TLS handshake timeout'));
      this.emit('timeout');
    }, timeout);
    q.timer.unref();
  }
  if (options.signal != null) {
    q.initialAbort = options.signal.aborted;
    R.builtins.stream.addAbortSignal(options.signal, this);
    // Socket initialization resets the stream flags while preserving the
    // already queued error and close of a pre-aborted operation. Its TLS
    // session remains terminal and must never open a new transport.
    if (q.initialAbort) this._undestroy();
  }
}
inherit(TLSSocket, net.Socket);

for (const key of ['localAddress', 'localFamily', 'localPort', 'remoteAddress', 'remoteFamily', 'remotePort']) {
  Object.defineProperty(TLSSocket.prototype, key, { get() { return this[kSession]?.raw[key]; } });
}
for (const key of ['ref', 'unref', 'setKeepAlive', 'setNoDelay']) {
  TLSSocket.prototype[key] = function(...args) { this[kSession].raw[key]?.(...args); return this; };
}
const readyState = Object.getOwnPropertyDescriptor(net.Socket.prototype, 'readyState').get;
Object.defineProperties(TLSSocket.prototype, {
  _handle: { get() { return this.destroyed ? null : this[kSession]?.wrapper ?? null; } },
  timeout: { get() { return this[kSession]?.timeout ?? this[kSession]?.raw.timeout; } },
  pending: { get() { return !this[kSession] || this.destroyed || !!this[kSession].raw.pending; } },
  connecting: { get() {
    const q = this[kSession];
    return !this.destroyed && !!(q?.awaitConnect || q?.raw.connecting);
  } },
  readyState: { get() { return this.connecting ? 'opening' : readyState.call(this); } },
  bufferSize: { get() { return !this[kSession] || this.destroyed ? undefined : this.writableLength; } },
  bytesRead: { get() {
    const q = this[kSession];
    return q && core.account(q.state, false, 0);
  } },
  bytesWritten: { get() {
    const q = this[kSession];
    if (!q) return undefined;
    let size = core.account(q.state, true, 0);
    // Buffered strings still contribute their encoded byte length, whereas
    // writableLength counts their UTF-16 code units until dispatch.
    for (const { chunk, encoding } of this.writableBuffer) {
      size += typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : chunk.byteLength;
    }
    return size;
  } },
});
Object.assign(TLSSocket.prototype, {
  address() { return this[kSession].raw.address?.() ?? {}; },
  getTypeOfService() {
    return this[kSession].raw.getTypeOfService?.() ?? net.Socket.prototype.getTypeOfService.call(this);
  },
  setTypeOfService(value) {
    const raw = this[kSession].raw;
    if (raw.setTypeOfService) raw.setTypeOfService(value);
    else net.Socket.prototype.setTypeOfService.call(this, value);
    return this;
  },
  connect(...args) { R.connectTransport(this[kSession].raw, this, args); return this; },
  pause() {
    const q = this[kSession];
    if (q.onread && core.step(q.state, 'pause') && core.step(q.state, 'secure')) q.raw.pause();
    return net.Socket.prototype.pause.call(this);
  },
  resume() {
    const q = this[kSession];
    if (q.onread && core.step(q.state, 'resume')) process.nextTick(directRead, this);
    return net.Socket.prototype.resume.call(this);
  },
  setTimeout(ms, cb) {
    if (typeof ms !== 'number') invalid('timeout');
    if (!Number.isFinite(ms) || ms < 0) throw error('ERR_OUT_OF_RANGE', 'Invalid timeout', RangeError);
    if (cb) {
      if (ms) this.once('timeout', cb);
      else this.removeListener('timeout', cb);
    }
    this[kSession].timeout = ms;
    this[kSession].raw.setTimeout?.(ms);
    refreshTimeout(this);
    return this;
  },
  getCipher() {
    if (this.destroyed) return null;
    const cipher = this[kSession].info?.cipher;
    return cipher && { ...cipher };
  },
  getSharedSigalgs() {
    if (this.destroyed) return null;
    const { handle } = this[kSession];
    return handle ? H.tlsShared(handle).map(([sign, digest]) => core.signature(sign, digest)) : [];
  },
  getEphemeralKeyInfo() {
    const { handle, server } = this[kSession];
    if (this.destroyed || server) return null;
    return handle ? H.tlsEphemeral(handle) : {};
  },
  disableRenegotiation() {
    const q = this[kSession];
    q.disableRenegotiation = true;
    if (q.handle) H.tlsDisableRenegotiation(q.handle);
  },
  getProtocol() {
    const q = this[kSession];
    return this.destroyed ? null : (q.info?.protocol ?? q.context[kMaxVersion]);
  },
  getCertificate() { return peerCertificate(this, true); },
  getPeerCertificate(detailed = false) { return peerCertificate(this, false, detailed); },
  getX509Certificate() { return certificateChain(this, true)[0]; },
  getPeerX509Certificate() { return certificateChain(this, false)[0]; },
  isSessionReused() { return this.destroyed ? null : !!this[kSession].info?.reused; },
  setMaxSendFragment(size) {
    if (typeof size !== 'number') throw R.invalidArgType('size', 'number', size);
    if (!Number.isInteger(size) || size < -2147483648 || size > 2147483647) {
      throw error('ERR_OUT_OF_RANGE', 'Invalid TLS fragment size', RangeError);
    }
    if (this.destroyed) throw new TypeError('Cannot set fragment size on a closed TLS socket');
    if (!core.fragment(size)) return false;
    const q = this[kSession];
    if (q.handle) return H.tlsFragment(q.handle, size);
    q.fragment = size;
    return true;
  },
  setServername(name) {
    const q = this[kSession];
    validateSNI(name);
    if (q.server) throw error('ERR_TLS_SNI_FROM_SERVER', 'SNI is a client option');
    if (q.handle) throw error('ERR_TLS_SOCKET_ALREADY_CONNECTED', 'TLS handshake already started');
    q.host = name;
    q.sendSNI = true;
  },
  setKeyCert(identity) {
    const q = this[kSession];
    if (!q.server || !q.handle) throw error('ERR_TLS_INVALID_STATE', 'No pending server handshake');
    const context = identity?.[kContext] ? identity : createSecureContext(identity);
    H.tlsIdentity(q.handle, context[kContext], null);
  },
  _read() {
    const q = this[kSession];
    if (!core.step(q.state, 'selecting') && !core.step(q.state, 'paused')) q.raw.resume();
  },
  _write(chunk, encoding, cb) { applicationWrite(this, encoded(chunk, encoding), cb); },
  _writev(chunks, cb) {
    applicationWrite(this, Buffer.concat(chunks.map(({ chunk, encoding }) => encoded(chunk, encoding))), cb);
  },
  _final(cb) { send(this, 'shutdown', null, cb); },
  _destroy(err, cb) {
    const q = this[kSession];
    if (!core.step(q.state, 'destroy')) { cb(err); return; }
    q.hadError = !!err;
    if (err && this.secureConnecting && err.name !== 'AbortError') this.authorizationError ??= err.code || err.message;
    clearTimeout(q.timer);
    clearTimeout(q.idleTimer);
    q.check = null;
    q.buffered = null;
    if (q.handle) { H.tlsClose(q.handle); q.handle = null; }
    if (q.pending) {
      const task = q.pending;
      q.pending = null;
      process.nextTick(task.cb, err || error('ERR_SOCKET_CLOSED', 'TLS socket is closed'));
    }
    // Fatal alerts terminate the session. Flush the alert, then close the
    // transport without a graceful TLS shutdown or a half-close round trip.
    if (q.alert && q.raw.writable) q.raw.write(q.alert, () => q.raw.destroy());
    else q.raw.destroy();
    cb(err);
    // A locally rejected handshake is already closed at the TLS layer.
    // Keep the raw socket alive long enough to flush its final alert.
    if ((!q.server && q.alert) || (!(q.raw instanceof net.Socket) && q.raw.closed)) closed(this);
  },
});

function connect(...args) {
  const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
  let options;
  if (typeof args[0] === 'object') options = { ...args[0] };
  else {
    const port = args.shift();
    const host = typeof args[0] === 'string' ? args.shift() : undefined;
    options = { port, host, ...args[0] };
  }
  if (Object.hasOwn(options, 'checkServerIdentity') && typeof options.checkServerIdentity !== 'function') {
    throw R.invalidArgType('options.checkServerIdentity', 'function', options.checkServerIdentity);
  }
  const raw = options.socket || new net.Socket({ allowHalfOpen: true, blockList: options.blockList,
    noDelay: options.noDelay, keepAlive: options.keepAlive, keepAliveInitialDelay: options.keepAliveInitialDelay });
  const config = { ...options, isServer: false, [kManaged]: true };
  if (options.checkServerIdentity) {
    // Node uses the public connection options as the callback receiver.
    config.checkServerIdentity = (host, cert) => options.checkServerIdentity(host, cert);
  }
  const socket = new TLSSocket(raw, config);
  socket.once('secure', () => { if (!socket.destroyed) socket.emit('secureConnect'); });
  if (cb) socket.once('secureConnect', cb);
  if (options.timeout != null) socket.setTimeout(options.timeout);
  if (!options.socket && !socket[kSession].initialAbort) {
    try { socket.connect(options); }
    catch (err) { socket.destroy(); throw err; }
  }
  return socket;
}

function Server(options = {}, listener) {
  if (!(this instanceof Server)) return new Server(options, listener);
  if (typeof options === 'function') { listener = options; options = {}; }
  if (options.ALPNProtocols && options.ALPNCallback) {
    throw error('ERR_TLS_ALPN_CALLBACK_WITH_PROTOCOLS', 'ALPNCallback and ALPNProtocols are mutually exclusive', TypeError);
  }
  if (options.handshakeTimeout != null && typeof options.handshakeTimeout !== 'number') {
    throw R.invalidArgType('options.handshakeTimeout', 'number', options.handshakeTimeout);
  }
  net.Server.call(this, { ...options, allowHalfOpen: true });
  convertALPNProtocols(options.ALPNProtocols, this);
  if (options.SNICallback != null && typeof options.SNICallback !== 'function') invalid('SNICallback');
  this.ALPNCallback = options.ALPNCallback;
  this.requestCert = !!options.requestCert;
  this.rejectUnauthorized = true;
  this[kServer] = {
    isServer: true, requestCert: !!options.requestCert, contexts: [], [kManaged]: true,
    allowHalfOpen: !!options.allowHalfOpen, ALPNProtocols: this.ALPNProtocols, ALPNCallback: this.ALPNCallback,
    handshakeTimeout: options.handshakeTimeout, highWaterMark: options.highWaterMark,
    SNICallback: options.SNICallback,
  };
  this.setSecureContext(options);
  this.on('connection', raw => {
    const socket = new TLSSocket(raw, this[kServer]);
    socket.server = this;
    let handshakeError, reported = false;
    const failed = err => { handshakeError = err; };
    const notify = err => {
      if (!reported && err) {
        reported = true;
        this.emit('tlsClientError', err, socket);
      }
    };
    const report = () => notify(handshakeError);
    socket.on('error', failed);
    socket.once('_tlsError', notify);
    socket.once('close', report);
    socket.once('secure', () => {
      socket.removeListener('error', failed);
      socket.removeListener('_tlsError', notify);
      socket.removeListener('close', report);
      this.emit('secureConnection', socket);
    });
  });
  if (listener) this.on('secureConnection', listener);
}
inherit(Server, net.Server);
Server.prototype.setSecureContext = function(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw R.invalidArgType('options', 'object', options);
  }
  // Publish only a fully initialized context. Existing sockets keep their
  // original credentials, and an identity rotation cannot silently drop CRLs.
  const state = this[kServer];
  const previous = trustPolicies.get(state.secureContext);
  if (previous?.crl.length && !options.secureContext && options.crl == null) {
    options = { ...options, ca: options.ca ?? previous.ca, crl: previous.crl };
  }
  const replacement = secureContext(options);
  if (previous?.crl.length && !trustPolicies.get(replacement)?.crl.length) {
    R.unsupported('tls.setSecureContext (removing active revocation checks)');
  }
  state.secureContext = replacement;
  this.minVersion = options.minVersion;
  this.maxVersion = options.maxVersion;
};
Server.prototype.addContext = function(name, options) {
  if (typeof name !== 'string') invalid('servername');
  if (!name || name.includes('\0')) throw error('ERR_TLS_REQUIRED_SERVER_NAME', 'Server name required');
  const q = this[kServer];
  const context = options?.[kContext] ? options : createSecureContext(options);
  q.contexts.unshift({ name, context });
  if (!q.SNICallback) {
    q.SNICallback = (host, cb) => cb(null, q.contexts.find(entry => core.matches(entry.name, host))?.context);
  }
};
function createServer(options, listener) { return new Server(options, listener); }
Object.assign(tls, {
  Server, createServer, connect, TLSSocket, SecureContext, createSecureContext, checkServerIdentity, convertALPNProtocols,
});
