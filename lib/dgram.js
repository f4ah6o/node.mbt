// Datagram dispatch shares the libuv completion queue with TCP and fs.
const net = R.builtins.net;
const { EventEmitter } = R.builtins.events;
const { promisify } = R.builtins.util;
const socketChannel = R.builtins.diagnostics_channel.channel('udp.socket');
const core = R.net.udp;
const kState = Symbol('state symbol');
const state = (socket, op) => core.step(socket[kState].state, op);
function error(code, message, Type = Error) {
  const err = new Type(message);
  return code.startsWith('ERR_') ? R.codedError(err, code) : Object.assign(err, { code });
}
function invalid(name) { throw error('ERR_INVALID_ARG_TYPE', 'Invalid UDP ' + name, TypeError); }
function closedError() { return error('ERR_SOCKET_DGRAM_NOT_RUNNING', 'Not running'); }
function check(socket) { if (state(socket, 'stopped')) throw closedError(); }
function mismatch() { return error('ERR_SOCKET_DGRAM_IS_CONNECTED', 'Already connected'); }
function disconnected() { return error('ERR_SOCKET_DGRAM_NOT_CONNECTED', 'Not connected'); }
function blocked(q, address) {
  // A resolver may return a literal from the other family. Apply the
  // destination rules before the UDP handle checks family compatibility.
  if (q.options.sendBlockList?.check(address, 'ipv' + (net.isIP(address) || q.family))) {
    return error('ERR_IP_BLOCKED', 'IP(' + address + ') is blocked by net.BlockList');
  }
}
function portNumber(value, canBind) {
  if (!['number', 'string'].includes(typeof value) || !String(value).trim() ||
      !Number.isInteger(+value) || +value < (canBind ? 0 : 1) || +value > 65535) {
    const range = canBind ? 'options.port should be >= 0' : 'Port should be > 0';
    throw error('ERR_SOCKET_BAD_PORT', range + ' and < 65536. Received ' + R.received(value) + '.', RangeError);
  }
  return +value;
}
function numericAddress(address, name) {
  if (typeof address !== 'string') throw R.invalidArgType(name, 'string', address);
  if (!net.isIP(address)) {
    const binding = name === 'options.address';
    const label = binding ? 'property' : 'argument';
    const method = binding ? 'bindSync' : 'connectSync';
    throw error('ERR_INVALID_ARG_VALUE', "The " + label + " '" + name + "' must be a numeric IP address; " +
      method + ' does not perform DNS resolution. Received ' + R.builtins.util.inspect(address), TypeError);
  }
}
function packet(input, list) {
  if (typeof input === 'string') return Buffer.from(input);
  if (ArrayBuffer.isView(input)) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const name = list ? 'buffer list arguments' : 'buffer';
  throw error('ERR_INVALID_ARG_TYPE', 'The "' + name + '" argument must be of type string or an instance ' +
    'of Buffer, TypedArray, or DataView. Received ' + R.received(list || input), TypeError);
}

function packetRange(input, offset, length) {
  const data = packet(input);
  const start = offset >>> 0, size = length >>> 0;
  if (start + size > data.length) {
    const name = start > data.length ? 'offset' : 'length';
    throw error('ERR_BUFFER_OUT_OF_BOUNDS', '"' + name + '" is outside of buffer bounds', RangeError);
  }
  return data.subarray(start, start + size);
}

function packetList(input) {
  if (!Array.isArray(input)) return [packet(input)];
  if (!input.length) return [Buffer.alloc(0)];
  // Snapshot the list and its view boundaries, but leave the underlying
  // bytes live until address resolution finishes and libuv sees the send.
  const list = new Array(input.length);
  for (let i = 0; i < list.length; i++) list[i] = packet(input[i], input);
  return list;
}

const constants = { UV_UDP_IPV6ONLY: 1, UV_UDP_REUSEADDR: 4, UV_UDP_REUSEPORT: 64 };
const ownerToken = Symbol('udp owner');
const errno = name => -R.builtins.os.constants.errno[name];
function status(err) {
  if (Number.isInteger(err.errno) && err.errno < 0) return err.errno;
  throw err;
}

class SendWrap extends R.net.AsyncWrap {}

// uv_udp_init creates a handle but no fd and no active receiver. Closing
// always retires that handle through the same libuv notification, including
// sockets that were never bound and handles used without a public Socket.
class UDP extends R.net.AsyncWrap {
  #id;
  #owner;
  #resource;
  #untrack;
  #closing = false;
  #referenced = true;
  #bound = false;
  #receiving = false;
  #onclose;
  constructor(token, owner) {
    super();
    if (token === ownerToken) this.#owner = owner;
    this.#id = R.netDispatch.udpOpen((kind, data, peer) => this.#dispatch(kind, data, peer));
    this.#resource = R.net.createAsyncWrap('UDPWRAP', this);
    this.#untrack = R.trackHandle(this.#owner ?? this, 'UDPWrap', () => this.#referenced);
  }
  get owner() { return this.#owner; }
  getAsyncId() { return this.#id ? super.getAsyncId() : -1; }
  getProviderType() { return this.#id ? super.getProviderType() : 0; }
  get fd() { return this.#closing ? errno('EBADF') : H.udpSetting(this.#id, 'fd', 0); }
  hasRef() { return this.#id ? this.#referenced : undefined; }
  #reference(enabled) {
    if (this.#closing) return;
    H.udpSetting(this.#id, 'ref', +enabled);
    this.#referenced = enabled;
  }
  ref() { this.#reference(true); }
  unref() { this.#reference(false); }
  close(callback) {
    if (this.#closing) return;
    this.#closing = true;
    this.#onclose = R.net.closeAfterCheck(() => {
      this.#untrack();
      this.#referenced = false;
      try {
        if (typeof callback === 'function') this.#resource.runInCallbackScope(callback, this);
      } finally {
        this.#resource.emitDestroy();
        this.#id = 0;
        this.#resource = this.#onclose = this.#untrack = undefined;
      }
    });
    H.udpClose(this.#id);
  }
  #dispatch(kind, data, peer) {
    if (kind === 'close') return this.#onclose();
    if (this.#closing || !this.#receiving || typeof this.onmessage !== 'function') return;
    const bytes = kind === 'message' ? Buffer.from(data) : undefined;
    const count = bytes ? bytes.length : status(data);
    this.#resource.runInCallbackScope(this.onmessage, this, count, this, bytes, peer);
  }
  open() { R.unsupported('UDP.open (adopting a socket)'); }
  #bind(family, host, port, flags) {
    if (this.#closing) return errno('EBADF');
    if (typeof host !== 'string' || net.isIP(host) !== family) return errno('EINVAL');
    if (!R.net.allowed(host, port)) return errno('EACCES');
    // libuv 1.48 has no UV_UDP_REUSEPORT.
    if (flags & constants.UV_UDP_REUSEPORT) return errno('ENOTSUP');
    try {
      H.udpBind(this.#id, host, port, flags & constants.UV_UDP_REUSEADDR, flags & constants.UV_UDP_IPV6ONLY);
      this.#bound = true;
      return 0;
    } catch (err) { return status(err); }
  }
  bind(host, port, flags) { return this.#bind(4, host, port, flags); }
  bind6(host, port, flags) { return this.#bind(6, host, port, flags); }
  #receive(enabled) {
    if (this.#closing) return errno('EBADF');
    try {
      H.udpSetting(this.#id, 'receiving', +enabled);
      this.#receiving = enabled;
      return 0;
    } catch (err) { return status(err); }
  }
  recvStart() { return this.#receive(true); }
  recvStop() { return this.#receive(false); }
  #address(out, peer) {
    if (this.#closing) return errno('EBADF');
    let address;
    try { address = H.udpAddress(this.#id, peer); }
    catch (err) { return status(err); }
    Object.assign(out, address);
    return 0;
  }
  getsockname(out) { return this.#address(out, false); }
  getpeername(out) { return this.#address(out, true); }
  #prepare(family, host) {
    if (this.#closing) return errno('EBADF');
    if (typeof host !== 'string' || net.isIP(host) !== family) return errno('EINVAL');
    if (!this.#owner && !R.net.allowed(host, 0)) return errno('EACCES');
    if (this.#bound) return 0;
    // Avoid an implicit wildcard bind in libuv on a fresh raw handle.
    return this.#bind(family, family === 6 ? '::1' : '127.0.0.1', 0, 0);
  }
  #connect(family, host, port) {
    const error = this.#prepare(family, host);
    if (error) return error;
    try { H.udpConnect(this.#id, host, port); return 0; }
    catch (err) { return status(err); }
  }
  connect(host, port) { return this.#connect(4, host, port); }
  connect6(host, port) { return this.#connect(6, host, port); }
  disconnect() {
    if (this.#closing) return errno('EBADF');
    try { H.udpConnect(this.#id); return 0; }
    catch (err) { return status(err); }
  }
  #send(family, request, chunks, count, port, host, callback) {
    if (this.#closing) return errno('EBADF');
    if (typeof port === 'boolean') {
      if (!this.#bound) return errno('EBADF');
      callback = port;
      port = 0;
      host = null;
    } else {
      const error = this.#prepare(family, host);
      if (error) return error;
    }
    const parts = chunks.slice(0, count);
    const bytes = parts.length === 1 ? packet(parts[0]) : Buffer.concat(parts.map(part => packet(part)));
    let release, resource;
    function sent(err, size) {
      try {
        if (callback) resource.runInCallbackScope(request.oncomplete, request, err?.errno ?? 0, size);
      } finally {
        resource.emitDestroy();
        R.afterCheckpoint(release);
      }
    }
    let size;
    try { size = R.netDispatch.udpSend(this.#id, bytes, host, port, sent); }
    catch (err) { return status(err); }
    // A positive return encodes synchronous completion even for an
    // empty datagram. Only a queued send owns an async_hooks resource.
    if (size !== undefined) return size + 1;
    resource = R.net.createAsyncWrap('UDPSENDWRAP', request);
    release = R.trackRequest(request, 'SendWrap');
    return 0;
  }
  send(...args) { return this.#send(4, ...args); }
  send6(...args) { return this.#send(6, ...args); }
  setTTL(value) {
    if (this.#closing) return errno('EBADF');
    try { H.udpSetting(this.#id, 'ttl', value); return 0; }
    catch (err) { return status(err); }
  }
  bufferSize(value, receive, context) {
    try {
      if (!this.#closing) return H.udpSetting(this.#id, receive ? 'recv' : 'send', value);
      throw R.builtins.util._errnoException(errno('EBADF'), 'setsockopt');
    } catch (err) {
      const number = status(err);
      Object.assign(context, {
        errno: number, code: err.code, message: R.builtins.util.getSystemErrorMessage(number),
        syscall: receive ? 'uv_recv_buffer_size' : 'uv_send_buffer_size',
      });
    }
  }
  getSendQueueSize() { return this.#closing ? 0 : H.udpSetting(this.#id, 'size', 0); }
  getSendQueueCount() { return this.#closing ? 0 : H.udpSetting(this.#id, 'count', 0); }
}

function createHandle(type, lookup, owner) {
  if (lookup !== undefined && typeof lookup !== 'function') throw R.invalidArgType('lookup', 'function', lookup);
  if (type !== 'udp4' && type !== 'udp6') {
    throw error('ERR_SOCKET_BAD_TYPE', 'Bad socket type specified. Valid types are: udp4, udp6', TypeError);
  }
  const handle = new UDP(ownerToken, owner);
  const family = type === 'udp6' ? 6 : 4;
  handle.lookup = (host, callback) => {
    if (!host) host = family === 6 ? '::1' : '127.0.0.1';
    if (lookup) return lookup(host, family, callback);
    if (net.isIP(host) === family) return process.nextTick(callback, null, host, family);
    return R.builtins.dns.lookup(host, family, callback);
  };
  if (family === 6) {
    handle.bind = handle.bind6;
    handle.connect = handle.connect6;
    handle.send = handle.send6;
  }
  return handle;
}

function newHandle(type, lookup) { return createHandle(type, lookup); }
function _createSocketHandle(host, port, type, fd, flags) {
  if (Number.isInteger(fd) && fd > 0) R.unsupported('UDP.open (adopting a socket)');
  const handle = newHandle(type);
  if (host || port) {
    const code = handle.bind(host, port || 0, flags);
    if (code) { handle.close(); return code; }
  }
  return handle;
}

R.net.exposeDatagram = bindings => {
  bindings.set('udp_wrap', { UDP, SendWrap, constants: { ...constants } });
  R.builtins['internal/dgram'] = { kStateSymbol: kState, newHandle, _createSocketHandle };
};

function socketOptions(input) {
  const source = input && typeof input === 'object' ? input : { type: input };
  const options = { type: source.type, lookup: source.lookup };
  for (const key of ['recvBufferSize', 'sendBufferSize']) {
    const value = source[key];
    if (!value) continue;
    const name = 'options.' + key;
    if (typeof value !== 'number') throw R.invalidArgType(name, 'number', value);
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      const range = Number.isInteger(value) ? '>= 0 && <= 4294967295' : 'an integer';
      const given = R.builtins.util.inspect(value, { numericSeparator: Math.abs(value) > 0x100000000 });
      throw error('ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. It must be ' +
        range + '. Received ' + given, RangeError);
    }
    options[key] = value;
  }
  for (const key of ['receiveBlockList', 'sendBlockList']) {
    const list = source[key];
    if (!list) continue;
    if (!net.BlockList.isBlockList(list)) {
      throw error('ERR_INVALID_ARG_TYPE', 'The "options.' + key +
        '" property must be an net.BlockList. Received ' + R.received(list), TypeError);
    }
    options[key] = list;
  }
  const signal = source.signal;
  if (signal !== undefined && (typeof signal?.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
    throw error('ERR_INVALID_ARG_TYPE', 'The "options.signal" property must be an instance of AbortSignal. Received ' +
      R.received(signal), TypeError);
  }
  return { ...options, signal, reuseAddr: source.reuseAddr, ipv6Only: source.ipv6Only };
}

function Socket(type, listener) {
  if (!(this instanceof Socket)) return new Socket(type, listener);
  const options = socketOptions(type);
  EventEmitter.call(this);
  this.type = options.type;
  const v6 = this.type === 'udp6';
  this[kState] = {
    state: core.create(), options, queue: undefined, family: v6 ? 6 : 4,
    loopback: v6 ? '::1' : '127.0.0.1', connecting: false, receiving: false,
  };
  if (typeof listener === 'function') this.on('message', listener);
  this[kState].handle = createHandle(this.type, options.lookup, this);
  const { signal } = options;
  if (signal) {
    const abort = () => { if (!state(this, 'stopped')) this.close(); };
    if (signal.aborted) abort();
    else {
      const subscription = EventEmitter.addAbortListener(signal, abort);
      this.once('close', () => subscription[Symbol.dispose]());
    }
  }
  if (socketChannel.hasSubscribers) socketChannel.publish({ socket: this });
}
Object.setPrototypeOf(Socket.prototype, EventEmitter.prototype);
Object.setPrototypeOf(Socket, EventEmitter);

function onMessage(count, handle, chunk, peer) {
  const socket = handle.owner;
  if (!state(socket, 'open')) return;
  if (count < 0) return socket.emit('error', R.builtins.util._errnoException(count, 'recvmsg'));
  const block = socket[kState].options.receiveBlockList;
  if (block && (!peer || block.check(peer.address, peer.family.toLowerCase()))) return;
  peer.size = count;
  socket.emit('message', chunk, peer);
}

// Register in EventEmitter order. A failed bind must remove only its own
// listener before user error handlers can start a fresh attempt.
function afterBind(socket, callback, failed) {
  function remove() {
    socket.removeListener(EventEmitter.errorMonitor, onError);
    socket.removeListener('listening', onReady);
  }
  function onError() { remove(); failed?.(); }
  function onReady() { remove(); callback.call(socket); }
  socket.on(EventEmitter.errorMonitor, onError);
  socket.on('listening', onReady);
}

function bind(socket, args, sync) {
  check(socket);
  const q = socket[kState];
  const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
  const options = args[0] && typeof args[0] === 'object' ? args[0] : { port: args[0], address: args[1] };
  if (options.fd != null) R.unsupported('dgram.bind({fd}) (adopting a socket)');
  const port = portNumber(options.port ?? 0, true);
  if (sync && options.address) numericAddress(options.address, 'options.address');
  const requested = options.address || q.loopback;
  if (!R.net.allowed(requested, port)) R.unsupported('dgram.bind (requires loopback and port 0)');
  if (!state(socket, 'bind')) throw error('ERR_SOCKET_ALREADY_BOUND', 'Socket is already bound');
  if (cb) afterBind(socket, cb);
  const start = (lookupError, address) => {
    if (!state(socket, 'binding')) return;
    let bound = false;
    try {
      if (lookupError) throw lookupError;
      if (!R.net.allowed(address, port)) R.unsupported('dgram.bind (lookup must return loopback)');
      const flags = (q.options.reuseAddr ? constants.UV_UDP_REUSEADDR : 0) |
        (q.options.ipv6Only ? constants.UV_UDP_IPV6ONLY : 0);
      const result = q.handle.bind(address, port, flags);
      if (result) throw R.builtins.util._exceptionWithHostPort(result, 'bind', address, port);
      bound = true;
      q.handle.onmessage = onMessage;
      const receiving = q.handle.recvStart();
      if (receiving) throw R.builtins.util._errnoException(receiving, 'recvStart');
      q.receiving = true;
      if (q.options.recvBufferSize) setting(socket, 'recv', q.options.recvBufferSize);
      if (q.options.sendBufferSize) setting(socket, 'send', q.options.sendBufferSize);
    } catch (err) {
      if (bound) {
        q.handle.close();
        q.receiving = false;
        q.handle = createHandle(socket.type, q.options.lookup, socket);
      }
      state(socket, 'failed');
      if (sync) throw err;
      socket.emit('error', err);
      return;
    }
    state(socket, 'bound');
    if (sync) process.nextTick(() => { if (state(socket, 'open')) socket.emit('listening'); });
    else socket.emit('listening');
  };
  R.withTriggerAsyncId(q.handle.getAsyncId(), resolve, socket, requested, sync, start);
  return sync ? socket.address() : socket;
}

function whenBound(socket, cb, sync = false) {
  if (state(socket, 'idle')) bind(socket, [], sync);
  if (!state(socket, 'binding')) return cb();
  const q = socket[kState];
  if (!q.queue) {
    q.queue = [];
    afterBind(socket, () => {
      const queue = q.queue;
      q.queue = undefined;
      for (const run of queue) run();
    }, () => { q.queue = undefined; });
  }
  q.queue.push(cb);
}
function resolve(socket, host, sync, cb) {
  const q = socket[kState];
  if (!host) host = q.loopback;
  if (typeof host !== 'string') invalid('address');
  // A user resolver sees even numeric addresses. Only synchronous socket
  // operations and the default literal fast path bypass it.
  if (!sync) return q.handle.lookup(host, cb);
  // Synchronous callers have already validated the numeric address.
  // The family-specific handle supplies the normal bind/connect errno.
  return cb(null, host);
}

function connect(socket, port, address, cb, sync) {
  if (sync) check(socket);
  const q = socket[kState];
  port = portNumber(port, false);
  if (!sync) {
    if (typeof address === 'function') {
      cb = address;
      address = undefined;
    }
    if (address !== undefined && typeof address !== 'string') throw R.invalidArgType('address', 'string', address);
    check(socket);
  }
  if (q.connecting || state(socket, 'connected')) throw mismatch();
  if (sync) {
    if (address != null && address !== '') numericAddress(address, 'address');
    if (state(socket, 'binding')) throw error('ERR_SOCKET_ALREADY_BOUND', 'Socket is already bound');
    if (state(socket, 'idle')) bind(socket, [], true);
  }
  q.connecting = true;
  function done(err, ip) {
    q.connecting = false;
    if (!state(socket, 'open')) return;
    if (!err) err = blocked(q, ip);
    if (!err) {
      const result = q.handle.connect(ip, port);
      if (result) err = R.builtins.util._exceptionWithHostPort(result, 'connect', address, port);
    }
    if (err) {
      if (sync) throw err;
      process.nextTick(() => {
        if (!cb) return socket.emit('error', err);
        socket.removeListener('connect', cb);
        cb(err);
      });
      return;
    }
    state(socket, 'connect');
    // An asynchronous lookup has already committed the notification.
    // Only connectSync suppresses its deferred event on immediate close.
    process.nextTick(() => { if (!sync || state(socket, 'open')) socket.emit('connect'); });
  }
  whenBound(socket, () => {
    if (cb) socket.once('connect', cb);
    const trigger = q.handle.getAsyncId();
    resolve(socket, address, sync, (err, ip) => R.withTriggerAsyncId(trigger, done, err, ip));
  }, sync);
  return socket;
}

const BufferSizeError = class NodeError extends Error {
  constructor(info) {
    super('Could not get or set buffer size: ' + info.syscall + ' returned ' +
      info.code + ' (' + info.message + ')');
    R.codedError(this, 'ERR_SOCKET_BUFFER_SIZE');
    Object.defineProperty(this, 'name', { value: 'SystemError', configurable: true, writable: true });
    Object.defineProperty(this, 'info', { value: info, configurable: true, enumerable: true });
    for (const key of ['errno', 'syscall']) {
      Object.defineProperty(this, key, {
        configurable: true, enumerable: true,
        get() { return this.info[key]; },
        set(value) { this.info[key] = value; },
      });
    }
  }
};

function setting(socket, key, value) {
  const handle = socket[kState].handle;
  if ((key === 'recv' || key === 'send') && value >>> 0 !== value) {
    throw error('ERR_SOCKET_BAD_BUFFER_SIZE', 'Buffer size must be a positive integer', TypeError);
  }
  if (!handle) {
    const method = { size: 'getSendQueueSize', count: 'getSendQueueCount', ttl: 'setTTL' }[key] || 'bufferSize';
    throw new TypeError("Cannot read properties of null (reading '" + method + "')");
  }
  if (key === 'size') return handle.getSendQueueSize();
  if (key === 'count') return handle.getSendQueueCount();
  if (key === 'ttl') {
    const err = handle.setTTL(value);
    if (err) throw R.builtins.util._errnoException(err, 'setTTL');
    return value;
  }
  const info = {};
  const size = handle.bufferSize(value, key === 'recv', info);
  if (size === undefined) throw new BufferSizeError(info);
  return size;
}

function afterSend(code, size) {
  const err = code ? R.builtins.util._exceptionWithHostPort(code, 'send', this.address, this.port) : null;
  this.callback(err, size);
}

Object.assign(Socket.prototype, {
  bind(...args) { return bind(this, args, false); },
  bindSync(options = {}) {
    check(this);
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw R.invalidArgType('options', 'object', options);
    }
    if (!state(this, 'idle')) throw error('ERR_SOCKET_ALREADY_BOUND', 'Socket is already bound');
    return bind(this, [options], true);
  },
  connect(port, address, cb) { connect(this, port, address, cb, false); },
  connectSync(port, address) { connect(this, port, address, undefined, true); },
  disconnect() {
    if (!state(this, 'connected')) throw disconnected();
    const error = this[kState].handle.disconnect();
    if (error) throw R.builtins.util._errnoException(error, 'connect');
    state(this, 'disconnect');
  },
  address() {
    check(this);
    const out = {};
    const result = this[kState].handle.getsockname(out);
    if (result) throw R.builtins.util._errnoException(result, 'getsockname');
    return out;
  },
  remoteAddress() {
    check(this);
    if (!state(this, 'connected')) throw disconnected();
    const out = {};
    const result = this[kState].handle.getpeername(out);
    if (result) throw R.builtins.util._errnoException(result, 'getpeername');
    return out;
  },
  send(input, offset, length, port, address, cb) {
    const q = this[kState];
    const connected = state(this, 'connected');
    if (connected) {
      if (typeof length === 'number') {
        input = packetRange(input, offset, length);
        if (typeof port === 'function') { cb = port; port = null; }
      } else {
        cb = offset;
      }
      if (port || address) throw mismatch();
    } else if (!address && (!port || typeof port === 'function')) {
      // Short form send(data, port[, address][, callback]).
      cb = port;
      port = offset;
      address = length;
    } else {
      input = packetRange(input, offset, length);
    }
    const list = packetList(input);
    if (!connected) port = portNumber(port, false);
    if (typeof cb !== 'function') cb = undefined;
    if (typeof address === 'function') { cb = address; address = undefined; }
    if (address != null && typeof address !== 'string') throw R.invalidArgType('address', 'string', address);
    check(this);
    const trigger = q.handle.getAsyncId();
    const send = (err, ip) => {
      if (err) {
        if (cb) process.nextTick(cb, err);
        else process.nextTick(() => this.emit('error', err));
        return;
      }
      // A successful address lookup may finish after close. The packet
      // was never submitted, so there is no send completion to report.
      if (!state(this, 'open')) return;
      const denial = blocked(q, ip ?? this.remoteAddress().address);
      if (denial) { if (cb) process.nextTick(cb, denial); return; }
      const req = new SendWrap();
      req.list = list;
      req.address = address;
      req.port = port;
      if (cb) { req.callback = cb; req.oncomplete = afterSend; }
      const result = connected ? q.handle.send(req, list, list.length, !!cb)
        : q.handle.send(req, list, list.length, port, ip, !!cb);
      if (cb && result > 0) process.nextTick(cb, null, result - 1);
      if (cb && result < 0) process.nextTick(cb, R.builtins.util._exceptionWithHostPort(result, 'send', address, port));
    };
    const afterLookup = (err, ip) => R.withTriggerAsyncId(trigger, send, err, ip);
    whenBound(this, () => {
      if (connected) afterLookup(null, null);
      else resolve(this, address, false, afterLookup);
    });
  },
  sendto(message, offset, length, port, address, callback) {
    for (const [name, value] of [['offset', offset], ['length', length], ['port', port]]) {
      if (typeof value !== 'number') throw R.invalidArgType(name, 'number', value);
    }
    if (typeof address !== 'string') throw R.invalidArgType('address', 'string', address);
    return this.send(message, offset, length, port, address, callback);
  },
  close(cb) {
    const q = this[kState];
    if (typeof cb === 'function') this.on('close', cb);
    // Only an operation waiting for bind queues a close. An explicit bind
    // with no dependent sends or connects remains immediately cancellable.
    if (q.queue) {
      q.queue.push(() => this.close());
      return this;
    }
    check(this);
    state(this, 'close');
    const handle = q.handle;
    if (q.receiving) handle.recvStop();
    q.receiving = false;
    handle.close();
    q.handle = null;
    // The caller's stores apply to the public close event. The native
    // UDPWRAP remains observable until libuv delivers its own close.
    R.withTriggerAsyncId(handle.getAsyncId(), process.nextTick, () => {
      if (state(this, 'closed')) this.emit('close');
    });
    return this;
  },
  ref() { this[kState].handle?.ref(); return this; },
  unref() { this[kState].handle?.unref(); return this; },
  setTTL(n) {
    if (typeof n !== 'number') throw R.invalidArgType('ttl', 'number', n);
    return setting(this, 'ttl', n);
  },
  setRecvBufferSize(n) { setting(this, 'recv', n); },
  setSendBufferSize(n) { setting(this, 'send', n); },
  getRecvBufferSize() { return setting(this, 'recv', 0); },
  getSendBufferSize() { return setting(this, 'send', 0); },
  getSendQueueSize() { return setting(this, 'size', 0); },
  getSendQueueCount() { return setting(this, 'count', 0); },
});
if (Symbol.asyncDispose) Socket.prototype[Symbol.asyncDispose] = async function() {
  if (!state(this, 'stopped')) await Reflect.apply(promisify(this.close), this, []);
};
for (const name of ['setBroadcast', 'setMulticastTTL', 'setMulticastLoopback', 'setMulticastInterface',
  'addMembership', 'dropMembership', 'addSourceSpecificMembership', 'dropSourceSpecificMembership']) {
  Socket.prototype[name] = function() { R.unsupported('dgram.' + name + ' (unicast loopback only)'); };
}
R.builtins.dgram = { Socket, createSocket: (options, cb) => new Socket(options, cb) };
