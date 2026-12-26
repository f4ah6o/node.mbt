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
  return R.codedError(new Type(message), code);
}
function invalid(name, type) {
  throw error('ERR_INVALID_ARG_TYPE', 'The "' + name + '" argument must be of type ' + type, TypeError);
}
function badValue(name) {
  throw error('ERR_INVALID_ARG_VALUE', "The argument '" + name + "' is invalid", TypeError);
}
function validatePort(v, name = 'Port') {
  if ((typeof v !== 'number' && typeof v !== 'string') ||
      (typeof v === 'string' && !v.trim()) || !Number.isInteger(+v) || v < 0 || v > 65535) {
    throw error('ERR_SOCKET_BAD_PORT', name + ' should be >= 0 and < 65536. Received ' + R.received(v) + '.', RangeError);
  }
  return +v;
}
function checkCallback(cb) {
  if (typeof cb !== 'function') throw R.invalidArgType('callback', 'function', cb);
}
function familyNumber(value) {
  if (value === 'IPv4') return 4;
  if (value === 'IPv6') return 6;
  if (value !== 0 && value !== 4 && value !== 6) badValue('family');
  return value;
}
let resultOrder = 'verbatim';
function invalidValue(name, value, reason = 'is invalid') {
  const kind = name.includes('.') ? 'property' : 'argument';
  return error('ERR_INVALID_ARG_VALUE', "The " + kind + " '" + name + "' " + reason +
    '. Received ' + R.builtins.util.inspect(value), TypeError);
}
function checkOrder(value, name = 'dnsOrder') {
  if (!['ipv4first', 'ipv6first', 'verbatim'].includes(value)) {
    throw invalidValue(name, value, "must be one of: 'verbatim', 'ipv4first', 'ipv6first'");
  }
  return value;
}
function resolverError(err, name) {
  if (['EAI_NODATA', 'EAI_NONAME', 'ENOENT'].includes(err.code)) err.code = 'ENOTFOUND';
  err.hostname = name;
  err.message = err.syscall + ' ' + err.code + ' ' + name;
  return err;
}

// Publish both identifiers before async_hooks init. Callers can retain a
// request or a socket handle beyond its completion and still inspect them.
const { asyncWrapProviders } = R.builtins.async_hooks;
let assignIdentity;
class AsyncWrap {
  #id;
  #provider;
  static {
    assignIdentity = (owner, type, id) => {
      owner.#id = id;
      owner.#provider = asyncWrapProviders[type];
    };
  }
  getAsyncId() { return this.#id; }
  getProviderType() { return this.#provider; }
}
function createAsyncWrap(type, owner, options) {
  return R.createAsyncResource(type, owner, {
    ...options, onId: id => assignIdentity(owner, type, id),
  });
}
Object.assign(R.net, { AsyncWrap, createAsyncWrap });

class GetAddrInfoReqWrap extends AsyncWrap {}
class GetNameInfoReqWrap extends AsyncWrap {}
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
  const type = request instanceof GetAddrInfoReqWrap ? 'GETADDRINFOREQWRAP' : 'GETNAMEINFOREQWRAP';
  R.asyncOwnerOptions.set(request, { onId: id => assignIdentity(request, type, id) });
  submit(complete);
  const release = R.trackRequest(request, request.constructor.name);
  return request;
}

function lookupOptions(host, options, cb, arity, promise) {
  if (host) {
    if (typeof host !== 'string') throw R.invalidArgType('hostname', 'string', host);
    if (host.includes('\0')) throw invalidValue('hostname', host, 'must be a string without null bytes');
  }
  if (!promise && typeof options === 'function') { cb = options; options = undefined; }
  const numeric = typeof options === 'number';
  if (!numeric && options !== undefined && typeof options !== 'object') {
    if (!promise) checkCallback(arity === 2 ? options : cb);
    throw R.invalidArgType('options', 'object or integer', options);
  }
  if (!promise) checkCallback(cb);
  const raw = numeric ? options : undefined;
  if (numeric || options == null) options = Object.create(null);
  const flags = options.hints ?? 0;
  if (typeof flags !== 'number') throw R.invalidArgType('options.hints', 'number', flags);
  const hints = flags >>> 0;
  const { ADDRCONFIG, V4MAPPED, ALL } = H.dnsFlags;
  if (hints & ~(ADDRCONFIG | V4MAPPED | ALL)) throw invalidValue('hints', hints);
  let family = raw ?? options.family ?? 0;
  if (!promise && family === 'IPv4') family = 4;
  if (!promise && family === 'IPv6') family = 6;
  if (family !== 0 && family !== 4 && family !== 6) {
    throw invalidValue(numeric ? 'family' : 'options.family', family, 'must be one of: 0, 4, 6');
  }
  const all = options.all ?? false;
  if (typeof all !== 'boolean') throw R.invalidArgType('options.all', 'boolean', all);
  const verbatim = options.verbatim;
  if (verbatim != null && typeof verbatim !== 'boolean') throw R.invalidArgType('options.verbatim', 'boolean', verbatim);
  const order = checkOrder(options.order ?? (verbatim == null ? resultOrder : verbatim ? 'verbatim' : 'ipv4first'), 'options.order');
  return { cb, all, order, hints, family: family + 0 };
}
function lookup(host, options, cb) {
  const parsed = lookupOptions(host, options, cb, arguments.length, false);
  if (!host) throw invalidValue('hostname', host, 'must be a non-empty string');
  const ip = isIP(host);
  if (ip) {
    if (parsed.all) process.nextTick(parsed.cb, null, [{ address: host, family: ip }]);
    else process.nextTick(parsed.cb, null, host, ip);
    return {};
  }
  return lookupName(host, parsed, parsed.cb);
}
function lookupName(host, { family, hints, all, order }, cb) {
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
    const name = /[^\x00-\x7f]/.test(host) ? H.dnsName(host) : host;
    const request = requestLookup(new GetAddrInfoReqWrap(), cb, { family, hostname: host }, complete,
      done => H.lookup(name, family, hints, done));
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
  if (arguments.length !== 3) throw error('ERR_MISSING_ARGS', 'The "address", "port", and "callback" arguments must be specified', TypeError);
  if (typeof ip !== 'string') throw R.invalidArgType('address', 'string', ip);
  if (!isIP(ip)) throw invalidValue('address', ip);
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
    const parsed = lookupOptions(host, options, undefined, arguments.length, true);
    if (!host) return Promise.reject(invalidValue('hostname', host, 'must be a non-empty string'));
    const ip = isIP(host);
    if (ip) {
      const entry = { address: host, family: ip };
      return Promise.resolve(parsed.all ? [entry] : entry);
    }
    return pendingResult(cb => lookupName(host, parsed, cb), (address, family) =>
      Array.isArray(address) ? address : { address, family });
  },
  lookupService(ip, port) {
    if (arguments.length !== 2) throw error('ERR_MISSING_ARGS', 'The "address" and "port" arguments must be specified', TypeError);
    return pendingResult(cb => lookupService(ip, port, cb), (hostname, service) => ({ hostname, service }));
  },
};
Object.defineProperty(lookup, R.internalUtil.customPromisifyArgs, { value: ['address', 'family'] });
Object.defineProperty(lookupService, R.internalUtil.customPromisifyArgs, { value: ['hostname', 'service'] });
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
    try { this.#address = H.ipInfo(ip).address; }
    catch (err) {
      // A syntactically correct scoped literal still has to be accepted by
      // the platform's numeric-address parser.
      if (err.code === 'EINVAL') throw error('ERR_INVALID_ADDRESS', 'Invalid IP address: ' + ip);
      throw err;
    }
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
  [Symbol.for('nodejs.util.inspect.custom')](depth, options, inspect) {
    if (depth < 0) return '[SocketAddress]';
    return 'SocketAddress ' + inspect(this.toJSON(), {
      ...options, depth: options.depth == null ? null : options.depth - 1,
    });
  }
}

function socketAddress(value, family) {
  if (SocketAddress.isSocketAddress(value)) return value;
  if (typeof value !== 'string') invalid('address', 'string or SocketAddress');
  if (family !== undefined && typeof family !== 'string') throw R.invalidArgType('family', 'string', family);
  return new SocketAddress({ address: value, family });
}
function addressBytes(info) { return new Uint8Array(H.ipInfo(info.address).bytes); }

// A clone of a BlockList has its own wrapper and the same mutable rules.
// Only a list posted through a MessagePort needs a shared representation.
const blockLists = new WeakMap();
function ruleStrings(rules) {
  const values = [];
  core.rules.list(rules, text => values.push(text));
  return values;
}
function makeRule(kind, input, end, prefix, family) {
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
  return [kind, label, addressBytes(start), addressBytes(last), prefix];
}
function cidrRule(input) {
  if (typeof input !== 'string') invalid('cidr', 'string');
  const match = /^([^/]+)\/(-?\d+)$/.exec(input);
  if (!match || String(+match[2]) !== match[2]) badValue('cidr');
  return makeRule('Subnet', match[1], null, +match[2], match[1].includes(':') ? 'ipv6' : 'ipv4');
}
function parseRule(rule) {
  const parts = /^(Address|Range|Subnet): (IPv[46]) (\S+)$/.exec(rule);
  if (!parts) return;
  const [, kind, family, body] = parts;
  if (kind === 'Subnet') return cidrRule(body);
  const [first, last] = body.split('-');
  return makeRule(kind, first, last, 0, family);
}
function validateArray(name, values) {
  if (!Array.isArray(values)) throw error('ERR_INVALID_ARG_TYPE',
    'The "' + name + '" argument must be an instance of Array. Received ' + R.received(values), TypeError);
}
function changeRules(owner, add, entries) {
  listState(owner, state => {
    for (const entry of entries) if (!core.rules.change(state.rules, add, ...entry)) badValue('start');
  });
}

// Worker messages carry a versioned snapshot of the canonical rule labels.
// Updates are serialized under an atomic lock. Rebuild the MoonBit filters
// only after a remote change. No caller-provided values run under the lock.
const headerBytes = 12;
function ruleBytes(state) {
  return Buffer.from(ruleStrings(state.rules).reverse().join('\n'));
}
function shareList(state) {
  if (state.gate) return state.gate.buffer;
  const bytes = ruleBytes(state);
  const initial = headerBytes + bytes.length;
  const memory = new SharedArrayBuffer(initial, { maxByteLength: initial + 4 * 1024 * 1024 });
  new Uint8Array(memory, headerBytes).set(bytes);
  state.gate = new Int32Array(memory, 0, 3);
  state.gate[2] = bytes.length;
  state.seen = 0;
  return memory;
}
function listState(owner, update) {
  const state = blockLists.get(owner);
  const { gate } = state;
  if (!gate) {
    if (update) update(state);
    return state.rules;
  }
  if (!update && state.seen === Atomics.load(gate, 1)) return state.rules;
  const deadline = H.now() + 2000;
  while (Atomics.compareExchange(gate, 0, 0, 1)) {
    if (H.now() >= deadline) throw error('ERR_INVALID_STATE', 'Shared BlockList owner unavailable');
    Atomics.wait(gate, 0, 1, 5);
  }
  try {
    const version = Atomics.load(gate, 1);
    if (state.seen !== version) {
      const length = Atomics.load(gate, 2);
      const rules = core.rules.create();
      if (length) {
        const text = Buffer.from(new Uint8Array(gate.buffer, headerBytes, length)).toString();
        for (const row of text.split('\n')) {
          const entry = parseRule(row);
          if (!entry || !core.rules.change(rules, true, ...entry))
            throw error('ERR_INVALID_STATE', 'Invalid shared BlockList rule');
        }
      }
      state.rules = rules;
      state.seen = version;
    }
    if (update) {
      // Invalidate the local copy on failure. A later read will reload the
      // previous committed version when e.g. an update exceeded capacity.
      state.seen = undefined;
      update(state);
      const bytes = ruleBytes(state);
      const required = headerBytes + bytes.length;
      if (required > gate.buffer.maxByteLength)
        throw error('ERR_OUT_OF_RANGE', 'Shared BlockList exceeded its reserved capacity', RangeError);
      if (required > gate.buffer.byteLength) gate.buffer.grow(required);
      new Uint8Array(gate.buffer, headerBytes, bytes.length).set(bytes);
      Atomics.store(gate, 2, bytes.length);
      state.seen = (Atomics.add(gate, 1, 1) + 1) | 0;
    }
    return state.rules;
  } finally {
    Atomics.store(gate, 0, 0);
    Atomics.notify(gate, 0, 1);
  }
}

class BlockList {
  constructor() { blockLists.set(this, { rules: core.rules.create() }); }
  static isBlockList(value) { return blockLists.has(value); }
  static PRIVATE_RANGES = Object.freeze([
    '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '::1/128',
    '169.254.0.0/16', 'fe80::/10', 'fc00::/7',
  ]);
  [Symbol.for('nodejs.util.inspect.custom')](depth, options, inspect) {
    if (depth < 0) return '[BlockList]';
    return 'BlockList ' + inspect({ rules: this.rules }, {
      ...options, depth: options.depth == null ? null : options.depth - 1,
    });
  }
  addAddress(value, family) { changeRules(this, true, [makeRule('Address', value, null, 0, family)]); }
  removeAddress(value, family) { changeRules(this, false, [makeRule('Address', value, null, 0, family)]); }
  addAddresses(values, family = 'ipv4') {
    validateArray('addresses', values);
    if (typeof family !== 'string') throw R.invalidArgType('family', 'string', family);
    changeRules(this, true, Array.from(values, value => makeRule('Address', value, null, 0, family)));
  }
  addRange(a, b, family) { changeRules(this, true, [makeRule('Range', a, b, 0, family)]); }
  removeRange(a, b, family) { changeRules(this, false, [makeRule('Range', a, b, 0, family)]); }
  addSubnet(value, prefix, family) { changeRules(this, true, [makeRule('Subnet', value, null, prefix, family)]); }
  removeSubnet(value, prefix, family) { changeRules(this, false, [makeRule('Subnet', value, null, prefix, family)]); }
  addCIDR(input) { changeRules(this, true, [cidrRule(input)]); }
  removeCIDR(input) { changeRules(this, false, [cidrRule(input)]); }
  addCIDRs(values) {
    validateArray('cidrs', values);
    changeRules(this, true, Array.from(values, cidrRule));
  }
  check(value, family) {
    let info;
    try { info = socketAddress(value, family); }
    catch (err) {
      if (err.code === 'ERR_INVALID_ADDRESS' || err.code === 'ERR_INVALID_ARG_VALUE') return false;
      throw err;
    }
    return core.rules.check(listState(this), addressBytes(info));
  }
  get size() { return core.rules.size(listState(this)); }
  get rules() { return ruleStrings(listState(this)); }
  clear() { listState(this, state => { state.rules = core.rules.create(); }); }
  toJSON() { return this.rules; }
  fromJSON(input) {
    if (typeof input === 'string') input = JSON.parse(input);
    if (!Array.isArray(input) || input.some(value => typeof value !== 'string')) invalid('input', 'Array or JSON string');
    changeRules(this, true, input.map(parseRule).filter(Boolean));
  }
}

// An unadopted bind owns one inactive libuv handle. The application can
// inspect the fd but only the loop-local id is used for adopting the socket.
const reservations = new WeakMap();
const releaseBind = new FinalizationRegistry(id => H.tcpClose(id));
function reservation(owner) {
  const state = reservations.get(owner);
  if (!state) throw error('ERR_INVALID_THIS', 'Value of "this" must be of type BoundSocket', TypeError);
  if (!state.id) throw error('ERR_SOCKET_HANDLE_ADOPTED', 'The bound socket has already been adopted by a server or socket');
  return state;
}
function takeReservation(owner) {
  const state = reservation(owner);
  releaseBind.unregister(owner);
  const id = state.id;
  state.id = 0;
  return id;
}
class BoundSocket {
  constructor(options = Object.create(null)) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw R.invalidArgType('options', 'object', options);
    }
    if (options.path !== undefined) {
      if (['host', 'port', 'ipv6Only', 'reusePort'].some(k => options[k] !== undefined)) {
        throw invalidValue('options', options, 'path is mutually exclusive with host, port, ipv6Only, and reusePort');
      }
      if (typeof options.path !== 'string') throw R.invalidArgType('options.path', 'string', options.path);
      R.unsupported('net.BoundSocket(path) (only TCP loopback is supported)');
    }
    const port = validatePort(options.port ?? 0, 'options.port');
    const ipv6Only = options.ipv6Only ?? false, reusePort = options.reusePort ?? false;
    if (typeof ipv6Only !== 'boolean') throw R.invalidArgType('options.ipv6Only', 'boolean', ipv6Only);
    if (typeof reusePort !== 'boolean') throw R.invalidArgType('options.reusePort', 'boolean', reusePort);
    const host = options.host ?? (ipv6Only ? '::1' : '127.0.0.1');
    if (typeof host !== 'string') throw R.invalidArgType('options.host', 'string', host);
    if (!isIP(host)) throw invalidValue('options.host', host,
      'must be a numeric IP address; net.BoundSocket does not perform DNS resolution');
    if (!core.allowed(host, port)) R.unsupported('net.BoundSocket (requires loopback and port 0)');
    if (reusePort) R.unsupported('net.BoundSocket(reusePort)');
    let state;
    try { state = H.tcpReserve(host, port, ipv6Only); }
    catch (err) {
      throw Object.assign(err, { address: host, port, syscall: 'bind', message: 'bind ' + err.code + ' ' + host + ':' + port });
    }
    // address() returns a cached mutable object. Never trust its contents
    // when resolving the actual source address or starting the listener.
    state.host = host;
    state.local = { ...state.address };
    reservations.set(this, state);
    releaseBind.register(this, state.id, this);
  }
  address() { return reservation(this).address; }
  fd() { return reservation(this).fd; }
  close() { H.tcpClose(takeReservation(this)); }
  [Symbol.dispose]() { if (reservations.get(this)?.id) this.close(); }
}

R.cloneNetAddress = value => {
  if (reservations.has(value)) R.unsupported('net.BoundSocket transfer');
  if (SocketAddress.isSocketAddress(value)) return new SocketAddress(value);
  if (!blockLists.has(value)) return;
  const copy = new BlockList();
  blockLists.set(copy, blockLists.get(value));
  return copy;
};
R.packNetAddress = value => {
  if (reservations.has(value)) R.unsupported('net.BoundSocket transfer');
  if (SocketAddress.isSocketAddress(value)) return [0, value.address, value.port, value.family, value.flowlabel];
  if (blockLists.has(value)) return [1, shareList(blockLists.get(value))];
};
R.unpackNetAddress = ([kind, address, port, family, flowlabel]) => {
  if (kind === 0) return new SocketAddress({ address, port, family, flowlabel });
  const copy = new BlockList();
  blockLists.set(copy, { rules: core.rules.create(), gate: new Int32Array(address, 0, 3) });
  return copy;
};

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
  if (options.blockList) this.blockList = options.blockList;
  if (options.typeOfService !== undefined) checkTrafficClass(options.typeOfService, 'options.typeOfService');
  const { onread } = options;
  const directRead = typeof onread?.callback === 'function' &&
    (typeof onread.buffer === 'function' || onread.buffer instanceof Uint8Array);
  this[kSocket] = {
    onread: directRead ? onread : null, readPaused: false, readBuffer: null,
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
  if (reservations.has(options.handle) && !this.destroyed && !q.initialAbort) {
    const state = reservation(options.handle);
    const id = takeReservation(options.handle);
    try { q.id = openSocket(this, id); }
    catch (err) { H.tcpClose(id); throw err; }
    q.local = state.local;
    core.step(q.state, 'reserve');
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
  _handle: { get() { return this.destroyed ? null : this[kSocket]?.handle ?? null; } },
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
    q.handle.reading = true;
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
// The JS handle is the resource visible to async_hooks. Its identity exists
// before DNS lookup, while the native handle is allocated only on demand.
// Old handles can outlive a reconnect but never affect a newer socket.
class TCP extends AsyncWrap {
  #owner;
  #state;
  constructor(owner, q, type, inheritStores = true) {
    super();
    this.#owner = owner;
    this.#state = q;
    this.reading = false;
    this.onconnection = null;
    q.resource = createAsyncWrap(type, this, { inheritStores });
  }
  get owner() { return this.#owner; }
  #current() { return this.#state.handle === this && !this.#owner.destroyed; }
  #live() { return this.#current() && !!this.#state.id; }
  hasRef() { return this.#current() && this.#state.referenced; }
  hasPendingRead() {
    const q = this.#state;
    return this.#live() && !!this.#owner[kSocket] && core.step(q.state, 'open') && H.tcpPending(q.id);
  }
  ref() { if (this.#current()) this.#owner.ref(); }
  unref() { if (this.#current()) this.#owner.unref(); }
  setKeepAlive(enabled, delay, interval, count) {
    if (this.#live()) H.tcpConfigure(this.#state.id, 'keepAlive', enabled, delay, interval, count);
  }
  setTypeOfService(value) {
    if (this.#live()) H.tcpConfigure(this.#state.id, 'tos', true, value);
  }
  getTypeOfService() {
    return this.#live() ? H.tcpConfigure(this.#state.id, 'tos', false) : this.#state.tos ?? 0;
  }
  get writeQueueSize() {
    return this.#live() ? H.tcpConfigure(this.#state.id, 'writeQueueSize', false) : 0;
  }
  get bytesRead() { return this.#state.bytesRead; }
  get bytesWritten() { return this.#state.bytesWritten + (this.#state.pendingBytes ?? 0); }
}

class TCPConnectWrap extends AsyncWrap {
  constructor(socket, address, port) {
    super();
    const q = socket[kSocket];
    Object.assign(this, {socket, address, port});
    q.connectResource = createAsyncWrap('TCPCONNECTWRAP', this, {
      triggerAsyncId: q.resource.asyncId(),
    });
  }
}

function takeConnectResource(q) {
  const resource = q.connectResource;
  q.connectRequest?.();
  q.connectRequest = q.connectResource = null;
  return resource;
}

class WriteWrap extends AsyncWrap {}
class ShutdownWrap extends AsyncWrap {}

function transferCallback(type, request) {
  const resource = createAsyncWrap(type, request, { triggerAsyncId: request.handle.getAsyncId() });
  const release = R.trackRequest(request, request.constructor.name);
  return err => {
    try { resource.runInCallbackScope(request.oncomplete, request, err); }
    finally {
      resource.emitDestroy();
      R.afterCheckpoint(release);
    }
  };
}

function openSocket(socket, adoptedId, inheritStores = true) {
  const q = socket[kSocket];
  q.handle ??= new TCP(socket, q, 'TCPWRAP', inheritStores);
  const resource = q.resource;
  const dispatch = (name, a, b) => {
    const request = id === q.id && q.connectResource && ['connect', 'error', 'close'].includes(name)
      ? takeConnectResource(q) : null;
    if (name === 'close') {
      forget();
      if (q.resource === resource) q.handle = q.resource = null;
    }
    try {
      const context = name === 'close' ? resource : request || resource;
      context.runInCallbackScope(socketEvent, null, socket, id, name, a, b);
    } finally {
      request?.emitDestroy();
      if (name === 'close') resource.emitDestroy();
    }
  };
  const id = adoptedId || R.netDispatch.tcpOpen(dispatch);
  if (adoptedId) R.netDispatch.tcpAttach(id, dispatch);
  const forget = R.trackHandle(socket, 'TCPSocketWrap', () => q.referenced);
  return id;
}

function socketEvent(socket, id, name, a, b) {
  const q = socket[kSocket];
  if (q.id !== id) return;
  if (name === 'close') return disconnected(socket);
  if (socket.destroyed) return;
  if (name === 'data' || name === 'end') {
    q.handle.reading = false;
    H.tcpPending(id, true);
  }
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
    if (callback !== undefined && typeof callback !== 'function') invalid('callback', 'function');
    this.timeout = ms;
    if (callback) {
      if (ms) this.once('timeout', callback);
      else this.removeListener('timeout', callback);
    }
    refresh(this);
    return this;
  },
  _unrefTimer() {
    const visited = new Set();
    for (let owner = this; owner != null && !visited.has(owner); owner = owner._parent) {
      visited.add(owner);
      owner[kSocket]?.timeout?.refresh();
    }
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
    const handle = q.handle;
    refresh(this);
    function complete(err) {
      if (q.handle === handle) {
        q.pendingBytes = 0;
        if (!err) q.bytesWritten += size;
      }
      cb(err);
    }
    let synchronous, queued;
    try {
      synchronous = R.netDispatch.tcpWrite(q.id, chunk, err => queued(err));
    } catch (err) { return cb(err); }
    if (synchronous) return complete();
    // A libuv write request exists only when at least one byte is queued.
    // Writable retains the full chunk length until the suffix is flushed.
    q.pendingBytes = size;
    const request = Object.assign(new WriteWrap(), {
      handle, callback: cb, async: true, bytes: size, buffer: chunk,
      oncomplete: err => { if (q.handle === handle) refresh(this); complete(err); },
    });
    queued = transferCallback('WRITEWRAP', request);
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
    let queued;
    try { R.netDispatch.tcpShutdown(q.id, err => queued(err)); }
    catch (err) { return done(err); }
    const request = Object.assign(new ShutdownWrap(), { handle: q.handle, callback: cb, oncomplete: done });
    queued = transferCallback('SHUTDOWNWRAP', request);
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
    if (q.reset) this.resetAndClosing = false;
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
    const resource = q.resource;
    q.handle = q.resource = null;
    cb(err);
    if (resource) process.nextTick(() => {
      try { resource.runInCallbackScope(this.emit, this, 'close', !!err); }
      finally { resource.emitDestroy(); }
    });
    else if (connecting) process.nextTick(() => this.emit('close', !!err));
    else process.nextTick(() => this.emit('close'));
  },
  resetAndDestroy() {
    const q = this[kSocket];
    if (this.encrypted && !this.destroyed)
      throw error('ERR_INVALID_HANDLE_TYPE', 'This handle type cannot be sent', TypeError);
    if (this.connecting) {
      const generation = q.generation;
      const reset = () => { if (q.generation === generation) this.resetAndDestroy(); };
      this.once('connect', reset);
      this.once('close', () => this.removeListener('connect', reset));
      return this;
    }
    if (!q.id) return this.destroy(error('ERR_SOCKET_CLOSED', 'Socket is closed'));
    q.reset = true;
    this.resetAndClosing = true;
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
R.networkOption = (key, arg, parameter) => {
  const kind = core.options.kind(key);
  if (!kind) return false;
  if (kind === 'auto' || kind === 'fixed') autoSelect = kind === 'auto';
  else {
    const value = parameter(arg);
    if (!value) {
      process.stderr.write(process.execPath + ': ' + arg + ' requires an argument\n');
      process.exit(9);
    }
    if (kind === 'order') resultOrder = checkOrder(value, '--dns-result-order');
    else attemptTimeout = core.options.timeout(value);
  }
  return true;
};

function connectHost(socket, options, addresses, port) {
  const q = socket[kSocket];
  if (q.initialAbort) {
    q.initialAbort = false;
    const generation = q.generation;
    process.nextTick(() => { if (q.generation === generation && socket.connecting) socket.destroy(); });
    return;
  }
  const errors = [], multiple = addresses.length > 1, generation = q.generation;
  if (multiple) socket.autoSelectFamilyAttemptedAddresses = [];
  function failed() {
    const err = multiple ? Object.assign(new AggregateError(errors), { code: errors[0].code }) : errors[0];
    socket.destroy(err);
  }
  let next = 0;
  function attempt() {
    // In the single-address case Node announces an attempt before checking
    // the block list. Family auto-selection reports each blocked candidate
    // as a failed attempt without adding it to the list of opened sockets.
    let address, family;
    for (;;) {
      if (!socket.connecting || q.generation !== generation) return;
      ({ address, family } = addresses[next++]);
      if (!multiple) socket.emit('connectionAttempt', address, port, family);
      if (!socket.connecting || q.generation !== generation) return;
      if (!socket.blockList?.check(address, 'ipv' + family)) break;
      const err = error('ERR_IP_BLOCKED', 'IP(' + address + ') is blocked by net.BlockList');
      errors.push(err);
      if (multiple) socket.emit('connectionAttemptFailed', address, port, family, err);
      if (!socket.connecting || q.generation !== generation) return;
      if (next === addresses.length) return failed();
    }
    const more = next < addresses.length;
    const id = q.id || openSocket(socket);
    q.id = id;
    q.fail = err => {
      if (q.id !== id || !socket.connecting) return;
      q.stopConnect = null;
      takeConnectResource(q)?.emitDestroy();
      clearTimeout(q.attemptTimer);
      Object.assign(err, { address, port, message: 'connect ' + err.code + ' ' + address + ':' + port });
      errors.push(err);
      if (err.code !== 'ETIMEDOUT') socket.emit('connectionAttemptFailed', address, port, family, err);
      if (q.id !== id || !socket.connecting) return;
      if (more) {
        H.tcpClose(id);
        q.id = 0;
        q.handle = q.resource = null;
        attempt();
      } else failed();
    };
    if (!q.referenced) socket.unref();
    if (multiple) {
      socket.emit('connectionAttempt', address, port, family);
      if (!socket.connecting || q.id !== id) return;
      socket.autoSelectFamilyAttemptedAddresses.push(address + ':' + port);
    }
    const local = options.localAddress ?? (options.localPort ? (family === 4 ? '0.0.0.0' : '::') : undefined);
    const request = new TCPConnectWrap(socket, address, port);
    try {
      H.tcpConnect(id, address, port, local, options.localPort ?? 0);
      q.connectRequest = R.trackRequest(request, 'TCPConnectWrap');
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
  const q = this[kSocket];
  const reserved = core.step(q.state, 'reserved');
  if (reserved && (options.localAddress !== undefined || options.localPort !== undefined)) {
    throw invalidValue('options', options, 'localAddress and localPort cannot be used with an adopted bound socket');
  }
  if (options.localAddress != null && !isIP(options.localAddress)) {
    throw error('ERR_INVALID_IP_ADDRESS', 'Invalid IP address: ' + options.localAddress, TypeError);
  }
  if (options.localPort != null) validatePort(options.localPort);
  if (options.lookup != null && typeof options.lookup !== 'function') invalid('options.lookup', 'function');
  if (!core.step(q.state, 'start')) throw error('ERR_SOCKET_ALREADY_CONNECTED', 'Socket is already connected');
  if (this.destroyed) {
    this._undestroy();
    if (this.write === writeAfterPeerEnd) delete this.write;
    q.local = q.remote = null;
    q.bytesRead = q.bytesWritten = q.pendingBytes = 0;
    q.reset = q.hadError = false;
    delete this.autoSelectFamilyAttemptedAddresses;
  }
  // A lookup from a destroyed connection can finish after the same object
  // has been connected again. Never let it activate this new connection.
  const generation = q.generation = {};
  q.handle ??= new TCP(this, q, 'TCPWRAP');
  this._host = host;
  if (cb) this.once('connect', cb);
  refresh(this);
  const literal = isIP(host);
  if (literal) {
    const start = () => {
      if (generation === q.generation) connectHost(this, options, [{ address: host, family: literal }], port);
    };
    if (reserved) start();
    else R.withTriggerAsyncId(q.resource.asyncId(), process.nextTick, start);
    return this;
  }
  const all = !reserved && !family && !options.localAddress && (options.autoSelectFamily ?? autoSelect);
  const resolver = R.builtins.dns;
  const hints = options.hints || (family ? 0 : resolver.ADDRCONFIG);
  const dnsOptions = { family: options.family == null ? options.family : family, hints };
  if (all) dnsOptions.all = true;
  const resolve = options.lookup || resolver.lookup;
  R.withTriggerAsyncId(q.resource.asyncId(), resolve, host, dnsOptions, (err, value, version) => {
    if (q.generation !== generation || !this.connecting) return;
    if (err) {
      this.emit('lookup', err, undefined, undefined, host);
      process.nextTick(() => { if (generation === q.generation && this.connecting) this.destroy(err); });
      return;
    }
    const list = all && Array.isArray(value) ? value : [{ address: value, family: version }];
    const names = [], families = [];
    for (const entry of list) {
      const { address, family } = entry || {};
      this.emit('lookup', err, address, family, host);
      if (generation !== q.generation || !this.connecting) return;
      names.push(typeof address === 'string' ? address : '');
      families.push(family === 4 || family === 6 ? family : 0);
    }
    const addresses = Array.from(core.order(names, families), i => ({ address: names[i], family: families[i] }));
    if (!addresses.length) {
      const { address, family } = list[0] || {};
      const reason = typeof address === 'string' && isIP(address)
        ? Object.assign(error('ERR_INVALID_ADDRESS_FAMILY',
          'Invalid address family: ' + family + ' ' + options.host + ':' + options.port, RangeError),
          { host: options.host, port: options.port })
        : error('ERR_INVALID_IP_ADDRESS', R.builtins.util.format('Invalid IP address: %s', address), TypeError);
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
  _handle: { get() { return this[kServer]?.handle ?? null; } },
  listening: { get() { return core.listen(this[kServer].state, 'listening'); } },
  _connections: { get() { return core.count(this[kServer].state); } },
});

function drained(server) {
  const q = server[kServer];
  if (core.listen(q.state, 'drained')) {
    if (q.cancel) { q.cancel(); q.cancel = null; }
    R.withTriggerAsyncId(q.serverAsyncId, process.nextTick, () => server.emit('close'));
  }
}

function takeSocket({id, local, remote}, options, inheritStores = true) {
  const socket = new Socket(options);
  const client = socket[kSocket];
  openSocket(socket, id, inheritStores);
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
  // libuv creates the accepted TCP handle before invoking the listener.
  // Its trigger is the server, but its reads must not inherit stores that
  // belong to the code which called listen(). IPC is already a JS callback.
  const socket = takeSocket({id, local, remote}, {
    allowHalfOpen: server.allowHalfOpen, keepAlive: server.keepAlive,
    keepAliveInitialDelay: server.keepAliveInitialDelay, noDelay: server.noDelay,
    highWaterMark: server.highWaterMark,
  }, !q.id);
  core.listen(q.state, 'accept');
  socket[kSocket].server = server;
  socket.server = socket._server = server;
  if (server.pauseOnConnect) socket.pause();
  else startRead(socket);
  server.emit('connection', socket);
  if (serverChannel.hasSubscribers) serverChannel.publish({ socket });
}

function bind(server, host, port, backlog, ipv6Only, exclusive, bound) {
  const q = server[kServer];
  if (!core.listen(q.state, 'opening')) return;
  const attempt = core.listenerId(q.state);
  try {
    if (R.clusterListen && !exclusive && !bound) {
      q.release = R.clusterListen({address:host, port, backlog, ipv6Only:!!ipv6Only}, {
        ready(address) {
          if (attempt !== core.listenerId(q.state) || !core.listen(q.state, 'listen')) return;
          q.address = address;
          if (listenTrace.asyncEnd.hasSubscribers) listenTrace.asyncEnd.publish({ server });
          process.nextTick(() => { if (q.address === address) server.emit('listening'); });
        },
        fail(err) {
          if (attempt !== core.listenerId(q.state) || !core.listen(q.state, 'failed')) return;
          q.release = null;
          if (q.cancel) { q.cancel(); q.cancel = null; }
          if (listenTrace.error.hasSubscribers) listenTrace.error.publish({ server, error: err });
          server.emit('error', err);
        },
        deliver(token) {
          const info = received.get(token);
          if (attempt !== core.listenerId(q.state) || !info || !server.listening) return false;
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
    q.handle = new TCP(server, q, 'TCPSERVERWRAP');
    const resource = q.resource;
    q.serverAsyncId = resource.asyncId();
    const notify = (name, a, b, c) => {
      if (name === 'connection') {
        if (id !== q.id) H.tcpClose(a);
        else accepted(server, a, b, c);
      } else if (id === q.id && name === 'close') {
        q.id = 0;
        core.listen(q.state, 'unbind');
        drained(server);
      } else if (id === q.id && name === 'error') server.emit('error', a);
    };
    const dispatch = (name, a, b, c) => {
      if (name === 'close') {
        forget();
        if (q.resource === resource) q.handle = q.resource = null;
        try { notify(name, a, b, c); }
        finally { resource.emitDestroy(); }
      } else resource.runInCallbackScope(notify, server, name, a, b, c);
    };
    const id = bound ? takeReservation(bound) : R.netDispatch.tcpOpen(dispatch);
    q.id = id;
    if (bound) R.netDispatch.tcpAttach(id, dispatch);
    const forget = R.trackHandle(server, 'TCPServerWrap', () => q.referenced);
    q.address = H.tcpListen(id, host, port, backlog, !!ipv6Only);
    core.listen(q.state, 'listen');
    if (listenTrace.asyncEnd.hasSubscribers) listenTrace.asyncEnd.publish({ server });
    if (!q.referenced) server.unref();
    R.withTriggerAsyncId(q.serverAsyncId, process.nextTick, () => {
      if (q.id === id && server.listening) server.emit('listening');
    });
  } catch (err) {
    core.listen(q.state, 'failed');
    if (q.id) H.tcpClose(q.id);
    else q.resource?.emitDestroy();
    q.handle = q.resource = null;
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
    const bound = reservations.has(options) ? options : reservations.has(options.handle) ? options.handle : null;
    if (!bound && (options.path != null || options.fd != null || options.handle != null)) {
      R.unsupported('net.Server.listen(path/fd/handle) (only TCP loopback is supported)');
    }
    if (!bound && args[0] && typeof args[0] === 'object' && !('port' in options)) badValue('options');
    const host = bound ? reservation(bound).host : options.host || '127.0.0.1';
    const port = bound ? 0 : validatePort(typeof args[0] === 'function' ? 0 : options.port ?? 0);
    if (!core.allowed(host, port)) R.unsupported('net.Server.listen (requires loopback and port 0)');
    const backlog = options.backlog || (typeof args[1] === 'number' ? args[1] : args[2]) || 511;
    const signal = bound ? undefined : options.signal;
    if (signal !== undefined && (!signal || typeof signal !== 'object' || !('aborted' in signal))) {
      throw error('ERR_INVALID_ARG_TYPE', 'The "options.signal" property must be an instance of AbortSignal. Received ' +
        R.received(signal), TypeError);
    }
    const q = this[kServer];
    if (!core.listen(q.state, 'start')) throw error('ERR_SERVER_ALREADY_LISTEN', 'Listen method has been called more than once');
    const attempt = core.listenerId(q.state);
    if (q.release) { q.release(); q.release = null; }
    if (q.cancel) { q.cancel(); q.cancel = null; }
    if (listenTrace.asyncStart.hasSubscribers) listenTrace.asyncStart.publish({ server: this, options });
    if (callback) this.once('listening', callback);
    if (signal) {
      const abort = () => { if (core.listenerId(q.state) === attempt) this.close(); };
      if (signal.aborted) process.nextTick(abort);
      else {
        signal.addEventListener('abort', abort, { once: true });
        q.cancel = () => signal.removeEventListener('abort', abort);
      }
    }
    const start = () => {
      if (core.listenerId(q.state) !== attempt) return;
      bind(this, host === 'localhost' ? '127.0.0.1' : host, port,
        typeof backlog === 'number' ? backlog : 511, options.ipv6Only, options.exclusive, bound);
    };
    if (!bound && options.host) process.nextTick(start);
    else start();
    return this;
  },
  address() { return this[kServer].address ? { ...this[kServer].address } : null; },
  getConnections(cb) {
    checkCallback(cb);
    R.withTriggerAsyncId(this[kServer].serverAsyncId, process.nextTick, cb, null, core.count(this[kServer].state));
    return this;
  },
  close(cb) {
    const q = this[kServer];
    const listening = this.listening;
    const running = core.listen(q.state, 'close');
    if (typeof cb === 'function') {
      if (listening) this.once('close', cb);
      else this.once('close', () => cb(error('ERR_SERVER_NOT_RUNNING', 'Server is not running')));
    }
    if (running) {
      q.address = null;
      if (q.cancel) { q.cancel(); q.cancel = null; }
      if (q.release) { q.release(); q.release = null; }
      if (q.id) H.tcpClose(q.id);
      q.id = 0;
      q.handle = q.resource = null;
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
    if (!this.listening) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.close(err => err && err.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(err) : resolve());
    });
  };
}

function createServer(options, callback) { return new Server(options, callback); }
R.builtins.net = {
  isIP, isIPv4, isIPv6, SocketAddress, BlockList, BoundSocket, Socket, Stream: Socket, Server, createServer,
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
