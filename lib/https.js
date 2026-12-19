// TLS owns authentication, certificates and record handling. Only plaintext
// emitted by a successfully negotiated TLSSocket reaches the HTTP parser.
const http = R.builtins.http;
const tls = R.builtins.tls;
const net = R.builtins.net;
const createHash = R.builtins.crypto?.createHash;
const { clientOptions, configureServer, captureConnection } = R.httpInternals;

function inherit(child, parent) {
  Object.setPrototypeOf(child, parent);
  Object.setPrototypeOf(child.prototype, parent.prototype);
}

function Server(options, listener) {
  if (!(this instanceof Server)) return new Server(options, listener);
  if (typeof options === 'function') { listener = options; options = {}; }
  options ??= {};
  const config = { ...options, allowHalfOpen: true, noDelay: options.noDelay !== false };
  if (config.ALPNProtocols == null && config.ALPNCallback == null) config.ALPNProtocols = ['http/1.1'];
  tls.Server.call(this, config);
  this.allowHalfOpen = !!options.allowHalfOpen;
  configureServer.call(this, options, listener, 'secureConnection');
  this.on('tlsClientError', (err, socket) => {
    if (!this.emit('clientError', err, socket)) socket.destroy();
  });
}
inherit(Server, tls.Server);
for (const name of ['setTimeout', 'close', 'closeAllConnections', 'closeIdleConnections']) {
  Server.prototype[name] = http.Server.prototype[name];
}

// The public pool tables are enumerable. Represent key material and callbacks
// by opaque identifiers so their values never become property names.
let serial = 0;
const identities = new WeakMap();
const digests = new Map();
const kRequestCheck = Symbol('https.requestIdentityCheck');
const checkedRequests = new WeakSet();
function identity(obj) {
  let id = identities.get(obj);
  if (id === undefined) identities.set(obj, id = ++serial);
  return 'o' + id;
}
function secret(value) {
  if (value == null) return '';
  if (Array.isArray(value)) return JSON.stringify(value.map(secret));
  if (value.pem != null || value.buf != null) {
    return JSON.stringify({ pem: secret(value.pem), buf: secret(value.buf), passphrase: secret(value.passphrase) });
  }
  if (typeof value !== 'string' && !ArrayBuffer.isView(value)) {
    if (typeof value === 'object' || typeof value === 'function') return identity(value);
    return 'invalid' + ++serial;
  }
  if (!createHash) return 'uncached' + ++serial;
  const data = typeof value === 'string' ? Buffer.from(value) :
    Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const digest = createHash('sha256').update(data).digest('hex');
  let id = digests.get(digest);
  if (id === undefined) {
    if (digests.size >= 2048) digests.delete(digests.keys().next().value);
    digests.set(digest, id = ++serial);
  }
  return 'b' + id;
}
function copyBytes(value) {
  if (Array.isArray(value)) return value.map(copyBytes);
  if (ArrayBuffer.isView(value)) return Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  if (value?.pem != null || value?.buf != null) {
    const entry = { ...value };
    for (const field of ['pem', 'buf', 'passphrase']) if (entry[field] != null) entry[field] = copyBytes(entry[field]);
    return entry;
  }
  return value;
}
function protocolKey(value) {
  if (Array.isArray(value)) return JSON.stringify(value.map(protocolKey));
  if (typeof value === 'string') return Buffer.from(value).toString('hex');
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex');
  return 'invalid' + ++serial;
}
const bytesOptions = new Set(['ca', 'cert', 'key', 'pfx', 'crl', 'dhparam', 'sessionIdContext',
  'ALPNProtocols', 'session', 'passphrase']);
const partition = ['ca', 'cert', 'clientCertEngine', 'ciphers', 'key', 'pfx', 'rejectUnauthorized',
  'servername', 'minVersion', 'maxVersion', 'secureProtocol', 'crl', 'honorCipherOrder', 'ecdhCurve',
  'dhparam', 'secureOptions', 'sessionIdContext', 'sigalgs', 'privateKeyIdentifier', 'privateKeyEngine',
  'secureContext', 'checkServerIdentity', 'ALPNProtocols', 'pskCallback', 'SNICallback', 'ALPNCallback',
  'socket', 'session'];
function Agent(options = {}) {
  if (!(this instanceof Agent)) return new Agent(options);
  http.Agent.call(this, { defaultPort: 443, protocol: 'https:', ...options });
  this.defaultPort = this.options.defaultPort;
  this.protocol = this.options.protocol;
  this.maxCachedSessions = options.maxCachedSessions ?? 100;
}
inherit(Agent, http.Agent);
Agent.prototype.addRequest = function (request, options, port, localAddress) {
  // A verifier supplied for this request must run at its own handshake,
  // even when successive requests use the very same callback object.
  // Keep the partition stable across queued dispatch and socket assignment.
  if (typeof options?.checkServerIdentity === 'function' &&
      options.checkServerIdentity !== tls.checkServerIdentity &&
      this.options.checkServerIdentity === undefined) {
    if (!options[kRequestCheck]) options = { ...options, [kRequestCheck]: ++serial };
    checkedRequests.add(request);
  }
  return http.Agent.prototype.addRequest.call(this, request, options, port, localAddress);
};
Agent.prototype.keepSocketAlive = function (socket, response) {
  if (checkedRequests.has(socket._httpMessage)) return false;
  return http.Agent.prototype.keepSocketAlive.call(this, socket, response);
};
Agent.prototype[captureConnection] = function (config) {
  // A request waiting on maxSockets must not observe later mutations to the
  // caller's certificate buffers after its pool partition has been selected.
  for (const name of bytesOptions) {
    if (config[name] != null) config[name] = copyBytes(config[name]);
  }
};
Agent.prototype.getName = function (options = {}) {
  let key = http.Agent.prototype.getName.call(this, options);
  for (const name of partition) {
    key += ':';
    const value = options[name];
    if (value == null || (name === 'servername' && value === options.host)) continue;
    if (name === 'servername' && value === '' && options.host && !net.isIP(options.host)) key += '<no-sni>';
    else if (name === 'ALPNProtocols') key += protocolKey(value);
    else if (bytesOptions.has(name) || name === 'privateKeyIdentifier') key += secret(value);
    else if (typeof value === 'object' || typeof value === 'function') key += identity(value);
    else key += encodeURIComponent(String(value));
  }
  if (options.passphrase != null) key += ':' + secret(options.passphrase);
  if (options[kRequestCheck]) key += ':request-' + options[kRequestCheck];
  return key;
};
Agent.prototype.createConnection = function (options, callback) {
  const config = { ...options };
  if (config.servername === undefined && config.host && !net.isIP(config.host)) config.servername = config.host;
  return tls.connect(config, callback);
};

function request(input, options, callback) {
  const [config, listener] = clientOptions(input, options, callback);
  config._defaultAgent = https.globalAgent;
  return new http.ClientRequest(config, listener);
}
function get(input, options, callback) {
  const req = request(input, options, callback);
  req.end();
  return req;
}
function createServer(options, listener) { return new Server(options, listener); }

const https = R.builtins.https = {
  Agent, globalAgent: new Agent({ keepAlive: true, scheduling: 'lifo', timeout: 5000 }),
  Server, createServer, get, request,
};
