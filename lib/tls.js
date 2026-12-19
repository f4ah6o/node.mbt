// TLS records travel through an ordinary net.Socket. Keep transport events,
// application events, and the two independent half-closes separate.
const net = R.builtins.net;
const core = R.tls;
const kContext = Symbol('context');
const kTrust = Symbol('trust');
const kSession = Symbol('session');
const kServer = Symbol('server');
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
function version(name) {
  const code = core.version(name);
  if (code < 0) throw error('ERR_TLS_INVALID_PROTOCOL_VERSION', 'Unsupported TLS version: ' + name);
  return code;
}
function checkPolicy(options) {
  if (options.rejectUnauthorized === false) {
    R.unsupported('tls.rejectUnauthorized=false (verification is required)');
  }
  for (const name of ['pfx', 'crl', 'secureProtocol', 'secureOptions', 'ciphers', 'sigalgs', 'dhparam',
    'pskCallback', 'privateKeyEngine', 'clientCertEngine', 'session']) {
    if (options[name] != null) R.unsupported('tls.' + name + ' (custom TLS configuration)');
  }
}

function SecureContext(options = {}) {
  if (!(this instanceof SecureContext)) return new SecureContext(options);
  checkPolicy(options);
  const min = version(options.minVersion ?? tls.DEFAULT_MIN_VERSION);
  const max = version(options.maxVersion ?? tls.DEFAULT_MAX_VERSION);
  if (min > max) throw error('ERR_TLS_INVALID_PROTOCOL_VERSION', 'TLS version range is empty');
  let { key, passphrase } = options;
  if (Array.isArray(key)) {
    if (key.length !== 1) R.unsupported('tls.key (multiple identities)');
    key = key[0];
  }
  if (key?.pem != null) { passphrase = key.passphrase ?? passphrase; key = key.pem; }
  this[kTrust] = options.ca != null;
  this[kContext] = H.tlsContext(pem(options.cert, 'cert'), bytes(key, 'key'),
    pem(options.ca, 'ca'), bytes(passphrase, 'passphrase'), min, max);
}
function createSecureContext(options) { return new SecureContext(options); }
function secureContext(options) {
  checkPolicy(options);
  if (!options.secureContext) return createSecureContext(options);
  if (!options.secureContext[kContext]) invalid('secureContext');
  return options.secureContext;
}
function checkServerIdentity(host, cert) {
  if (!cert?.raw || !H.tlsCheckName(host, bytes(cert.raw, 'certificate'))) {
    return Object.assign(error('ERR_TLS_CERT_ALTNAME_INVALID', 'Certificate does not match the peer name'), { host, cert });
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
  for (const value of values) {
    if (typeof value !== 'string') invalid('ALPNProtocols');
    const data = Buffer.from(value);
    if (!data.length) throw error('ERR_INVALID_ARG_VALUE', 'Empty ALPN protocol', TypeError);
    if (data.length > 255) {
      throw error('ERR_OUT_OF_RANGE', 'Invalid ALPN protocol length', RangeError);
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
function peerCertificate(socket, local) {
  const session = socket[kSession]?.handle;
  if (!session) return null;
  const cert = H.tlsCertificate(session, local);
  if (cert.raw) cert.raw = Buffer.from(cert.raw);
  return cert;
}

function begin(socket) {
  const q = socket[kSession];
  if (!core.step(q.state, 'start')) return;
  try {
    q.handle = H.tlsSession(q.context[kContext], q.server, q.host, q.sendSNI, q.requestCert, q.alpn, !!q.select, !!q.sni);
  } catch (err) { socket.destroy(err); return; }
  exchange(socket, 'start', null);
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
  const event = core.ready(q.state, !!info.authorized);
  if (event === 'reject') {
    socket.destroy(error('ERR_TLS_CERT_VERIFICATION_FAILED', 'Peer authentication required'));
    return;
  }
  if (!event) return;
  clearTimeout(q.timer);
  q.info = info;
  if (!q.server && q.check) {
    let failure;
    try { failure = q.check(q.host, socket.getPeerCertificate(true)); }
    catch (e) { failure = e; }
    if (failure) { socket.destroy(failure); return; }
  }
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
        H.tlsIdentity(q.handle, context[kContext], context[kTrust]);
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

function exchange(socket, op, data) {
  const q = socket[kSession];
  if (socket.destroyed) return;
  refreshTimeout(socket);
  let result;
  try { result = H.tlsExchange(q.handle, op, data); }
  catch (err) { socket.destroy(err); return; }
  if (result.error) {
    if (result.encrypted) q.alert = Buffer.from(result.encrypted);
    socket.destroy(result.error);
    return;
  }
  if (result.hello) {
    chooseIdentity(socket, result);
    return;
  }
  if (result.encrypted) q.raw.write(Buffer.from(result.encrypted));
  if (result.secure && core.step(q.state, 'pending')) established(socket);
  if (result.clear && core.step(q.state, 'receive')) {
    if (!socket.push(Buffer.from(result.clear))) q.raw.pause();
  }
  if (result.ended && core.step(q.state, 'peerClose')) {
    socket.push(null);
    socket.read(0);
  }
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
  if (!socket.destroyed) {
    const clean = core.step(q.state, 'ended');
    socket.destroy(clean ? undefined : error('ECONNRESET', 'Peer closed during TLS exchange'));
  }
  process.nextTick(() => socket.emit('close', q.hadError));
}

function TLSSocket(transport, options = {}) {
  if (!(this instanceof TLSSocket)) return new TLSSocket(transport, options);
  const raw = transport || new net.Socket({ allowHalfOpen: true });
  const server = !!options.isServer;
  if (options.SNICallback != null && typeof options.SNICallback !== 'function') invalid('SNICallback');
  if (options.ALPNCallback != null && typeof options.ALPNCallback !== 'function') invalid('ALPNCallback');
  if (options.ALPNCallback && options.ALPNProtocols) {
    throw error('ERR_TLS_ALPN_CALLBACK_WITH_PROTOCOLS', 'ALPNCallback and ALPNProtocols are mutually exclusive', TypeError);
  }
  if (options.checkServerIdentity != null && typeof options.checkServerIdentity !== 'function') invalid('checkServerIdentity');
  const host = options.servername || options.host || raw._host || raw.remoteAddress || 'localhost';
  if (typeof host !== 'string') invalid('servername');
  const q = this[kSession] = {
    raw, server, context: secureContext(options), handle: null,
    host, sendSNI: !!options.servername, requestCert: !!options.requestCert,
    check: options.checkServerIdentity, alpn: protocols(options.ALPNProtocols),
    select: server ? options.ALPNCallback : undefined, sni: server ? options.SNICallback : undefined,
    state: core.session(server, !!options.requestCert), info: null,
    pending: null, closed: false, hadError: false,
  };
  net.Socket.call(this, { allowHalfOpen: !!options.allowHalfOpen, highWaterMark: options.highWaterMark });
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
    this.emit('connect');
    begin(this);
  });
  raw.on('ready', () => this.emit('ready'));
  raw.on('data', chunk => {
    if (!q.handle) begin(this);
    if (!this.destroyed) exchange(this, 'feed', chunk);
  });
  raw.on('end', () => {
    if (this.destroyed || core.step(q.state, 'ended')) return;
    this.destroy(error('ECONNRESET', 'TLS stream ended without close_notify'));
  });
  if (server || !raw.pending) process.nextTick(() => begin(this));
  const timeout = options.handshakeTimeout ?? (server ? 120000 : 0);
  if (timeout > 0) {
    q.timer = setTimeout(() => this.destroy(error('ERR_TLS_HANDSHAKE_TIMEOUT', 'TLS handshake timeout')), timeout);
    q.timer.unref();
  }
}
inherit(TLSSocket, net.Socket);

for (const key of ['bytesRead', 'bytesWritten', 'connecting', 'pending', 'bufferSize',
  'localAddress', 'localFamily', 'localPort', 'remoteAddress', 'remoteFamily', 'remotePort']) {
  Object.defineProperty(TLSSocket.prototype, key, { get() { return this[kSession].raw[key]; } });
}
for (const key of ['ref', 'unref', 'setKeepAlive', 'setNoDelay']) {
  TLSSocket.prototype[key] = function(...args) { this[kSession].raw[key]?.(...args); return this; };
}
Object.defineProperty(TLSSocket.prototype, 'timeout', {
  get() { return this[kSession].timeout ?? this[kSession].raw.timeout; },
});
Object.assign(TLSSocket.prototype, {
  address() { return this[kSession].raw.address?.() ?? {}; },
  connect(...args) { this[kSession].raw.connect(...args); return this; },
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
  getCipher() { return this[kSession].info?.cipher; },
  getProtocol() { return this[kSession].info?.protocol || null; },
  getCertificate() { return peerCertificate(this, true); },
  getPeerCertificate() { return peerCertificate(this, false); },
  isSessionReused() { return !!this[kSession].info?.reused; },
  setServername(name) {
    const q = this[kSession];
    if (typeof name !== 'string') invalid('servername');
    if (q.server) throw error('ERR_TLS_SNI_FROM_SERVER', 'SNI is a client option');
    if (q.handle) throw error('ERR_TLS_SOCKET_ALREADY_CONNECTED', 'TLS handshake already started');
    q.host = name;
    q.sendSNI = true;
  },
  setKeyCert(identity) {
    const q = this[kSession];
    if (!q.server || !q.handle) throw error('ERR_TLS_INVALID_STATE', 'No pending server handshake');
    const context = identity?.[kContext] ? identity : createSecureContext(identity);
    H.tlsIdentity(q.handle, context[kContext], false);
  },
  _read() {
    const q = this[kSession];
    if (!core.step(q.state, 'selecting')) q.raw.resume();
  },
  _write(chunk, encoding, cb) { send(this, 'write', bytes(chunk, 'write'), cb); },
  _writev(chunks, cb) { send(this, 'write', Buffer.concat(chunks.map(entry => entry.chunk)), cb); },
  _final(cb) { send(this, 'shutdown', null, cb); },
  _destroy(err, cb) {
    const q = this[kSession];
    if (!core.step(q.state, 'destroy')) { cb(err); return; }
    q.hadError = !!err;
    if (err && this.secureConnecting) this.authorizationError = err.code || err.message;
    this.secureConnecting = false;
    clearTimeout(q.timer);
    clearTimeout(q.idleTimer);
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
  const raw = options.socket || new net.Socket({ allowHalfOpen: true, signal: options.signal, blockList: options.blockList });
  const socket = new TLSSocket(raw, { ...options, isServer: false });
  socket.once('secure', () => { if (!socket.destroyed) socket.emit('secureConnect'); });
  if (cb) socket.once('secureConnect', cb);
  if (options.timeout != null) socket.setTimeout(options.timeout);
  if (!options.socket) {
    try { raw.connect(options); }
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
  net.Server.call(this, { ...options, allowHalfOpen: true });
  convertALPNProtocols(options.ALPNProtocols, this);
  if (options.SNICallback != null && typeof options.SNICallback !== 'function') invalid('SNICallback');
  this.ALPNCallback = options.ALPNCallback;
  this[kServer] = {
    isServer: true, requestCert: !!options.requestCert, contexts: [],
    allowHalfOpen: !!options.allowHalfOpen, ALPNProtocols: this.ALPNProtocols, ALPNCallback: this.ALPNCallback,
    handshakeTimeout: options.handshakeTimeout, highWaterMark: options.highWaterMark,
    SNICallback: options.SNICallback,
  };
  this.setSecureContext(options);
  this.on('connection', raw => {
    const socket = new TLSSocket(raw, this[kServer]);
    socket.server = this;
    let handshakeError;
    const failed = err => { handshakeError = err; };
    const report = () => {
      if (handshakeError) this.emit('tlsClientError', handshakeError, socket);
    };
    socket.on('error', failed);
    socket.once('close', report);
    socket.once('secure', () => {
      socket.removeListener('error', failed);
      socket.removeListener('close', report);
      this.emit('secureConnection', socket);
    });
  });
  if (listener) this.on('secureConnection', listener);
}
inherit(Server, net.Server);
Server.prototype.setSecureContext = function(options = {}) {
  // Rotating the listener identity must preserve requestCert and ALPN policy.
  this[kServer].secureContext = secureContext(options);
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
