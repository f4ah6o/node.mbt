// Datagram dispatch shares the libuv completion queue with TCP and fs.
const net = R.builtins.net;
const { EventEmitter } = R.builtins.events;
const socketChannel = R.builtins.diagnostics_channel.channel('udp.socket');
const core = R.net.udp;
const kState = Symbol('datagram');
const state = (socket, op) => core.step(socket[kState].state, op);
function error(code, message, Type = Error) { return Object.assign(new Type(message), { code }); }
function invalid(name) { throw error('ERR_INVALID_ARG_TYPE', 'Invalid UDP ' + name, TypeError); }
function closedError() { return error('ERR_SOCKET_DGRAM_NOT_RUNNING', 'Not running'); }
function check(socket) { if (state(socket, 'stopped')) throw closedError(); }
function mismatch() { return error('ERR_SOCKET_DGRAM_IS_CONNECTED', 'Already connected'); }
function disconnected() { return error('ERR_SOCKET_DGRAM_NOT_CONNECTED', 'Not connected'); }
function blocked(q, address) {
  if (q.options.sendBlockList?.check(address, 'ipv' + q.family)) {
    return error('ERR_IP_BLOCKED', 'IP address is blocked: ' + address);
  }
}
function portNumber(value, canBind) {
  if (!['number', 'string'].includes(typeof value) || !String(value).trim() ||
      !Number.isInteger(+value) || +value < (canBind ? 0 : 1) || +value > 65535) {
    throw error('ERR_SOCKET_BAD_PORT', 'Invalid UDP port', RangeError);
  }
  return +value;
}
function numericAddress(address, name) {
  if (typeof address !== 'string') throw R.invalidArgType(name, 'string', address);
  if (!net.isIP(address)) {
    throw error('ERR_INVALID_ARG_VALUE', 'A numeric IP address is required for synchronous UDP', TypeError);
  }
}
function packet(input) {
  if (typeof input === 'string') return Buffer.from(input);
  if (ArrayBuffer.isView(input)) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  invalid('message');
}

// A UDP handle has an async identity from construction to close. The
// native socket itself can still be opened lazily when binding succeeds.
class UDP extends R.net.AsyncWrap {
  #owner;
  constructor(socket) {
    super();
    this.#owner = socket;
    socket[kState].resource = R.net.createAsyncWrap('UDPWRAP', this);
  }
  get owner() { return this.#owner; }
  hasRef() { return this.#owner[kState].referenced; }
  ref() { this.#owner.ref(); }
  unref() { this.#owner.unref(); }
}

class SendWrap extends R.net.AsyncWrap {}

function submit(q, data, address, ip, port, callback, complete) {
  let release, resource, request;
  function sent(err, count) {
    try {
      if (callback || err) resource.runInCallbackScope(complete, request, err, count);
    } finally {
      resource.emitDestroy();
      R.afterCheckpoint(release);
    }
  }
  let size;
  try { size = R.netDispatch.udpSend(q.id, data, ip, port, sent); }
  catch (err) {
    if (callback) process.nextTick(complete, err);
    return;
  }
  if (size !== undefined) {
    if (callback) process.nextTick(complete, null, size);
    return;
  }
  // uv_udp_send retains its callback until the next libuv turn. Only this
  // path has a native request which can be observed via async_hooks.
  request = new SendWrap();
  request.list = [data];
  request.address = address;
  request.port = port;
  if (callback) {
    request.callback = callback;
    request.oncomplete = complete;
  }
  resource = R.net.createAsyncWrap('UDPSENDWRAP', request);
  release = R.trackRequest(request, 'SendWrap');
}

function Socket(type, listener) {
  if (!(this instanceof Socket)) return new Socket(type, listener);
  const options = type && typeof type === 'object' ? type : { type };
  if (!['udp4', 'udp6'].includes(options.type)) throw error('ERR_SOCKET_BAD_TYPE', 'Expected udp4 or udp6', TypeError);
  if (options.lookup !== undefined && typeof options.lookup !== 'function') {
    throw R.invalidArgType('lookup', 'function', options.lookup);
  }
  for (const key of ['sendBlockList', 'receiveBlockList']) {
    if (options[key] != null && !net.BlockList.isBlockList(options[key])) invalid(key);
  }
  EventEmitter.call(this);
  this.type = options.type;
  const v6 = this.type === 'udp6';
  this[kState] = {
    state: core.create(), id: 0, options, waiting: [], family: v6 ? 6 : 4,
    loopback: v6 ? '::1' : '127.0.0.1', local: null, peer: null,
    referenced: true, connecting: false, lookup: options.lookup,
  };
  if (listener) this.on('message', listener);
  if (options.signal != null) {
    if (typeof options.signal.aborted !== 'boolean' || typeof options.signal.addEventListener !== 'function' ||
        typeof options.signal.removeEventListener !== 'function') invalid('signal');
    const abort = () => { if (!state(this, 'stopped')) this.close(); };
    if (options.signal.aborted) process.nextTick(abort);
    else {
      options.signal.addEventListener('abort', abort, { once: true });
      this.once('close', () => options.signal.removeEventListener('abort', abort));
    }
  }
  // Node exposes the UDPWrap as soon as the socket object exists, even
  // though this host creates its native socket lazily on bind.
  const q = this[kState];
  q.handle = new UDP(this);
  q.untrack = R.trackHandle(this, 'UDPWrap', () => q.referenced);
  if (socketChannel.hasSubscribers) socketChannel.publish({ socket: this });
}
Object.setPrototypeOf(Socket.prototype, EventEmitter.prototype);
Object.setPrototypeOf(Socket, EventEmitter);

function socketEvent(socket, kind, data, peer) {
  const q = socket[kState];
  if (kind === 'close') {
    q.id = 0;
    if (state(socket, 'closed')) {
      // The close notification precedes disposal of the libuv handle.
      try { socket.emit('close'); }
      finally {
        const resource = q.resource;
        q.resource = q.handle = null;
        setImmediate(() => {
          q.untrack();
          resource.emitDestroy();
        }).unref();
      }
    }
  } else if (state(socket, 'open')) {
    if (kind === 'error') socket.emit('error', data);
    else {
      const block = q.options.receiveBlockList;
      if (block && (!peer || block.check(peer.address, peer.family))) return;
      const chunk = Buffer.from(data);
      peer.size = chunk.length;
      socket.emit('message', chunk, peer);
    }
  }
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
  if (cb) socket.once('listening', cb);
  const start = (lookupError, address) => {
    if (!state(socket, 'binding')) return;
    try {
      if (lookupError) throw lookupError;
      if (!R.net.allowed(address, port)) R.unsupported('dgram.bind (lookup must return loopback)');
      if (net.isIP(address) !== q.family) throw error('EINVAL', 'UDP address family mismatch');
      const id = R.netDispatch.udpOpen((kind, data, peer) => {
        if (id !== q.id || kind === 'close') return;
        q.resource.runInCallbackScope(socketEvent, null, socket, kind, data, peer);
      });
      q.id = id;
      q.local = H.udpBind(id, address, port, !!q.options.reuseAddr, !!q.options.ipv6Only);
      if (!q.referenced) H.udpSetting(id, 'ref', 0);
      if (q.options.recvBufferSize) H.udpSetting(id, 'recv', q.options.recvBufferSize);
      if (q.options.sendBufferSize) H.udpSetting(id, 'send', q.options.sendBufferSize);
    } catch (err) {
      if (q.id) H.udpClose(q.id);
      q.id = 0;
      state(socket, 'failed');
      if (cb) socket.removeListener('listening', cb);
      for (const task of q.waiting.splice(0)) task(err);
      if (sync) throw err;
      socket.emit('error', err);
      return;
    }
    state(socket, 'bound');
    if (sync) process.nextTick(() => { if (state(socket, 'open')) socket.emit('listening'); });
    else socket.emit('listening');
    for (const task of q.waiting.splice(0)) task(state(socket, 'open') ? null : closedError());
  };
  R.withTriggerAsyncId(q.resource.asyncId(), resolve, socket, requested, sync, start);
  return sync ? socket.address() : socket;
}

function whenBound(socket, cb, sync = false) {
  if (state(socket, 'idle')) bind(socket, [], sync);
  if (state(socket, 'binding')) socket[kState].waiting.push(cb);
  else cb(null);
}
function resolve(socket, host, sync, cb) {
  const q = socket[kState];
  if (!host) host = q.loopback;
  if (typeof host !== 'string') invalid('address');
  // A user resolver sees even numeric addresses. Only synchronous socket
  // operations and the default literal fast path bypass it.
  const lookup = q.lookup;
  if (!sync && lookup) return lookup(host, q.family, cb);
  const family = net.isIP(host);
  if (sync) {
    if (!family) throw error('ERR_INVALID_IP_ADDRESS', 'A literal IP address is required', TypeError);
    return cb(family === q.family ? null : error('EINVAL', 'UDP address family mismatch'), host);
  }
  if (family === q.family) return process.nextTick(cb, null, host, family);
  return R.builtins.dns.lookup(host, q.family, cb);
}

function connect(socket, port, address, cb, sync) {
  check(socket);
  const q = socket[kState];
  port = portNumber(port, false);
  if (q.connecting || state(socket, 'connected')) throw mismatch();
  if (sync) {
    if (address != null && address !== '') numericAddress(address, 'address');
    if (state(socket, 'binding')) throw error('ERR_SOCKET_ALREADY_BOUND', 'Socket is already bound');
    if (state(socket, 'idle')) bind(socket, [], true);
  } else if (typeof address === 'function') {
    cb = address;
    address = undefined;
  }
  if (address != null && typeof address !== 'string') throw R.invalidArgType('address', 'string', address);
  if (cb != null && typeof cb !== 'function') throw R.invalidArgType('callback', 'function', cb);
  q.connecting = true;
  if (cb) socket.once('connect', cb);
  function done(err, ip) {
    q.connecting = false;
    if (!state(socket, 'open')) return;
    if (!err) err = blocked(q, ip);
    if (!err) {
      try { q.peer = H.udpConnect(q.id, ip, port); }
      catch (failure) { err = failure; }
    }
    if (err) {
      if (cb) socket.removeListener('connect', cb);
      if (sync) throw err;
      if (cb) process.nextTick(() => cb.call(socket, err));
      else socket.emit('error', err);
      return;
    }
    state(socket, 'connect');
    process.nextTick(() => { if (state(socket, 'open')) socket.emit('connect'); });
  }
  whenBound(socket, err => {
    if (err) { q.connecting = false; return; }
    resolve(socket, address, sync, done);
  }, sync);
  return socket;
}

function setting(socket, key, value) {
  check(socket);
  if (!state(socket, 'open')) {
    if (key === 'size' || key === 'count') return 0;
    if (key === 'ttl') throw error('EINVAL', 'Socket is not bound');
    const err = error('ERR_SOCKET_BUFFER_SIZE', 'Socket is not bound');
    err.name = 'SystemError';
    throw err;
  }
  return H.udpSetting(socket[kState].id, key, value);
}

Object.assign(Socket.prototype, {
  bind(...args) { return bind(this, args, false); },
  bindSync(options = {}) {
    check(this);
    if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('options');
    if (!state(this, 'idle')) throw error('ERR_SOCKET_ALREADY_BOUND', 'Socket is already bound');
    return bind(this, [options], true);
  },
  connect(port, address, cb) { connect(this, port, address, cb, false); },
  connectSync(port, address) { connect(this, port, address, undefined, true); },
  disconnect() {
    if (!state(this, 'connected')) throw disconnected();
    H.udpConnect(this[kState].id);
    state(this, 'disconnect');
    this[kState].peer = null;
  },
  address() {
    check(this);
    if (!state(this, 'open')) throw error('EBADF', 'Socket is not bound');
    return { ...this[kState].local };
  },
  remoteAddress() {
    if (!state(this, 'connected')) throw disconnected();
    return { ...this[kState].peer };
  },
  send(input, ...args) {
    check(this);
    const q = this[kState];
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    const connected = state(this, 'connected');
    let data = Array.isArray(input) ? Buffer.concat(input.map(packet)) : packet(input);
    if (args.length >= 3 || (connected && args.length === 2 && typeof args[1] === 'number')) {
      const offset = args.shift(), length = args.shift();
      if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 0 ||
          offset + length > data.length) throw error('ERR_BUFFER_OUT_OF_BOUNDS', 'Invalid UDP byte range', RangeError);
      data = data.subarray(offset, offset + length);
    }
    if (connected && args.length) throw mismatch();
    const port = connected ? 0 : portNumber(args[0], false);
    const address = args[1];
    if (address != null && typeof address !== 'string') throw R.invalidArgType('address', 'string', address);
    const trigger = q.resource.asyncId();
    const complete = (err, count) => {
      if (cb) cb(err, count);
      else if (err && !state(this, 'stopped')) this.emit('error', err);
    };
    const send = (err, ip) => {
      if (err || !state(this, 'open')) { process.nextTick(complete, err || closedError()); return; }
      const denial = blocked(q, ip ?? q.peer?.address);
      if (denial) { process.nextTick(complete, denial); return; }
      submit(q, data, address, ip, port, cb, complete);
    };
    const afterLookup = (err, ip) => R.withTriggerAsyncId(trigger, send, err, ip);
    whenBound(this, err => {
      if (err || connected) afterLookup(err, null);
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
    check(this);
    const q = this[kState];
    if (cb) this.once('close', cb);
    state(this, 'close');
    for (const task of q.waiting.splice(0)) task(closedError());
    if (q.id) H.udpClose(q.id);
    // Preserve the caller's stores for the close event without making it
    // a second native receive callback. The trigger is still the UDP handle.
    R.withTriggerAsyncId(q.resource.asyncId(), process.nextTick, socketEvent, this, 'close');
    return this;
  },
  ref() {
    const q = this[kState];
    if (state(this, 'stopped')) return this;
    q.referenced = true;
    if (state(this, 'open')) H.udpSetting(q.id, 'ref', 1);
    return this;
  },
  unref() {
    const q = this[kState];
    if (state(this, 'stopped')) return this;
    q.referenced = false;
    if (state(this, 'open')) H.udpSetting(q.id, 'ref', 0);
    return this;
  },
  setTTL(n) {
    if (typeof n !== 'number') invalid('TTL');
    return setting(this, 'ttl', n);
  },
  setRecvBufferSize(n) { setting(this, 'recv', n); },
  setSendBufferSize(n) { setting(this, 'send', n); },
  getRecvBufferSize() { return setting(this, 'recv', 0); },
  getSendBufferSize() { return setting(this, 'send', 0); },
  getSendQueueSize() { return setting(this, 'size', 0); },
  getSendQueueCount() { return setting(this, 'count', 0); },
});
if (Symbol.asyncDispose) Socket.prototype[Symbol.asyncDispose] = function() {
  return new Promise(resolve => {
    if (state(this, 'stopped')) resolve();
    else this.close(resolve);
  });
};
for (const name of ['setBroadcast', 'setMulticastTTL', 'setMulticastLoopback', 'setMulticastInterface',
  'addMembership', 'dropMembership', 'addSourceSpecificMembership', 'dropSourceSpecificMembership']) {
  Socket.prototype[name] = function() { R.unsupported('dgram.' + name + ' (unicast loopback only)'); };
}
R.builtins.dgram = { Socket, createSocket: (options, cb) => new Socket(options, cb) };
