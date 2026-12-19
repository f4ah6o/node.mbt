// The stream object and listener closures stay in JS. MoonBit owns address
// validation, read credit and the socket/server lifecycle.
const core = R.net;
const { EventEmitter } = R.builtins.events;
const { Duplex } = R.builtins.stream;
const { channel, tracingChannel } = R.builtins.diagnostics_channel;
const clientChannel = channel('net.client.socket');
const serverChannel = channel('net.server.socket');
const listenTrace = tracingChannel('net.server.listen');
const transportOwners = new WeakMap();
// The public client is sometimes a TLSSocket over an internal TCP socket.
// Publish just the public owner for the duration of that connect call.
R.connectTransport = (raw, owner, args) => {
  transportOwners.set(raw, owner);
  try { return raw.connect(...args); }
  finally { transportOwners.delete(raw); }
};
const kSocket = Symbol('socket');
const kServer = Symbol('server');
const isIP = value => core.ip('' + value);
const isIPv4 = value => isIP(value) === 4;
const isIPv6 = value => isIP(value) === 6;

function error(code, message, Type = Error) {
  return Object.assign(new Type(message), { code });
}
function invalid(name, type) {
  throw error('ERR_INVALID_ARG_TYPE', 'The "' + name + '" argument must be of type ' + type, TypeError);
}
function badValue(name) {
  throw error('ERR_INVALID_ARG_VALUE', "The argument '" + name + "' is invalid", TypeError);
}
function validatePort(v) {
  if ((typeof v !== 'number' && typeof v !== 'string') ||
      (typeof v === 'string' && !v.trim()) || !Number.isInteger(+v) || v < 0 || v > 65535) {
    throw error('ERR_SOCKET_BAD_PORT', 'Port should be >= 0 and < 65536. Received ' + String(v), RangeError);
  }
  return +v;
}
function checkCallback(cb) {
  if (typeof cb !== 'function') invalid('callback', 'function');
}
function familyNumber(value) {
  if (value === 'IPv4') return 4;
  if (value === 'IPv6') return 6;
  if (value !== 0 && value !== 4 && value !== 6) badValue('family');
  return value;
}
let resultOrder = 'verbatim';
function checkOrder(value) {
  if (!['ipv4first', 'ipv6first', 'verbatim'].includes(value)) badValue('dnsOrder');
  return value;
}
function resolverError(err, name) {
  if (['EAI_NODATA', 'EAI_NONAME', 'ENOENT'].includes(err.code)) err.code = 'ENOTFOUND';
  err.hostname = name;
  err.message = err.syscall + ' ' + err.code + ' ' + name;
  return err;
}

class GetAddrInfoReqWrap {}
class GetNameInfoReqWrap {}
const promiseHandlers = new WeakMap();
function requestLookup(request, cb, fields, oncomplete, submit) {
  const handlers = promiseHandlers.get(cb);
  if (!handlers) request.callback = cb;
  Object.assign(request, fields, { oncomplete }, handlers);
  // The object returned by the callback API also identifies the pending
  // operation. Keep it visible through ticks and promise reactions started
  // by its completion, then remove it before dispatching the next request.
  function complete(...args) {
    try { request.oncomplete(...args); }
    finally { R.afterCheckpoint(release); }
  }
  R.asyncOwners.set(complete, request);
  submit(complete);
  const release = R.trackRequest(request, request.constructor.name);
  return request;
}

function lookup(host, options, cb) {
  if (typeof options === 'function') { cb = options; options = undefined; }
  if (typeof options === 'number') options = { family: options };
  if (options == null) options = {};
  if (typeof options !== 'object') invalid('options', 'object or number');
  if (!host) badValue('hostname');
  if (typeof host !== 'string') invalid('hostname', 'string');
  if (host.includes('\0')) badValue('hostname');
  checkCallback(cb);
  const family = familyNumber(options.family ?? 0) + 0;
  const hints = options.hints ?? 0;
  const { ADDRCONFIG, V4MAPPED, ALL } = H.dnsFlags;
  if (!Number.isInteger(hints) || hints !== (hints & (ADDRCONFIG | V4MAPPED | ALL))) badValue('hints');
  const all = options.all ?? false;
  if (typeof all !== 'boolean') invalid('options.all', 'boolean');
  if (options.verbatim != null && typeof options.verbatim !== 'boolean') invalid('options.verbatim', 'boolean');
  const order = checkOrder(options.order ?? (options.verbatim == null ? resultOrder : options.verbatim ? 'verbatim' : 'ipv4first'));
  const ip = isIP(host);
  if (ip) {
    if (all) process.nextTick(cb, null, [{ address: host, family: ip }]);
    else process.nextTick(cb, null, host, ip);
    return {};
  }
  let stop;
  function complete(err, list) {
    const callback = this.callback ?? cb;
    if (err) return callback.call(this, resolverError(err, host));
    list.sort((a, b) => core.rank(order, a.family) - core.rank(order, b.family));
    if (all) callback.call(this, null, list);
    else callback.call(this, null, list[0].address, list[0].family);
    stop?.({ addresses: all ? list : list.map(item => item.address) });
  }
  try {
    const request = requestLookup(new GetAddrInfoReqWrap(), cb, { family, hostname: host }, complete,
      done => H.lookup(host, family, hints, done));
    stop = R.startPerformanceEntry?.('dns', 'lookup', {
      hostname: host, family, hints, verbatim: order === 'verbatim', order,
    });
    return request;
  } catch (err) {
    process.nextTick(cb, resolverError(err, host));
    return {};
  }
}
function lookupService(ip, port, cb) {
  if (arguments.length !== 3) throw error('ERR_MISSING_ARGS', 'An address, port and callback are required', TypeError);
  if (typeof ip !== 'string') invalid('address', 'string');
  if (!isIP(ip)) badValue('address');
  port = validatePort(port) + 0;
  checkCallback(cb);
  let stop;
  function complete(err, host, service) {
    const callback = this.callback ?? cb;
    if (err) return callback.call(this, resolverError(err, ip));
    callback.call(this, null, host, service);
    stop?.({ hostname: host, service });
  }
  try {
    const request = requestLookup(new GetNameInfoReqWrap(), cb, { hostname: ip, port }, complete,
      done => H.lookupService(ip, port, done));
    stop = R.startPerformanceEntry?.('dns', 'lookupService', { host: ip, port });
    return request;
  } catch (err) { throw resolverError(err, ip); }
}

const resolver = {
  getDefaultResultOrder: () => resultOrder,
  setDefaultResultOrder(value) { resultOrder = checkOrder(value); },
};
for (const code of ['NODATA', 'FORMERR', 'SERVFAIL', 'NOTFOUND', 'NOTIMP', 'REFUSED', 'BADQUERY',
  'BADNAME', 'BADFAMILY', 'BADRESP', 'CONNREFUSED', 'TIMEOUT', 'EOF', 'FILE', 'NOMEM', 'DESTRUCTION',
  'BADSTR', 'BADFLAGS', 'NONAME', 'BADHINTS', 'NOTINITIALIZED', 'LOADIPHLPAPI', 'ADDRGETNETWORKPARAMS',
  'CANCELLED']) resolver[code] = 'E' + code;
// Argument errors are synchronous on these APIs, except for an empty
// hostname on dns.promises.lookup. Resolution errors reject the promise.
function pendingResult(start, shape) {
  let done;
  const promise = new Promise((resolve, reject) => {
    done = (err, a, b) => err ? reject(err) : resolve(shape(a, b));
    promiseHandlers.set(done, { resolve, reject });
  });
  start(done);
  return promise;
}
const promises = {
  ...resolver,
  lookup(host, options) {
    if (typeof options?.family === 'string') badValue('options.family');
    if (typeof options === 'function') invalid('options', 'object or number');
    if (!host) return Promise.reject(error('ERR_INVALID_ARG_VALUE', 'Empty hostname', TypeError));
    return pendingResult(cb => lookup(host, options, cb), (address, family) =>
      Array.isArray(address) ? address : { address, family });
  },
  lookupService(ip, port) {
    if (arguments.length !== 2) throw error('ERR_MISSING_ARGS', 'An address and port are required', TypeError);
    return pendingResult(cb => lookupService(ip, port, cb), (hostname, service) => ({ hostname, service }));
  },
};
const promisify = Symbol.for('nodejs.util.promisify.custom');
lookup[promisify] = promises.lookup;
lookupService[promisify] = promises.lookupService;
const dns = R.builtins.dns = { ...resolver, ...H.dnsFlags, lookup, lookupService, promises };
R.builtins['dns/promises'] = promises;


function familyName(value = 'ipv4') {
  if (typeof value !== 'string') badValue('family');
  const family = value.toLowerCase();
  if (family !== 'ipv4' && family !== 'ipv6') badValue('family');
  return family;
}

class SocketAddress {
  #address;
  #port;
  #family;
  #flow;
  constructor(options = {}) {
    if (!options || typeof options !== 'object') invalid('options', 'object');
    this.#family = familyName(options.family);
    const v4 = this.#family === 'ipv4';
    const ip = options.address ?? (v4 ? '127.0.0.1' : '::');
    if (typeof ip !== 'string') invalid('address', 'string');
    if (isIP(ip) !== (v4 ? 4 : 6)) throw error('ERR_INVALID_ADDRESS', 'Invalid IP address: ' + ip);
    const flow = options.flowlabel ?? 0;
    if (typeof flow !== 'number') invalid('flowlabel', 'number');
    if (!Number.isInteger(flow) || flow < 0 || flow > (v4 ? 0xffffffff : 0xfffff)) {
      throw error('ERR_OUT_OF_RANGE', 'Invalid IPv6 flow label', RangeError);
    }
    this.#address = H.ipInfo(ip).address;
    this.#port = validatePort(options.port ?? 0);
    this.#flow = v4 ? 0 : flow;
  }
  get address() { return this.#address; }
  get port() { return this.#port; }
  get family() { return this.#family; }
  get flowlabel() { return this.#flow; }
  static isSocketAddress(value) { return !!value && typeof value === 'object' && #address in value; }
  static parse(input) {
    if (typeof input !== 'string') invalid('input', 'string');
    if (!input || input.trim() !== input) return;
    try {
      const url = new URL('http://' + input);
      const address = url.hostname.replace(/^\[|\]$/g, '');
      const family = isIP(address);
      if (family) return new SocketAddress({ address, family: 'ipv' + family, port: +url.port });
    } catch { return undefined; }
  }
  toJSON() {
    return { address: this.address, port: this.port, family: this.family, flowlabel: this.flowlabel };
  }
}

function socketAddress(value, family) {
  if (SocketAddress.isSocketAddress(value)) return value;
  if (typeof value !== 'string') invalid('address', 'string or SocketAddress');
  return new SocketAddress({ address: value, family });
}
function addressBytes(info) { return new Uint8Array(H.ipInfo(info.address).bytes); }

class BlockList {
  #rules = core.rules.create();
  static isBlockList(value) { return !!value && typeof value === 'object' && #rules in value; }
  static get PRIVATE_RANGES() {
    return ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '::1/128',
      '169.254.0.0/16', 'fe80::/10', 'fc00::/7'];
  }
  #change(add, kind, input, end, prefix, family) {
    const start = socketAddress(input, family);
    const last = kind === 'Range' ? socketAddress(end, family) : start;
    const v4 = start.family === 'ipv4';
    let label = kind + ': ' + (v4 ? 'IPv4 ' : 'IPv6 ') + start.address;
    if (kind === 'Subnet') {
      if (typeof prefix !== 'number') invalid('prefix', 'number');
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > (v4 ? 32 : 128)) {
        throw error('ERR_OUT_OF_RANGE', 'Invalid prefix length', RangeError);
      }
      label += '/' + prefix;
    }
    if (kind === 'Range') label += '-' + last.address;
    if (!core.rules.change(this.#rules, add, kind, label, addressBytes(start), addressBytes(last), prefix)) {
      badValue('start');
    }
  }
  #cidr(add, input) {
    if (typeof input !== 'string') invalid('cidr', 'string');
    const match = /^([^/]+)\/(\d+)$/.exec(input);
    if (!match || !isIP(match[1])) badValue('cidr');
    this.#change(add, 'Subnet', match[1], null, +match[2], 'ipv' + isIP(match[1]));
  }
  addAddress(value, family) { this.#change(true, 'Address', value, null, 0, family); }
  removeAddress(value, family) { this.#change(false, 'Address', value, null, 0, family); }
  addAddresses(values, family) {
    if (!Array.isArray(values)) invalid('addresses', 'Array');
    for (const value of values) this.addAddress(value, family);
  }
  addRange(a, b, family) { this.#change(true, 'Range', a, b, 0, family); }
  removeRange(a, b, family) { this.#change(false, 'Range', a, b, 0, family); }
  addSubnet(value, prefix, family) { this.#change(true, 'Subnet', value, null, prefix, family); }
  removeSubnet(value, prefix, family) { this.#change(false, 'Subnet', value, null, prefix, family); }
  addCIDR(cidr) { this.#cidr(true, cidr); }
  removeCIDR(cidr) { this.#cidr(false, cidr); }
  addCIDRs(values) {
    if (!Array.isArray(values)) invalid('cidrs', 'Array');
    for (const value of values) this.addCIDR(value);
  }
  check(value, family) {
    if (typeof value !== 'string' && !SocketAddress.isSocketAddress(value)) invalid('address', 'string or SocketAddress');
    let info;
    try { info = socketAddress(value, family); }
    catch (err) {
      if (err.code === 'ERR_INVALID_ADDRESS' || err.code === 'ERR_INVALID_ARG_VALUE') return false;
      throw err;
    }
    return core.rules.check(this.#rules, addressBytes(info));
  }
  get size() { return core.rules.size(this.#rules); }
  get rules() {
    const values = [];
    core.rules.list(this.#rules, str => values.push(str));
    return values;
  }
  clear() { this.#rules = core.rules.create(); }
  toJSON() { return this.rules; }
  fromJSON(input) {
    if (typeof input === 'string') input = JSON.parse(input);
    if (!Array.isArray(input)) invalid('input', 'Array or JSON string');
    for (const rule of input) {
      const parts = /^(Address|Range|Subnet): (IPv[46]) (\S+)$/.exec(rule);
      if (!parts) continue;
      const [, kind, family, body] = parts;
      if (kind === 'Address') this.addAddress(body, family);
      else if (kind === 'Range') {
        const [first, last] = body.split('-');
        this.addRange(first, last, family);
      } else this.addCIDR(body);
    }
  }
}

function normalizeArgs(args) {
  const first = args[0], last = args[args.length - 1];
  const cb = typeof last === 'function' ? last : null;
  if (first !== null && typeof first === 'object') return [first, cb];
  if (typeof first === 'string' && Number.isNaN(+first)) return [{ path: first }, cb];
  return [{ port: first, host: typeof args[1] === 'string' ? args[1] : undefined }, cb];
}

function inherit(ctor, parent) {
  Object.setPrototypeOf(ctor.prototype, parent.prototype);
  Object.setPrototypeOf(ctor, parent);
}

function checkTrafficClass(value, name) {
  if (typeof value !== 'number' || (name === 'tos' && Number.isNaN(value))) {
    throw R.invalidArgType(name, 'number', value);
  }
  if (!core.trafficClass(value)) {
    throw error('ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. It must be an integer from 0 to 255.', RangeError);
  }
  return value;
}

function Socket(options) {
  if (!(this instanceof Socket)) return new Socket(options);
  if (typeof options === 'number') options = { fd: options };
  if (options == null) options = {};
  if (typeof options !== 'object') invalid('options', 'object');
  if (options.fd != null) {
    if (typeof options.fd !== 'number') invalid('options.fd', 'number');
    if (!Number.isInteger(options.fd) || options.fd < 0) throw error('ERR_OUT_OF_RANGE', 'Invalid fd', RangeError);
    R.unsupported('net.Socket({fd}) (adopting existing descriptors)');
  }
  for (const name of ['objectMode', 'readableObjectMode', 'writableObjectMode']) {
    if (options[name]) {
      throw error('ERR_INVALID_ARG_VALUE', "The property 'options." + name + "' is not supported. Received " + String(options[name]), TypeError);
    }
  }
  if (options.blockList != null && !BlockList.isBlockList(options.blockList)) invalid('options.blockList', 'BlockList');
  if (options.typeOfService !== undefined) checkTrafficClass(options.typeOfService, 'options.typeOfService');
  const { onread } = options;
  const directRead = typeof onread?.callback === 'function' &&
    (typeof onread.buffer === 'function' || onread.buffer instanceof Uint8Array);
  this[kSocket] = {
    onread: directRead ? onread : null, readPaused: false, readBuffer: null,
    blockList: options.blockList,
    state: core.socket(), id: 0, bytesRead: 0, bytesWritten: 0,
    keepAlive: options.keepAlive, delay: options.keepAliveInitialDelay || 0, tos: options.typeOfService,
    noDelay: options.noDelay, referenced: true, timeout: null, waiting: null,
    local: null, remote: null, hadError: false, reset: false, server: null,
  };
  Duplex.call(this, {
    ...options, allowHalfOpen: !!options.allowHalfOpen, emitClose: false, autoDestroy: true,
    read: undefined, write: undefined, writev: undefined, final: undefined, destroy: undefined,
  });
  this.on('end', markPeerEnd);
  // An already-aborted signal invokes _destroy during Duplex construction.
  // Initialize the socket before connect() runs, retaining the queued error
  // and close notifications from the handle-less abort.
  const q = this[kSocket];
  if (this.destroyed && options.signal?.aborted && core.step(q.state, 'initialize')) {
    this._undestroy();
    q.initialAbort = true;
  }
}
inherit(Socket, Duplex);

function markPeerEnd() {
  if (!this.allowHalfOpen) this.write = writeAfterPeerEnd;
}
function writeAfterPeerEnd(data, encoding, callback) {
  // A final reply in the end listener is still permitted. Once the
  // writable side has finished, a remote FIN is reported as EPIPE.
  if (!this.writableEnded) return Duplex.prototype.write.call(this, data, encoding, callback);
  const cb = typeof encoding === 'function' ? encoding : callback;
  const failure = error('EPIPE', 'This socket has been ended by the other party');
  if (typeof cb === 'function') process.nextTick(cb, failure);
  this.destroy(failure);
  return false;
}

Object.defineProperties(Socket.prototype, {
  connecting: { get() { return core.step(this[kSocket].state, 'connecting'); } },
  pending: { get() { return core.step(this[kSocket].state, 'pending'); } },
  readyState: { get() { return core.ready(this[kSocket].state, !!this.readable, !!this.writable); } },
  bytesRead: { get() { return this[kSocket]?.bytesRead; } },
  bytesWritten: { get() {
    const q = this[kSocket];
    return q && q.bytesWritten + (this.writableLength || 0);
  } },
  _handle: { get() {
    const q = this[kSocket];
    if (!q?.id || this.destroyed) return null;
    if (q.handleId !== q.id) {
      const id = q.handleId = q.id;
      const active = () => q.id === id && !this.destroyed;
      q.handle = {
        hasRef: () => active() && q.referenced,
        hasPendingRead: () => active() && core.step(q.state, 'open') && H.tcpPending(id),
        ref: () => { if (active()) this.ref(); },
        unref: () => { if (active()) this.unref(); },
        setKeepAlive: (enabled, delay, interval, count) => {
          if (active()) H.tcpConfigure(id, 'keepAlive', enabled, delay, interval, count);
        },
        setTypeOfService: value => { if (active()) H.tcpConfigure(id, 'tos', true, value); },
        getTypeOfService: () => active() ? H.tcpConfigure(id, 'tos', false) : q.tos ?? 0,
        get bytesRead() { return q.bytesRead; },
        get bytesWritten() { return q.bytesWritten; },
      };
    }
    return q.handle;
  } },
  bufferSize: { get() { return this[kSocket].id ? this.writableLength : undefined; } },
  localAddress: { get() { return this[kSocket].local?.address; } },
  localFamily: { get() { return this[kSocket].local?.family; } },
  localPort: { get() { return this[kSocket].local?.port; } },
  remoteAddress: { get() { return this[kSocket].remote?.address; } },
  remoteFamily: { get() { return this[kSocket].remote?.family; } },
  remotePort: { get() { return this[kSocket].remote?.port; } },
});

function refresh(socket) {
  const q = socket[kSocket];
  if (q.timeout) clearTimeout(q.timeout);
  if (!socket.timeout || socket.destroyed) return;
  q.timeout = setTimeout(() => {
    q.timeout = null;
    if (!socket.destroyed) socket.emit('timeout');
  }, socket.timeout);
  q.timeout.unref();
}
function setReference(owner, key, value) {
  const q = owner[key];
  q.referenced = value;
  if (q.id) H.tcpConfigure(q.id, 'ref', value);
  return owner;
}
function socketOptions(socket) {
  const q = socket[kSocket];
  if (q.noDelay != null) socket.setNoDelay(q.noDelay);
  if (q.keepAlive != null) socket.setKeepAlive(q.keepAlive, q.delay, q.interval, q.count);
  if (q.tos !== undefined) socket.setTypeOfService(q.tos);
  if (!q.referenced) socket.unref();
}
function startRead(socket) {
  const q = socket[kSocket];
  if (q.readPaused || !core.step(q.state, 'read')) return;
  try {
    let size = 0;
    if (q.onread) {
      const buffer = q.onread.buffer;
      const target = typeof buffer === 'function' ? buffer.call(socket) : buffer;
      if (!(target instanceof Uint8Array) || !target.byteLength) badValue('onread.buffer');
      size = Math.min(65536, target.byteLength);
      q.readBuffer = target;
    }
    H.tcpRead(q.id, size);
  }
  catch (err) { socket.destroy(err); }
}
function disconnected(socket) {
  const q = socket[kSocket];
  if (!core.step(q.state, 'close')) return;
  q.id = 0;
  q.local = null;
  socket.emit('close', q.hadError);
}
class TCPConnectWrap {
  constructor(socket, address, port) { Object.assign(this, {socket, address, port}); }
}

function openSocket(socket, adoptedId) {
  const q = socket[kSocket];
  const dispatch = (name, a, b) => {
    if (name === 'close') forget();
    if (id === q.id && q.connectRequest && ['connect', 'error', 'close'].includes(name)) {
      q.connectRequest();
      q.connectRequest = null;
    }
    socketEvent(socket, id, name, a, b);
  };
  const id = adoptedId || H.tcpOpen(dispatch);
  if (adoptedId) H.tcpAttach(id, dispatch);
  const forget = R.trackHandle(socket, 'TCPSocketWrap', () => q.referenced);
  return id;
}

function socketEvent(socket, id, name, a, b) {
  const q = socket[kSocket];
  if (q.id !== id) return;
  if (name === 'close') return disconnected(socket);
  if (socket.destroyed) return;
  if (name === 'data' || name === 'end') H.tcpPending(id, true);
  if (name === 'error') {
    if (socket.connecting && q.fail) q.fail(a);
    else socket.destroy(a);
    return;
  }
  refresh(socket);
  if (name === 'connect' && core.step(q.state, 'connected')) {
    const stop = q.stopConnect;
    q.stopConnect = null;
    q.fail = null;
    clearTimeout(q.attemptTimer);
    q.local = a;
    q.remote = b;
    socketOptions(socket);
    socket.emit('connect');
    socket.emit('ready');
    if (q.waiting) {
      const task = q.waiting;
      q.waiting = null;
      task.run();
    }
    if (!socket.destroyed) startRead(socket);
    stop?.();
  } else if (name === 'data' && core.step(q.state, 'data')) {
    const chunk = Buffer.from(a);
    q.bytesRead += chunk.length;
    if (q.onread) {
      const buffer = q.readBuffer;
      q.readBuffer = null;
      if (buffer.byteLength < chunk.length) {
        socket.destroy(error('ERR_BUFFER_OUT_OF_BOUNDS', 'onread buffer was detached'));
        return;
      }
      buffer.set(chunk);
      // Returning false from onread suspends native reads without changing
      // the Readable flowing state. Explicit pause() does both.
      if (q.onread.callback.call(socket, chunk.length, buffer) === false) q.readPaused = true;
      else startRead(socket);
    } else if (socket.push(chunk)) startRead(socket);
  } else if (name === 'end' && core.step(q.state, 'eof')) {
    socket.push(null);
    // A peer can half-close without sending a byte. Poll EOF even on a
    // socket without a data listener, leaving any unread payload buffered.
    socket.read(0);
  }
}

Object.assign(Socket.prototype, {
  address() { return { ...this[kSocket].local }; },
  pause() {
    if (this[kSocket].onread) this[kSocket].readPaused = true;
    return Duplex.prototype.pause.call(this);
  },
  resume() {
    const q = this[kSocket];
    if (q.readPaused) {
      q.readPaused = false;
      startRead(this);
    }
    return Duplex.prototype.resume.call(this);
  },
  setNoDelay(value = true) {
    const q = this[kSocket];
    q.noDelay = !!value;
    if (core.step(q.state, 'open')) H.tcpConfigure(q.id, 'noDelay', q.noDelay);
    return this;
  },
  setKeepAlive(value = false, initialDelay = 0, interval, count) {
    if (value !== null && typeof value === 'object') {
      ({ enable: value, initialDelay, interval, count } = value);
    }
    const q = this[kSocket];
    q.keepAlive = !!value;
    q.delay = Number(initialDelay) || 0;
    q.interval = interval === undefined ? undefined : Number(interval);
    q.count = count === undefined ? undefined : Number(count) | 0;
    if (core.step(q.state, 'open')) {
      this._handle.setKeepAlive(q.keepAlive, core.seconds(q.delay),
        q.interval === undefined ? undefined : core.seconds(q.interval), q.count);
    }
    return this;
  },
  setTypeOfService(value) {
    const q = this[kSocket];
    q.tos = checkTrafficClass(value, 'tos');
    if (core.step(q.state, 'open')) this._handle.setTypeOfService(value);
    return this;
  },
  getTypeOfService() {
    const q = this[kSocket];
    return core.step(q.state, 'open') ? this._handle.getTypeOfService() : q.tos ?? 0;
  },
  setTimeout(ms, callback) {
    if (typeof ms !== 'number') invalid('msecs', 'number');
    if (!Number.isFinite(ms) || ms < 0) throw error('ERR_OUT_OF_RANGE', 'Invalid timeout', RangeError);
    this.timeout = ms;
    if (callback) {
      if (ms) this.once('timeout', callback);
      else this.removeListener('timeout', callback);
    }
    refresh(this);
    return this;
  },
  ref() { return setReference(this, kSocket, true); },
  unref() { return setReference(this, kSocket, false); },
  _read() { startRead(this); },
  _write(chunk, encoding, cb) {
    const q = this[kSocket];
    if (this.connecting) {
      q.waiting = { run: () => this._write(chunk, encoding, cb), fail: cb };
      return;
    }
    if (!core.step(q.state, 'open')) return cb(error('ERR_SOCKET_CLOSED', 'Socket is closed'));
    if (typeof chunk === 'string') chunk = Buffer.from(chunk, encoding);
    const size = chunk.byteLength;
    refresh(this);
    try {
      H.tcpWrite(q.id, chunk, err => {
        if (!err) q.bytesWritten += size;
        refresh(this);
        cb(err);
      });
    } catch (err) { cb(err); }
  },
  _writev(chunks, cb) {
    this._write(Buffer.concat(chunks.map(({ chunk, encoding }) =>
      typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk)), 'buffer', cb);
  },
  _final(cb) {
    const q = this[kSocket];
    if (this.connecting) {
      q.waiting = { run: () => this._final(cb), fail: cb };
      return;
    }
    if (!core.step(q.state, 'open')) return cb();
    const done = err => cb(err?.code === 'ENOTCONN' ? null : err);
    try { H.tcpShutdown(q.id, done); }
    catch (err) { done(err); }
  },
  _destroy(err, cb) {
    const q = this[kSocket];
    const connecting = this.connecting;
    if (!core.step(q.state, 'destroy')) return cb(err);
    q.hadError = !!err;
    q.readBuffer = null;
    q.readPaused = false;
    q.initialAbort = false;
    clearTimeout(q.timeout);
    clearTimeout(q.attemptTimer);
    q.stopConnect = null;
    q.fail = null;
    if (q.waiting) {
      const task = q.waiting;
      q.waiting = null;
      process.nextTick(task.fail, err || error('ERR_SOCKET_CLOSED', 'Socket is closed'));
    }
    if (q.id) H.tcpClose(q.id, q.reset);
    // The server owns only live clients. Release that reference at destroy,
    // before libuv completes the independent close callback for the socket.
    if (q.server) {
      const server = q.server;
      q.server = null;
      core.listen(server[kServer].state, 'disconnect');
      drained(server);
    }
    if (q.id) return cb(err);
    // No libuv close callback can arrive. Finalize this generation before
    // user code may re-open the object and leave just its event queued.
    core.step(q.state, 'close');
    cb(err);
    if (connecting) process.nextTick(() => this.emit('close', !!err));
    else process.nextTick(() => this.emit('close'));
  },
  resetAndDestroy() {
    this[kSocket].reset = true;
    return this.destroy();
  },
  destroySoon() {
    if (this.writableFinished) this.destroy();
    else {
      this.once('finish', () => this.destroy());
      if (!this.writableEnded) this.end();
    }
  },
});

let autoSelect = true;
let attemptTimeout = 500;
function connectHost(socket, options, addresses, port) {
  const q = socket[kSocket];
  if (q.initialAbort) {
    q.initialAbort = false;
    const generation = q.generation;
    process.nextTick(() => { if (q.generation === generation && socket.connecting) socket.destroy(); });
    return;
  }
  const errors = [];
  if (addresses.length > 1) socket.autoSelectFamilyAttemptedAddresses = [];
  let next = 0;
  function attempt() {
    if (!socket.connecting) return;
    const { address, family } = addresses[next++];
    const more = next < addresses.length;
    if (q.blockList?.check(address, 'ipv' + family)) {
      if (more) return attempt();
      return socket.destroy(error('ERR_IP_BLOCKED', 'IP address is blocked: ' + address));
    }
    const id = openSocket(socket);
    q.id = id;
    q.fail = err => {
      if (q.id !== id || !socket.connecting) return;
      q.stopConnect = null;
      q.connectRequest?.();
      q.connectRequest = null;
      clearTimeout(q.attemptTimer);
      Object.assign(err, { address, port, message: 'connect ' + err.code + ' ' + address + ':' + port });
      errors.push(err);
      if (err.code !== 'ETIMEDOUT') socket.emit('connectionAttemptFailed', address, port, family, err);
      if (more) {
        H.tcpClose(id);
        q.id = 0;
        attempt();
      } else if (errors.length === 1) socket.destroy(err);
      else socket.destroy(Object.assign(new AggregateError(errors, 'connect ' + errors[0].code), { code: errors[0].code }));
    };
    if (!q.referenced) socket.unref();
    if (socket.autoSelectFamilyAttemptedAddresses) socket.autoSelectFamilyAttemptedAddresses.push(address + ':' + port);
    socket.emit('connectionAttempt', address, port, family);
    if (socket.destroyed) return;
    const local = options.localAddress ?? (options.localPort ? (family === 4 ? '0.0.0.0' : '::') : undefined);
    try {
      H.tcpConnect(id, address, port, local, options.localPort ?? 0);
      q.connectRequest = R.trackRequest(new TCPConnectWrap(socket, address, port), 'TCPConnectWrap');
      q.stopConnect = R.startPerformanceEntry?.('net', 'connect', { host: address, port });
    }
    catch (err) { process.nextTick(q.fail, err); return; }
    if (more) {
      q.attemptTimer = setTimeout(() => {
        if (socket.connecting && q.id === id) {
          socket.emit('connectionAttemptTimeout', address, port, family);
          if (q.fail) q.fail(error('ETIMEDOUT', 'Connection attempt timed out'));
        }
      }, Math.max(10, options.autoSelectFamilyAttemptTimeout ?? attemptTimeout));
      q.attemptTimer.unref();
    }
  }
  attempt();
}

Socket.prototype.connect = function(...args) {
  const [options, cb] = Array.isArray(args[0]) ? args[0] : normalizeArgs(args);
  if (clientChannel.hasSubscribers) clientChannel.publish({ socket: transportOwners.get(this) || this });
  if (options.path != null && options.port == null) R.unsupported('net.connect(path) (Unix sockets)');
  if (options.port == null) throw error('ERR_MISSING_ARGS', 'A port or path is required', TypeError);
  const port = validatePort(options.port);
  const host = options.host || 'localhost';
  if (typeof host !== 'string') invalid('options.host', 'string');
  if (host.includes('\0')) {
    throw error('ERR_INVALID_ARG_VALUE', "The property 'options.host' must be a string without null bytes.", TypeError);
  }
  if (options.autoSelectFamily != null && typeof options.autoSelectFamily !== 'boolean') {
    invalid('options.autoSelectFamily', 'boolean');
  }
  if (options.autoSelectFamilyAttemptTimeout != null) {
    const timeout = options.autoSelectFamilyAttemptTimeout;
    if (typeof timeout !== 'number') invalid('options.autoSelectFamilyAttemptTimeout', 'number');
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2147483647) {
      throw error('ERR_OUT_OF_RANGE', 'Invalid connection timeout', RangeError);
    }
  }
  const family = familyNumber(options.family ?? 0);
  if (options.localAddress != null && !isIP(options.localAddress)) {
    throw error('ERR_INVALID_IP_ADDRESS', 'Invalid IP address: ' + options.localAddress, TypeError);
  }
  if (options.localPort != null) validatePort(options.localPort);
  if (options.lookup != null && typeof options.lookup !== 'function') invalid('options.lookup', 'function');
  const q = this[kSocket];
  if (!core.step(q.state, 'start')) throw error('ERR_SOCKET_ALREADY_CONNECTED', 'Socket is already connected');
  if (this.destroyed) {
    this._undestroy();
    if (this.write === writeAfterPeerEnd) delete this.write;
    q.local = q.remote = null;
    q.bytesRead = q.bytesWritten = 0;
    q.reset = q.hadError = false;
    delete this.autoSelectFamilyAttemptedAddresses;
  }
  // A lookup from a destroyed connection can finish after the same object
  // has been connected again. Never let it activate this new connection.
  const generation = q.generation = {};
  this._host = host;
  if (cb) this.once('connect', cb);
  refresh(this);
  const literal = isIP(host);
  if (literal) {
    process.nextTick(() => {
      if (generation === q.generation) connectHost(this, options, [{ address: host, family: literal }], port);
    });
    return this;
  }
  const all = !family && !options.localAddress && (options.autoSelectFamily ?? autoSelect);
  const hints = options.hints ?? (family ? 0 : dns.ADDRCONFIG);
  const resolve = options.lookup || dns.lookup;
  resolve(host, { family, hints, all }, (err, value, version) => {
    if (q.generation !== generation || !this.connecting) return;
    if (err) {
      this.emit('lookup', err, undefined, undefined, host);
      process.nextTick(() => { if (generation === q.generation && this.connecting) this.destroy(err); });
      return;
    }
    const list = Array.isArray(value) ? value : [{ address: value, family: version }];
    const unique = new Set(), first = [], second = [];
    for (const entry of list) {
      const { address, family } = entry;
      this.emit('lookup', null, address, family, host);
      if (generation !== q.generation || !this.connecting) return;
      if (unique.has(address) || !isIP(address) || isIP(address) !== family) continue;
      unique.add(address);
      if (!first.length || first[0].family === family) first.push(entry);
      else second.push(entry);
    }
    const addresses = [];
    for (let i = 0; i < Math.max(first.length, second.length); i++) {
      if (first[i]) addresses.push(first[i]);
      if (second[i]) addresses.push(second[i]);
    }
    if (!addresses.length) {
      const address = list[0]?.address;
      const reason = isIP(address) ? error('ERR_INVALID_ADDRESS_FAMILY', 'Invalid address family')
        : error('ERR_INVALID_IP_ADDRESS', 'Invalid IP address: ' + address);
      process.nextTick(() => { if (generation === q.generation && this.connecting) this.destroy(reason); });
    } else connectHost(this, options, addresses, port);
  });
  return this;
};

function createConnection(...args) {
  const [options, cb] = normalizeArgs(args);
  const socket = new Socket(options);
  if (options.timeout != null) socket.setTimeout(options.timeout);
  return socket.connect([options, cb]);
}

function Server(options, listener) {
  if (!(this instanceof Server)) return new Server(options, listener);
  if (typeof options === 'function') { listener = options; options = undefined; }
  if (options == null) options = {};
  if (typeof options !== 'object') invalid('options', 'object');
  EventEmitter.call(this);
  this.allowHalfOpen = !!options.allowHalfOpen;
  this.pauseOnConnect = !!options.pauseOnConnect;
  this.noDelay = !!options.noDelay;
  this.keepAlive = !!options.keepAlive;
  this.keepAliveInitialDelay = options.keepAliveInitialDelay || 0;
  this.highWaterMark = options.highWaterMark;
  if (options.blockList != null && !BlockList.isBlockList(options.blockList)) invalid('options.blockList', 'BlockList');
  this.blockList = options.blockList;
  this[kServer] = { state: core.server(), id: 0, referenced: true, address: null, cancel: null };
  if (listener != null) this.on('connection', listener);
}
inherit(Server, EventEmitter);
Object.defineProperties(Server.prototype, {
  listening: { get() { return core.listen(this[kServer].state, 'listening'); } },
  _connections: { get() { return core.count(this[kServer].state); } },
});

function drained(server) {
  const q = server[kServer];
  if (core.listen(q.state, 'drained')) {
    if (q.cancel) { q.cancel(); q.cancel = null; }
    process.nextTick(() => server.emit('close'));
  }
}

function takeSocket({id, local, remote}, options) {
  const socket = new Socket(options);
  const client = socket[kSocket];
  openSocket(socket, id);
  core.step(client.state, 'connected');
  Object.assign(client, { id, local, remote });
  socketOptions(socket);
  return socket;
}

// A received descriptor can be consumed only once. Cluster needs to choose
// a listening Server and stream options before starting any native reads.
const received = new WeakMap();
R.receiveTCP = (info, deferred) => {
  if (deferred) {
    const token = {};
    received.set(token, info);
    return token;
  }
  const socket = takeSocket(info);
  startRead(socket);
  return socket;
};
R.releaseTCP = token => {
  const info = received.get(token);
  if (info) {
    received.delete(token);
    H.tcpClose(info.id);
  }
};
R.exportTCP = (socket, keepOpen) => {
  if (!(socket instanceof Socket) || !socket[kSocket])
    throw error('ERR_INVALID_HANDLE_TYPE', 'This handle type cannot be sent', TypeError);
  if (socket.encrypted) R.unsupported('IPC transfer of a TLS session');
  const q = socket[kSocket];
  if (!q.id || !core.step(q.state, 'open')) throw error('ERR_SOCKET_CLOSED', 'Socket is closed');
  const id = q.id;
  // uv_read can finish earlier in the same loop turn. Its bytes are already
  // out of the kernel, so passing the descriptor cannot transfer them.
  if (H.tcpPending(id, false)) R.unsupported('IPC transfer with an undispatched socket read');
  if (keepOpen) return { id };
  if (socket.readableLength) R.unsupported('IPC transfer with buffered, unread socket bytes');
  H.tcpRead(id, null);
  const reading = core.step(q.state, 'data');
  const paused = q.readPaused;
  q.readPaused = true;
  return { id, finish(err) {
    if (q.id !== id || socket.destroyed) return;
    if (!err) return socket.destroy();
    q.readPaused = paused;
    if (reading) startRead(socket);
  }};
};

function accepted(server, id, local, remote) {
  const q = server[kServer];
  if (!server.listening || (server.blockList && (!remote ||
      server.blockList.check(remote.address, remote.family)))) {
    H.tcpClose(id);
    return;
  }
  if (server.maxConnections != null && core.count(q.state) >= server.maxConnections) {
    H.tcpClose(id);
    server.emit('drop', {
      localAddress: local?.address, localPort: local?.port, localFamily: local?.family,
      remoteAddress: remote?.address, remotePort: remote?.port, remoteFamily: remote?.family,
    });
    return;
  }
  const socket = takeSocket({id, local, remote}, {
    allowHalfOpen: server.allowHalfOpen, keepAlive: server.keepAlive,
    keepAliveInitialDelay: server.keepAliveInitialDelay, noDelay: server.noDelay,
    highWaterMark: server.highWaterMark,
  });
  core.listen(q.state, 'accept');
  socket[kSocket].server = server;
  socket.server = socket._server = server;
  if (server.pauseOnConnect) socket.pause();
  else startRead(socket);
  server.emit('connection', socket);
  if (serverChannel.hasSubscribers) serverChannel.publish({ socket });
}

function bind(server, host, port, backlog, ipv6Only, exclusive) {
  const q = server[kServer];
  if (!core.listen(q.state, 'opening')) return;
  try {
    if (R.clusterListen && !exclusive) {
      q.release = R.clusterListen({address:host, port, backlog, ipv6Only:!!ipv6Only}, {
        ready(address) {
          if (!core.listen(q.state, 'listen')) return;
          q.address = address;
          if (listenTrace.asyncEnd.hasSubscribers) listenTrace.asyncEnd.publish({ server });
          process.nextTick(() => { if (q.address === address) server.emit('listening'); });
        },
        fail(err) {
          if (!core.listen(q.state, 'failed')) return;
          q.release = null;
          if (q.cancel) { q.cancel(); q.cancel = null; }
          if (listenTrace.error.hasSubscribers) listenTrace.error.publish({ server, error: err });
          server.emit('error', err);
        },
        deliver(token) {
          const info = received.get(token);
          if (!info || !server.listening) return false;
          if (server.maxConnections != null && core.count(q.state) >= server.maxConnections &&
              !server.dropMaxConnection) return false;
          received.delete(token);
          accepted(server, info.id, info.local, info.remote);
          return true;
        },
        close(callback) { server.close(callback); }
      });
      return;
    }
    const id = H.tcpOpen((name, a, b, c) => {
      if (name === 'close') forget();
      if (name === 'connection') {
        if (id !== q.id) H.tcpClose(a);
        else accepted(server, a, b, c);
      } else if (id === q.id && name === 'close') {
        q.id = 0;
        core.listen(q.state, 'unbind');
        drained(server);
      } else if (id === q.id && name === 'error') server.emit('error', a);
    });
    const forget = R.trackHandle(server, 'TCPServerWrap', () => q.referenced);
    q.id = id;
    q.address = H.tcpListen(id, host, port, backlog, !!ipv6Only);
    core.listen(q.state, 'listen');
    if (listenTrace.asyncEnd.hasSubscribers) listenTrace.asyncEnd.publish({ server });
    if (!q.referenced) server.unref();
    process.nextTick(() => { if (q.id === id && server.listening) server.emit('listening'); });
  } catch (err) {
    core.listen(q.state, 'failed');
    if (q.id) H.tcpClose(q.id);
    q.id = 0;
    q.address = null;
    if (q.cancel) { q.cancel(); q.cancel = null; }
    Object.assign(err, { address: host, port, syscall: 'listen', message: 'listen ' + err.code + ' ' + host + ':' + port });
    if (listenTrace.error.hasSubscribers) listenTrace.error.publish({ server, error: err });
    process.nextTick(() => server.emit('error', err));
  }
}

Object.assign(Server.prototype, {
  listen(...args) {
    let [options, callback] = normalizeArgs(args);
    if (options.path != null || options.fd != null || options.handle != null) {
      R.unsupported('net.Server.listen(path/fd/handle) (only TCP loopback is supported)');
    }
    if (args[0] && typeof args[0] === 'object' && !('port' in options)) badValue('options');
    const host = options.host || '127.0.0.1';
    const port = validatePort(typeof args[0] === 'function' ? 0 : options.port ?? 0);
    if (!core.allowed(host, port)) R.unsupported('net.Server.listen (requires loopback and port 0)');
    const backlog = options.backlog || (typeof args[1] === 'number' ? args[1] : args[2]) || 511;
    const q = this[kServer];
    if (!core.listen(q.state, 'start')) throw error('ERR_SERVER_ALREADY_LISTEN', 'Listen method has been called more than once');
    if (listenTrace.asyncStart.hasSubscribers) listenTrace.asyncStart.publish({ server: this, options });
    if (callback) this.once('listening', callback);
    const signal = options.signal;
    if (signal) {
      const abort = () => this.close();
      if (signal.aborted) { process.nextTick(abort); return this; }
      signal.addEventListener('abort', abort, { once: true });
      q.cancel = () => signal.removeEventListener('abort', abort);
    }
    const start = () => bind(this, host === 'localhost' ? '127.0.0.1' : host, port,
      typeof backlog === 'number' ? backlog : 511, options.ipv6Only, options.exclusive);
    if (options.host) process.nextTick(start);
    else start();
    return this;
  },
  address() { return this[kServer].address ? { ...this[kServer].address } : null; },
  getConnections(cb) {
    checkCallback(cb);
    process.nextTick(cb, null, core.count(this[kServer].state));
    return this;
  },
  close(cb) {
    const q = this[kServer];
    const running = core.listen(q.state, 'close');
    if (cb) {
      checkCallback(cb);
      if (running) this.once('close', cb);
      else this.once('close', () => cb(error('ERR_SERVER_NOT_RUNNING', 'Server is not running')));
    }
    if (running) {
      q.address = null;
      if (q.release) { q.release(); q.release = null; }
      if (q.id) H.tcpClose(q.id);
      q.id = 0;
      core.listen(q.state, 'unbind');
      drained(this);
    } else if (!q.id && !core.count(q.state)) process.nextTick(() => this.emit('close'));
    return this;
  },
  ref() { return setReference(this, kServer, true); },
  unref() { return setReference(this, kServer, false); },
});
if (Symbol.asyncDispose) {
  Server.prototype[Symbol.asyncDispose] = function() {
    return new Promise((resolve, reject) => {
      this.close(err => err && err.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(err) : resolve());
    });
  };
}

function createServer(options, callback) { return new Server(options, callback); }
R.builtins.net = {
  isIP, isIPv4, isIPv6, SocketAddress, BlockList, Socket, Stream: Socket, Server, createServer,
  createConnection, connect: createConnection, _normalizeArgs: normalizeArgs,
  getDefaultAutoSelectFamily: () => autoSelect,
  setDefaultAutoSelectFamily(value) {
    if (typeof value !== 'boolean') invalid('value', 'boolean');
    autoSelect = value;
  },
  getDefaultAutoSelectFamilyAttemptTimeout: () => attemptTimeout,
  setDefaultAutoSelectFamilyAttemptTimeout(value) {
    if (typeof value !== 'number') invalid('value', 'number');
    if (!Number.isInteger(value) || value < 1 || value > 2147483647) throw error('ERR_OUT_OF_RANGE', 'Invalid connection timeout', RangeError);
    attemptTimeout = Math.max(10, value);
  },
};
