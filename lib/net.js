// The stream object and listener closures stay in JS. MoonBit owns address
// validation, read credit and the socket/server lifecycle.
const core = R.net;
const { EventEmitter } = R.builtins.events;
const { Duplex } = R.builtins.stream;
const { promisify } = R.builtins.util;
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

function isPrimitive(value) {
  return value === null || (typeof value !== 'object' && typeof value !== 'function');
}
// The address checks take a string hint. Time conversions use a number hint.
// Preserve user conversion exceptions and only reject an actual object result.
function socketPrimitive(input, hint) {
  if (isPrimitive(input)) return input;
  const convert = input[Symbol.toPrimitive];
  if (convert != null) {
    const value = Reflect.apply(convert, input, [hint]);
    if (isPrimitive(value)) return value;
  } else {
    const order = hint === 'string' ? ['toString', 'valueOf'] : ['valueOf', 'toString'];
    for (const key of order) {
      const fn = input[key];
      if (typeof fn !== 'function') continue;
      const value = Reflect.apply(fn, input, []);
      if (isPrimitive(value)) return value;
    }
  }
  throw new TypeError('Cannot convert object to primitive value');
}
function addressFamily(input) {
  const value = socketPrimitive(input, 'string');
  if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
  return core.ip(String(value));
}
const isIPv4 = value => addressFamily(value) === 4;
const isIPv6 = value => addressFamily(value) === 6;
function isIP(value) {
  // Node independently coerces the input for each family it tests.
  if (typeof value === 'string') return core.ip(value);
  return isIPv4(value) ? 4 : isIPv6(value) ? 6 : 0;
}

// This is the internal hostname predicate, including Node's permissive
// 127. prefix. Actual listener admission always uses core.allowed.
function isLoopback(host) {
  const name = host.toLowerCase();
  if (name === 'localhost' || name.startsWith('127.')) return true;
  const ip = name.startsWith('[') && name.endsWith(']') ? name.slice(1, -1) : name;
  return ip === '::1' || ip === '0:0:0:0:0:0:0:1';
}

function error(code, message, Type = Error) {
  return R.codedError(new Type(message), code);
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
R.net.validatePort = validatePort;
function checkCallback(cb) {
  if (typeof cb !== 'function') throw R.invalidArgType('callback', 'function', cb);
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
class DNSException extends Error {
  constructor(status, syscall, hostname) {
    let code = status, errno;
    if (typeof status === 'number') {
      errno = status;
      code = R.builtins.util.getSystemErrorName(status);
      if (code === 'EAI_NODATA' || code === 'EAI_NONAME') code = 'ENOTFOUND';
    } else if (status?.code === 'ERR_ACCESS_DENIED') code = status.code;
    super(syscall + ' ' + code + (hostname ? ' ' + hostname : ''));
    Object.assign(this, { errno, code, syscall });
    if (hostname) this.hostname = hostname;
    Error.captureStackTrace(this, DNSException);
  }
  // Keep the public Error constructor while preserving instanceof for
  // code that explicitly requests the internal DNS exception type.
  get ['constructor']() { return Error; }
}
R.net.DNSException = DNSException;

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
function submitLookup(request, submit, addresses) {
  // The object returned by the callback API also identifies the pending
  // operation. Keep it visible through ticks and promise reactions started
  // by its completion, then remove it before dispatching the next request.
  function complete(err, value, service) {
    try {
      if (err) request.oncomplete(err.errno ?? err.code, null);
      else if (addresses) request.oncomplete(0, addresses(value));
      else request.oncomplete(0, value, service);
    }
    finally { R.afterCheckpoint(release); }
  }
  R.asyncOwners.set(complete, request);
  const type = request instanceof GetAddrInfoReqWrap ? 'GETADDRINFOREQWRAP' : 'GETNAMEINFOREQWRAP';
  R.asyncOwnerOptions.set(request, { onId: id => assignIdentity(request, type, id) });
  try { submit(complete); }
  catch (err) {
    if (err.errno < 0) return err.errno;
    throw err;
  }
  const release = R.trackRequest(request, request.constructor.name);
  return 0;
}

// Preserve the native request boundary. Only real submissions create an
// async resource. A replaced hook may complete the request synchronously.
const lookupOrders = ['verbatim', 'ipv4first', 'ipv6first'];
const cares = {
  GetAddrInfoReqWrap, GetNameInfoReqWrap,
  DNS_ORDER_VERBATIM: 0, DNS_ORDER_IPV4_FIRST: 1, DNS_ORDER_IPV6_FIRST: 2,
  AI_ADDRCONFIG: H.dnsFlags.ADDRCONFIG, AI_V4MAPPED: H.dnsFlags.V4MAPPED, AI_ALL: H.dnsFlags.ALL,
  getaddrinfo(...args) {
    const [req, host, family, hints, order] = args;
    if (!(req instanceof GetAddrInfoReqWrap)) throw R.invalidArgType('req', 'GetAddrInfoReqWrap', req);
    const name = /[^\x00-\x7f]/.test(host) ? H.dnsName(host) : host;
    const sort = lookupOrders[order] ?? 'verbatim';
    return submitLookup(req, done => H.lookup(name, family, hints, done), list => {
      list.sort((a, b) => core.rank(sort, a.family) - core.rank(sort, b.family));
      return list.map(item => item.address);
    });
  },
  getnameinfo(...args) {
    const [req, address, port] = args;
    if (!(req instanceof GetNameInfoReqWrap)) throw R.invalidArgType('req', 'GetNameInfoReqWrap', req);
    return submitLookup(req, done => H.lookupService(address, port, done));
  },
};
R.net.cares = cares;
let promiseLookups;
function promiseLookupMethods() {
  return promiseLookups ??= { getaddrinfo: cares.getaddrinfo, getnameinfo: cares.getnameinfo };
}
R.net.promiseLookupMethods = promiseLookupMethods;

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
function lookupName(host, { family, hints, all, order }, cb, handlers) {
  let stop;
  function failed(request, code) {
    const err = new DNSException(code, 'getaddrinfo', request.hostname);
    if (handlers) request.reject(err);
    else request.callback(err);
  }
  function onlookup(code, addresses) {
    if (code) return failed(this, code);
    const address = addresses[0];
    const family = this.family || isIP(address);
    if (handlers) this.resolve({ address, family });
    else this.callback(null, address, family);
    stop?.({ addresses });
  }
  function onlookupall(code, addresses) {
    if (code) return failed(this, code);
    for (const [i, address] of addresses.entries()) {
      addresses[i] = { address, family: this.family || isIP(address) };
    }
    if (handlers) this.resolve(addresses);
    else this.callback(null, addresses);
    stop?.({ addresses });
  }
  const request = new GetAddrInfoReqWrap();
  if (!handlers) request.callback = cb;
  Object.assign(request, { family, hostname: host, oncomplete: all ? onlookupall : onlookup }, handlers);
  const orderCode = lookupOrders.indexOf(order);
  const method = handlers ? promiseLookupMethods().getaddrinfo : cares.getaddrinfo;
  const code = method.call(handlers ? undefined : cares, request, host, family, hints, orderCode);
  if (code) {
    const err = new DNSException(code, 'getaddrinfo', host);
    if (handlers) handlers.reject(err);
    else process.nextTick(cb, err);
    return {};
  }
  stop = R.startPerformanceEntry?.('dns', 'lookup', {
    hostname: host, family, hints, verbatim: order === 'verbatim', order,
  });
  return request;
}
function servicePort(ip, port) {
  if (typeof ip !== 'string') throw R.invalidArgType('address', 'string', ip);
  if (!isIP(ip)) throw invalidValue('address', ip);
  return validatePort(port) + 0;
}
function lookupService(ip, port, cb) {
  if (arguments.length !== 3) throw error('ERR_MISSING_ARGS', 'The "address", "port", and "callback" arguments must be specified', TypeError);
  port = servicePort(ip, port);
  checkCallback(cb);
  return lookupServiceRequest(ip, port, cb);
}
function lookupServiceRequest(ip, port, cb, handlers) {
  let stop;
  function onlookupservice(code, hostname, service) {
    if (code) {
      const err = new DNSException(code, 'getnameinfo', handlers ? this.host : this.hostname);
      if (handlers) this.reject(err);
      else this.callback(err);
      return;
    }
    if (handlers) this.resolve({ hostname, service });
    else this.callback(null, hostname, service);
    stop?.({ hostname, service });
  }
  const request = new GetNameInfoReqWrap();
  if (!handlers) request.callback = cb;
  Object.assign(request, { hostname: ip, port, oncomplete: onlookupservice }, handlers);
  const method = handlers ? promiseLookupMethods().getnameinfo : cares.getnameinfo;
  const code = method.call(handlers ? undefined : cares, request, ip, port);
  if (code) throw new DNSException(code, 'getnameinfo', ip);
  stop = R.startPerformanceEntry?.('dns', 'lookupService', { host: ip, port });
  return request;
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
    return new Promise((resolve, reject) => lookupName(host, parsed, null, { resolve, reject }));
  },
  lookupService(ip, port) {
    if (arguments.length !== 2) throw error('ERR_MISSING_ARGS', 'The "address" and "port" arguments must be specified', TypeError);
    port = servicePort(ip, port);
    return new Promise((resolve, reject) => lookupServiceRequest(ip, port, null, { resolve, reject }));
  },
};
Object.defineProperty(lookup, R.internalUtil.customPromisifyArgs, { value: ['address', 'family'] });
Object.defineProperty(lookupService, R.internalUtil.customPromisifyArgs, { value: ['hostname', 'service'] });
const dns = R.builtins.dns = { ...resolver, ...H.dnsFlags, lookup, lookupService, promises };
R.builtins['dns/promises'] = promises;


function familyName(value = 'ipv4') {
  const family = typeof value?.toLowerCase === 'function' ? value.toLowerCase() : value;
  if (family !== 'ipv4' && family !== 'ipv6') throw invalidValue('options.family', value);
  return family;
}

const kAddressHandle = Symbol('kHandle');
const kAddressDetail = Symbol('kDetail');
const { AF_INET, AF_INET6 } = H;
const AddressHandle = class SocketAddress {
  #address;
  #port;
  #family;
  #flow;
  constructor(ip, port, family, flow) {
    if (family !== AF_INET && family !== AF_INET6) throw invalidValue('options.family', family);
    this.#family = family;
    const v4 = family === AF_INET;
    if (typeof ip !== 'string') throw R.invalidArgType('options.address', 'string', ip);
    this.#port = validatePort(port, 'options.port') >>> 0;
    if (typeof flow !== 'number') throw R.invalidArgType('options.flowlabel', 'number', flow);
    if (!Number.isInteger(flow) || flow < 0 || flow > 0xffffffff) {
      throw integerRangeError('options.flowlabel', flow, 0, 0xffffffff);
    }
    if (!v4 && flow > 0xfffff) throw integerRangeError('options.flowlabel', flow, 0, 0xfffff);
    if (isIP(ip) !== (v4 ? 4 : 6)) throw error('ERR_INVALID_ADDRESS', 'Invalid socket address');
    try { this.#address = H.ipInfo(ip).address; }
    catch (err) {
      // A syntactically correct scoped literal still has to be accepted by
      // the platform's numeric-address parser.
      if (err.code === 'EINVAL') throw error('ERR_INVALID_ADDRESS', 'Invalid socket address');
      throw err;
    }
    this.#flow = v4 ? 0 : flow >>> 0;
  }
  detail(target) {
    return Object.assign(target, {
      address: this.#address, port: this.#port, family: this.#family, flowlabel: this.#flow,
    });
  }
  legacyDetail() {
    return { address: this.#address, family: this.#family === AF_INET ? 'IPv4' : 'IPv6', port: this.#port };
  }
  flowlabel() { return this.#flow; }
};

function attachAddress(owner, handle) {
  owner[kAddressHandle] = handle;
  owner[kAddressDetail] = handle.detail({});
}

class SocketAddress {
  constructor(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw R.invalidArgType('options', 'object', options);
    }
    const { family = 'ipv4', address = family === 'ipv4' ? '127.0.0.1' : '::',
      port = 0, flowlabel = 0 } = options;
    const af = familyName(family) === 'ipv4' ? AF_INET : AF_INET6;
    attachAddress(this, new AddressHandle(address, port, af, flowlabel));
  }
  get address() { return this[kAddressDetail].address; }
  get port() { return this[kAddressDetail].port; }
  get family() { return this[kAddressDetail].family === AF_INET ? 'ipv4' : 'ipv6'; }
  get flowlabel() { return this[kAddressHandle].flowlabel(); }
  static isSocketAddress(value) { return value?.[kAddressHandle] instanceof AddressHandle; }
  static parse(input) {
    if (typeof input !== 'string') throw R.invalidArgType('input', 'string', input);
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

function socketAddress(value, family, name = 'address') {
  if (SocketAddress.isSocketAddress(value)) return value;
  if (typeof value !== 'string') throw R.invalidArgType(name, 'string', value);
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
function makeRule(kind, input, end, prefix, family, name) {
  const key = kind === 'Range' ? 'start' : kind === 'Subnet' ? 'network' : name;
  const start = socketAddress(input, family, key);
  const last = kind === 'Range' ? socketAddress(end, family, 'end') : start;
  const v4 = start.family === 'ipv4';
  let label = kind + ': ' + (v4 ? 'IPv4 ' : 'IPv6 ') + start.address;
  if (kind === 'Subnet') {
    if (typeof prefix !== 'number') throw R.invalidArgType('prefix', 'number', prefix);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > (v4 ? 32 : 128)) {
      throw integerRangeError('prefix', prefix, 0, v4 ? 32 : 128);
    }
    label += '/' + prefix;
  }
  if (kind === 'Range') label += '-' + last.address;
  const firstBytes = addressBytes(start);
  const entry = [kind, label, firstBytes, last === start ? firstBytes : addressBytes(last), prefix];
  if (kind === 'Range') entry.start = start;
  return entry;
}
function parseCIDR(input, name = 'cidr') {
  if (typeof input !== 'string') throw R.invalidArgType(name, 'string', input);
  const split = input.lastIndexOf('/');
  if (split < 0) throw invalidValue('cidr', input, 'must contain a prefix length (e.g. "10.0.0.0/8")');
  const address = input.slice(0, split);
  const suffix = input.slice(split + 1);
  const prefix = Number.parseInt(suffix, 10);
  if (Number.isNaN(prefix) || String(prefix) !== suffix) {
    throw invalidValue('cidr', input, 'prefix length must be a valid integer');
  }
  return [address, prefix, address.includes(':') ? 'ipv6' : 'ipv4'];
}
function cidrRule(input) {
  const [address, prefix, family] = parseCIDR(input);
  return makeRule('Subnet', address, null, prefix, family);
}
const ruleLabel = /^(Address|Range|Subnet): (IPv[46]) (\S+)$/;
function parseRule(rule) {
  const parts = ruleLabel.exec(rule);
  if (!parts) return;
  const [, kind, family, body] = parts;
  if (kind === 'Subnet') return cidrRule(body);
  const [first, last] = body.split('-');
  return makeRule(kind, first, last, 0, family);
}
// Public imports go through the instance's methods, one entry at a time.
// The shared-memory decoder above must never dispatch to user code.
function importRule(list, rule) {
  // IPv6 accepts case-insensitive rule names but still requires "IPv6".
  const normalized = rule.replace(/^(address|subnet|range)(?=: IPv6 )/i,
    label => label[0].toUpperCase() + label.slice(1).toLowerCase());
  const parts = ruleLabel.exec(normalized);
  if (!parts) return;
  const [, kind, family, body] = parts;
  const args = [];
  if (kind === 'Subnet') {
    // Numeric JSON prefixes allow leading zeroes, unlike addCIDR().
    const digits = family === 'IPv4' ? /\/(\d{1,2})$/ : /\/(\d{1,3})$/;
    const canonical = body.replace(digits, (_, text) => '/' + Number(text));
    const [address, prefix, version] = parseCIDR(canonical);
    args.push(address, prefix);
    if (version === 'ipv6') args.push(version);
  } else {
    const [first, last] = body.split('-');
    args.push(first);
    if (kind === 'Range') args.push(last);
    if (family === 'IPv6') args.push('ipv6');
  }
  list['add' + kind](...args);
}
function validateArray(name, values) {
  if (!Array.isArray(values)) throw error('ERR_INVALID_ARG_TYPE',
    'The "' + name + '" argument must be an instance of Array. Received ' + R.received(values), TypeError);
}
function changeRules(owner, add, entries) {
  let invalidRange;
  listState(owner, state => {
    for (const entry of entries) {
      if (!core.rules.change(state.rules, add, ...entry) && add) {
        invalidRange = entry.start;
        break;
      }
    }
  });
  // Formatting an argument can call a user-defined inspect method. Never
  // do that while another worker is waiting for this list's write lock.
  if (invalidRange) throw invalidValue('start', invalidRange, 'must come before end');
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

let attachListHandle;
function initializeList(owner, state) {
  blockLists.set(owner, state);
  attachListHandle?.(owner, state);
  return owner;
}
class BlockList {
  constructor() { initializeList(this, { rules: core.rules.create() }); }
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
  addAddress(value, family = 'ipv4') { changeRules(this, true, [makeRule('Address', value, null, 0, family)]); }
  removeAddress(value, family = 'ipv4') { changeRules(this, false, [makeRule('Address', value, null, 0, family)]); }
  addAddresses(values, family = 'ipv4') {
    validateArray('addresses', values);
    if (typeof family !== 'string') throw R.invalidArgType('family', 'string', family);
    changeRules(this, true, Array.from(values, (value, i) =>
      makeRule('Address', value, null, 0, family, 'addresses[' + i + ']')));
  }
  addRange(a, b, family = 'ipv4') { changeRules(this, true, [makeRule('Range', a, b, 0, family)]); }
  removeRange(a, b, family = 'ipv4') { changeRules(this, false, [makeRule('Range', a, b, 0, family)]); }
  addSubnet(value, prefix, family = 'ipv4') { changeRules(this, true, [makeRule('Subnet', value, null, prefix, family)]); }
  removeSubnet(value, prefix, family = 'ipv4') { changeRules(this, false, [makeRule('Subnet', value, null, prefix, family)]); }
  addCIDR(input) { this.addSubnet(...parseCIDR(input)); }
  removeCIDR(input) { this.removeSubnet(...parseCIDR(input)); }
  addCIDRs(values) {
    validateArray('cidrs', values);
    // Syntax errors reject the entire batch. Once parsing succeeds, each
    // subnet is validated and added in order, just like addSubnet().
    const entries = Array.from(values, (value, i) => parseCIDR(value, 'cidrs[' + i + ']'));
    for (const entry of entries) this.addSubnet(...entry);
  }
  check(value, family = 'ipv4') {
    if (SocketAddress.isSocketAddress(value)) return core.rules.check(listState(this), addressBytes(value));
    if (typeof value !== 'string') throw R.invalidArgType('address', 'string', value);
    if (typeof family !== 'string') throw R.invalidArgType('family', 'string', family);
    // The string overload selects the IPv4 parser only for IPv4 aliases.
    // Invalid literals are misses and do not need a SocketAddress wrapper.
    if (isIP(value) !== (family.toLowerCase() === 'ipv4' ? 4 : 6)) return false;
    let info;
    try { info = H.ipInfo(value); }
    catch (err) {
      if (err.code === 'EINVAL') return false;
      throw err;
    }
    return core.rules.check(listState(this), new Uint8Array(info.bytes));
  }
  get size() { return core.rules.size(listState(this)); }
  get rules() { return ruleStrings(listState(this)); }
  clear() { listState(this, state => { state.rules = core.rules.create(); }); }
  toJSON() { return this.rules; }
  fromJSON(input) {
    if (typeof input === 'string') input = JSON.parse(input);
    if (!Array.isArray(input)) throw R.invalidArgType('data', 'string or string[]', input);
    for (const value of input) {
      if (typeof value !== 'string') throw R.invalidArgType('data', 'string or string[]', input);
    }
    for (const rule of input) importRule(this, rule);
  }
}

// Only --expose-internals publishes these constructors. Both internal and
// public wrappers operate on the same MoonBit filters, including after a
// shared BlockList has been updated by another worker.
R.net.exposeInternals = bindings => {
  if (bindings.has('block_list')) return;
  class InternalSocketAddress {
    constructor(handle) { attachAddress(this, handle); }
  }
  Object.setPrototypeOf(InternalSocketAddress.prototype, SocketAddress.prototype);
  InternalSocketAddress.prototype.constructor = SocketAddress;

  const kListHandle = Symbol('kHandle'), kOwner = Symbol('owner_symbol');
  const owners = new WeakMap();
  function initializeHandle(handle, state) {
    // Keep the backing view independent of the current public owner.
    // Cloning and rewrapping a handle must preserve the shared rule set.
    const view = Object.create(BlockList.prototype);
    blockLists.set(view, state);
    owners.set(handle, view);
  }
  const wrap = raw => new InternalSocketAddress(raw);
  const ListHandle = class BlockList {
    constructor() { initializeHandle(this, { rules: core.rules.create() }); }
    addAddress(raw) { owners.get(this).addAddress(wrap(raw)); return true; }
    addAddresses(items) { owners.get(this).addAddresses(items.map(wrap)); return true; }
    addRange(first, last) {
      try { owners.get(this).addRange(wrap(first), wrap(last)); }
      catch (err) {
        if (err.code === 'ERR_INVALID_ARG_VALUE') return false;
        throw err;
      }
      return true;
    }
    addSubnet(raw, prefix) { owners.get(this).addSubnet(wrap(raw), prefix); return true; }
    removeAddress(raw) { owners.get(this).removeAddress(wrap(raw)); }
    removeRange(first, last) { owners.get(this).removeRange(wrap(first), wrap(last)); }
    removeSubnet(raw, prefix) { owners.get(this).removeSubnet(wrap(raw), prefix); }
    check(raw) { return owners.get(this).check(wrap(raw)); }
    checkString(address, family) { return owners.get(this).check(address, family === AF_INET ? 'ipv4' : 'ipv6'); }
    getRules() { return owners.get(this).rules; }
    getSize() { return owners.get(this).size; }
    clear() { owners.get(this).clear(); }
  };
  attachListHandle = (owner, state) => {
    const handle = Object.create(ListHandle.prototype);
    initializeHandle(handle, state);
    owner[kListHandle] = handle;
    handle[kOwner] = owner;
  };
  class InternalBlockList {
    constructor(handle) {
      this[kListHandle] = handle;
      const view = owners.get(handle);
      if (view) {
        blockLists.set(this, blockLists.get(view));
        handle[kOwner] = this;
      }
    }
  }
  Object.setPrototypeOf(InternalBlockList.prototype, BlockList.prototype);
  InternalBlockList.prototype.constructor = BlockList;

  bindings.set('cares_wrap', cares);
  R.net.exposeDatagram?.(bindings);
  R.exposeSocketLists?.();
  R.builtins['internal/net'] = { isIP, isIPv4, isIPv6, isLoopback, normalizedArgsSymbol: kNormalized };
  (R.builtins['internal/errors'] ??= {}).DNSException = DNSException;
  bindings.set('block_list', { BlockList: ListHandle, SocketAddress: AddressHandle, AF_INET, AF_INET6 });
  R.builtins['internal/socketaddress'] = { SocketAddress, InternalSocketAddress, kHandle: kAddressHandle };
  R.builtins['internal/blocklist'] = { BlockList, InternalBlockList, kHandle: kListHandle };
};

// An unadopted bind owns one inactive libuv handle. The application can
// inspect the fd but only the loop-local id is used for adopting the socket.
const reservations = new WeakMap();
const releaseBind = new FinalizationRegistry(id => H.tcpClose(id));
function boundState(owner) {
  const state = reservations.get(owner);
  if (!state) throw new TypeError(owner == null ?
    "Cannot read properties of " + owner + " (reading '#handle')" :
    'Cannot read private member #handle from an object whose class did not declare it');
  return state;
}
function reservation(owner) {
  const state = boundState(owner);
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
function ownReservation(owner, state) {
  // address() exposes a mutable view. Always derive the private endpoint
  // from the kernel result, including after a move to another thread.
  state.host = state.address.address;
  state.local = { ...state.address };
  reservations.set(owner, state);
  releaseBind.register(owner, state.id, owner);
  return owner;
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
    ownReservation(this, state);
  }
  address() { return reservation(this).address; }
  fd() { return reservation(this).fd; }
  close() { H.tcpClose(takeReservation(this)); }
  [Symbol.dispose]() {
    // A shadowed close() must not retain an unclaimed descriptor. Once
    // adopted, the reservation no longer owns anything to dispose.
    if (boundState(this).id) H.tcpClose(takeReservation(this));
  }
}

R.isBoundSocket = value => reservations.has(value);
R.boundSocketPrepare = owner => {
  const state = boundState(owner);
  if (!state.id) {
    throw error('ERR_WORKER_HANDLE_NOT_TRANSFERABLE', 'net.BoundSocket cannot be transferred in its current state; ' +
      'it must be a freshly created or accepted handle that has not started reading and has no pending writes');
  }
  // A zero file lease indicates a socket ticket. Native code checks both
  // fields against the unclaimed reservation on this sender's own loop.
  return [state.fd, 0, state.id];
};
R.boundSocketDetach = owner => H.tcpClose(takeReservation(owner));
R.boundSocketAdopt = state => ownReservation(Object.create(BoundSocket.prototype), state);

R.cloneNetAddress = value => {
  if (SocketAddress.isSocketAddress(value)) return new SocketAddress(value);
  if (!blockLists.has(value)) return;
  return initializeList(Object.create(BlockList.prototype), blockLists.get(value));
};
R.packNetAddress = value => {
  if (SocketAddress.isSocketAddress(value)) return [0, value.address, value.port, value.family, value.flowlabel];
  if (blockLists.has(value)) return [1, shareList(blockLists.get(value))];
};
R.unpackNetAddress = ([kind, address, port, family, flowlabel]) => {
  if (kind === 0) return new SocketAddress({ address, port, family, flowlabel });
  return initializeList(Object.create(BlockList.prototype), {
    rules: core.rules.create(), gate: new Int32Array(address, 0, 3),
  });
};

const kNormalized = Symbol('normalizedArgs');
function pipeName(value) {
  return typeof value === 'string' && !(Number(value) >= 0);
}
function normalizeArgs(args) {
  const first = args[0], last = args[args.length - 1];
  let options = {};
  if (first !== null && typeof first === 'object') options = first;
  else if (pipeName(first)) options.path = first;
  else if (args.length) {
    options.port = first;
    if (typeof args[1] === 'string') options.host = args[1];
  }
  const pair = [options, typeof last === 'function' ? last : null];
  pair[kNormalized] = true;
  return pair;
}

function inherit(ctor, parent) {
  Object.setPrototypeOf(ctor.prototype, parent.prototype);
  Object.setPrototypeOf(ctor, parent);
}

function integerRangeError(name, value, min, max) {
  const range = Number.isInteger(value) ? '>= ' + min + ' && <= ' + max : 'an integer';
  const given = R.builtins.util.inspect(value, { numericSeparator: Math.abs(value) > 0x100000000 });
  return error('ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. It must be ' +
    range + '. Received ' + given, RangeError);
}
function checkAttemptTimeout(value, name) {
  if (typeof value !== 'number') throw R.invalidArgType(name, 'number', value);
  if (!Number.isInteger(value) || value < 1 || value > 2147483647) {
    throw integerRangeError(name, value, 1, 2147483647);
  }
  return Math.max(10, value);
}
function checkTrafficClass(value, name) {
  if (typeof value !== 'number' || (name === 'tos' && Number.isNaN(value))) {
    throw R.invalidArgType(name, 'number', value);
  }
  if (!core.trafficClass(value)) {
    throw integerRangeError(name, value, 0, 255);
  }
  return value;
}

function validateKeepAliveDelay(options) {
  if (options.keepAliveInitialDelay === undefined) return;
  const delay = options.keepAliveInitialDelay;
  if (typeof delay !== 'number') throw R.invalidArgType('options.keepAliveInitialDelay', 'number', delay);
  if (options.keepAliveInitialDelay < 0) options.keepAliveInitialDelay = 0;
}
function optionSeconds(input) {
  const value = socketPrimitive(input, 'number');
  if (typeof value === 'bigint') throw new TypeError('Cannot mix BigInt and other types, use explicit conversions');
  if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a number');
  return core.seconds(+value);
}
function setBlockList(owner, list) {
  if (!list) return;
  if (!BlockList.isBlockList(list)) {
    throw error('ERR_INVALID_ARG_TYPE', 'The "options.blockList" property must be an net.BlockList. Received ' +
      R.received(list), TypeError);
  }
  owner.blockList = list;
}

function Socket(options) {
  if (!(this instanceof Socket)) return new Socket(options);
  if (typeof options === 'number') options = { fd: options };
  if (options == null || typeof options !== 'object') options = { ...options };
  for (const name of ['objectMode', 'readableObjectMode', 'writableObjectMode']) {
    if (options[name]) {
      throw invalidValue('options.' + name, options[name], 'is not supported');
    }
  }
  // Validate and clamp the caller's delay before taking the options snapshot
  // shared by the socket and Duplex. Accessors may mutate other fields.
  validateKeepAliveDelay(options);
  options = { ...options };
  const delay = optionSeconds(options.keepAliveInitialDelay);
  if (options.fd !== undefined) {
    const fd = options.fd;
    if (typeof fd !== 'number') throw R.invalidArgType('fd', 'number', fd);
    if (!Number.isInteger(fd) || fd < 0 || fd > 2147483647) throw integerRangeError('fd', fd, 0, 2147483647);
    // Only a child process can inherit an unnamed socketpair endpoint.
    // The host verifies the type, names, ownership and descriptor flags.
    const handle = fd >= 3 && !options.handle && R.inheritedPipe?.(fd);
    if (!handle) R.unsupported('net.Socket({fd}) (adopting existing descriptors)');
    options = { ...options, handle };
  }
  setBlockList(this, options.blockList);
  if (options.typeOfService !== undefined) checkTrafficClass(options.typeOfService, 'options.typeOfService');
  const { onread } = options;
  const directRead = typeof onread === 'object' && typeof onread?.callback === 'function' &&
    (typeof onread.buffer === 'function' || onread.buffer instanceof Uint8Array);
  this[kSocket] = {
    onread: directRead ? { callback: onread.callback, buffer: onread.buffer } : null,
    readPaused: false, userPaused: false, readBuffer: null,
    state: core.socket(), id: 0, bytesRead: 0, bytesWritten: 0, connectBytes: 0, pendingBytes: 0,
    keepAlive: !!options.keepAlive, delay, tos: options.typeOfService,
    noDelay: !!options.noDelay, referenced: true, timeout: null,
    local: null, remote: null, hadError: false, reset: false, server: null,
  };
  Duplex.call(this, {
    ...options, allowHalfOpen: !!options.allowHalfOpen, emitClose: false, autoDestroy: true, decodeStrings: false,
    read: undefined, write: undefined, writev: undefined, final: undefined, destroy: undefined,
  });
  this.on('end', markPeerEnd);
  this._sockname = null;
  this.server = this._server = null;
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
  } else if (options.handle && typeof options.handle === 'object' && !this.destroyed && !q.initialAbort) {
    attachStreamHandle(this, options);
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
  _connecting: { get() { return this.connecting; } },
  pending: { get() { return core.step(this[kSocket].state, 'pending'); } },
  readyState: { get() { return core.ready(this[kSocket].state, !!this.readable, !!this.writable); } },
  bytesRead: { get() { return this[kSocket]?.optionHandle?.bytesRead ?? this[kSocket]?.bytesRead; } },
  _bytesDispatched: { get() {
    const q = this[kSocket];
    return q && (q.optionHandle?.bytesWritten ?? q.bytesWritten + q.pendingBytes);
  } },
  bytesWritten: { get() {
    const q = this[kSocket];
    if (!q) return undefined;
    // Writable counts UTF-16 code units for undecoded strings. The socket
    // counts encoded bytes, including a pending write and the entire queue.
    let bytes = (q.optionHandle?.bytesWritten ?? q.bytesWritten + q.pendingBytes) + q.connectBytes;
    if (this._writableState?.bufferedRequestCount) {
      for (const { chunk, encoding } of this.writableBuffer) bytes += Buffer.byteLength(chunk, encoding);
    }
    return bytes;
  } },
  _handle: { get() { return this.destroyed ? null : this[kSocket]?.handle ?? this[kSocket]?.optionHandle ?? null; } },
  bufferSize: { get() { return this._handle ? this.writableLength : undefined; } },
  localAddress: { get() { return this._getsockname().address; } },
  localFamily: { get() { return this._getsockname().family; } },
  localPort: { get() { return this._getsockname().port; } },
  remoteAddress: { get() { return this._getpeername().address; } },
  remoteFamily: { get() { return this._getpeername().family; } },
  remotePort: { get() { return this._getpeername().port; } },
});

function socketDuration(ms) {
  if (typeof ms !== 'number') throw R.invalidArgType('msecs', 'number', ms);
  if (!Number.isFinite(ms) || ms < 0) {
    const given = R.builtins.util.inspect(ms, { numericSeparator: Math.abs(ms) > 0x100000000 });
    throw error('ERR_OUT_OF_RANGE', 'The value of "msecs" is out of range. ' +
      'It must be a non-negative finite number. Received ' + given, RangeError);
  }
  // Socket deadlines saturate at the signed timer limit. Passing a larger
  // value to setTimeout() directly would instead schedule an immediate expiry.
  if (ms <= R.timeoutMax) return ms;
  process.emitWarning(ms + ' does not fit into a 32-bit signed integer.\n' +
    'Timer duration was truncated to ' + R.timeoutMax + '.', 'TimeoutOverflowWarning');
  return R.timeoutMax;
}
function visitTimers(socket, action) {
  if (socket._parent == null) return action(socket[kSocket]);
  const visited = new Set();
  for (let owner = socket; owner != null && !visited.has(owner); owner = owner._parent) {
    visited.add(owner);
    action(owner[kSocket]);
  }
}
function refreshTimer(q) { q?.timeout?.refresh(); }
function cancelTimer(q) {
  if (q?.timeout) {
    clearTimeout(q.timeout);
    q.timeout = null;
  }
}
function setReference(owner, key, value) {
  const q = owner[key];
  q.referenced = value;
  if (q.id) H.tcpConfigure(q.id, 'ref', value);
  else if (key === kServer && q.address) q.cluster?.reference(value);
  else q.optionHandle?.[value ? 'ref' : 'unref']?.();
  return owner;
}
function socketReferenced(socket) { return socket[kSocket].referenced; }
function socketOptions(socket) {
  const q = socket[kSocket];
  // Each new handle needs the current settings even when they haven't
  // changed since the previous connect().
  if (q.noDelay) q.handle.setNoDelay(true);
  if (q.keepAlive) q.handle.setKeepAlive(true, q.delay, q.interval, q.count);
  if (q.tos !== undefined) {
    const code = q.handle.setTypeOfService(q.tos);
    if (code && code !== -R.builtins.os.constants.errno.EBADF) {
      socket.emit('error', R.builtins.util._errnoException(code, 'setTypeOfService'));
    }
  }
  if (!q.referenced) socket.unref();
}
function nextReadBuffer(q) {
  const { buffer } = q.onread;
  const target = typeof buffer === 'function' ? buffer() : buffer;
  if (target instanceof Uint8Array) {
    q.readBuffer = target;
    return target;
  }
}
function stopStreamHandle(socket, handle) {
  handle.reading = false;
  if (socket.destroyed) return;
  const code = handle.readStop?.();
  if (code) socket.destroy(R.builtins.util._errnoException(code, 'read'));
}

// A JS stream implements StreamBase methods directly. Its object and
// callbacks never become native socket ids, even if it also exposes an fd.
function attachStreamHandle(socket, options) {
  const q = socket[kSocket];
  q.streamHandle = true;
  const handle = q.optionHandle = options.handle;
  core.step(q.state, 'connected');
  handle.onread = buffer => {
    if (q.optionHandle !== handle || socket.destroyed) return;
    const { streamBaseState, kReadBytesOrError, kArrayBufferOffset } = core.streamWrap;
    const n = streamBaseState[kReadBytesOrError];
    socket._unrefTimer();
    if (n < 0) {
      if (R.builtins.util.getSystemErrorName(n) !== 'EOF') {
        socket.destroy(R.builtins.util._errnoException(n, 'read'));
      } else if (core.step(q.state, 'eof')) {
        socket.push(null);
        socket.read(0);
      }
      return;
    }
    if (!n) return;
    q.bytesRead += n;
    if (q.readBuffer) {
      // The producer has already filled the user buffer. StreamBase uses
      // this return value for its next allocation, even across a pause.
      const more = q.onread.callback.call(socket, n, q.readBuffer);
      const next = typeof q.onread.buffer === 'function' ? nextReadBuffer(q) : undefined;
      if (more === false) stopStreamHandle(socket, handle);
      return next;
    }
    const chunk = Buffer.from(buffer, streamBaseState[kArrayBufferOffset], n);
    if (!socket.push(chunk)) stopStreamHandle(socket, handle);
  };
  if (q.onread && nextReadBuffer(q)) handle.useUserBuffer(q.readBuffer);
  if (options.readable === false) return;
  if (options.pauseOnCreate) {
    handle.reading = false;
    handle.readStop?.();
    socket.readableFlowing = false;
  } else if (!options.manualStart) socket.read(0);
}

const writeMethods = {
  utf8: 'writeUtf8String', 'utf-8': 'writeUtf8String', ascii: 'writeAsciiString',
  latin1: 'writeLatin1String', binary: 'writeLatin1String', ucs2: 'writeUcs2String',
  'ucs-2': 'writeUcs2String', 'utf-16le': 'writeUcs2String', utf16le: 'writeUcs2String',
};
function writeStreamHandle(socket, chunk, encoding, cb) {
  const handle = socket[kSocket].optionHandle;
  const { streamBaseState, kLastWriteErr, kBytesWritten } = core.streamWrap;
  socket._unrefTimer();
  let request, buffer = null;
  if (Array.isArray(chunk)) {
    const allBuffers = chunk.every(item => typeof item.chunk !== 'string');
    buffer = allBuffers ? chunk.map(item => item.chunk) : chunk.flatMap(item => [item.chunk, item.encoding]);
    request = handle.writev(null, buffer, allBuffers);
  } else {
    const method = typeof chunk === 'string' && writeMethods[encoding];
    if (method && typeof handle[method] === 'function') request = handle[method](null, chunk);
    else {
      if (typeof handle.writeBuffer !== 'function') return cb(error('ERR_SOCKET_CLOSED', 'Socket is closed'));
      buffer = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk;
      request = handle.writeBuffer(null, buffer);
    }
  }
  const complete = code => {
    if (!code && !socket.destroyed) {
      socket[kSocket].lastWriteQueueSize = 0;
      socket._unrefTimer();
    }
    cb(code ? R.builtins.util._errnoException(code, 'write', request?.error) : null);
  };
  if (typeof request === 'number') return complete(request);
  if (streamBaseState[kLastWriteErr]) return complete(streamBaseState[kLastWriteErr]);
  Object.assign(request, {
    handle, callback: cb, buffer, bytes: streamBaseState[kBytesWritten], async: true, oncomplete: complete,
  });
  // A JS stream can finish the operation inside writeBuffer(), before the
  // caller has installed the completion callback.
  if (request.writeStatus != null) {
    const code = request.writeStatus;
    request.writeStatus = null;
    complete(code);
  } else socket[kSocket].lastWriteQueueSize = request.bytes;
}

function startRead(socket) {
  const q = socket[kSocket];
  if (q.optionHandle) {
    const handle = q.optionHandle;
    if (q.readPaused || handle.reading || !handle.readStart || socket.destroyed) return;
    handle.reading = true;
    const code = handle.readStart();
    if (code) socket.destroy(R.builtins.util._errnoException(code, 'read'));
    return;
  }
  if (q.readPaused || q.userPaused || q.inDirectRead || !core.step(q.state, 'read')) return;
  try {
    if (q.onread && !q.readBuffer?.byteLength) badValue('onread.buffer');
    const size = q.onread ? Math.min(65536, q.readBuffer.byteLength) : 0;
    H.tcpRead(q.id, size);
    q.handle.reading = true;
  }
  catch (err) { socket.destroy(err); }
}
function resumeDirectRead(socket) {
  const q = socket[kSocket];
  if (!q?.onread || socket.connecting || socket.destroyed) return;
  // A concurrent descriptor transfer owns readPaused independently. It
  // cannot be cancelled by an application calling resume() or read(0).
  q.userPaused = false;
  startRead(socket);
}
function disconnected(socket) {
  const q = socket[kSocket];
  if (!core.step(q.state, 'close')) return;
  q.id = 0;
  q.local = null;
  socket.emit('close', q.hadError);
}

// DNS and literal-address setup create a JS TCP handle before the first
// native connect. If closed in that window, deliver its close notification
// after the check phase, with a checkpoint per callback, as for libuv.
let pendingCloses = [], closingBatch = [];
let completedChecks = 0, nativeCloses = [];
// The host drains native notifications before the JS check phase. If no
// check has run since close(), place the notification after that phase.
// Otherwise the previous turn has already run the relevant immediates.
R.net.closeAfterCheck = callback => {
  const requested = completedChecks;
  return () => {
    if (requested !== completedChecks) return callback();
    nativeCloses.push(callback);
  };
};
let shutdownClosing = false, deferredEnds = null, readyEnds = null;
const hasRefs = R.hasRefs, delay = R.delay, beginTimers = R.beginTimers, runTimer = R.timer;
const beginCheck = R.beginCheck, runImmediate = R.immediate;
R.hasRefs = () => readyEnds !== null || pendingCloses.length !== 0 || hasRefs();
R.delay = () => readyEnds || pendingCloses.length ? 0 : delay();
R.beginCheck = () => {
  shutdownClosing = false;
  return beginCheck() + (readyEnds?.length || 0);
};
R.immediate = () => {
  if (!readyEnds) return runImmediate();
  const resume = readyEnds.pop();
  if (!readyEnds.length) readyEnds = null;
  resume();
};
R.beginTimers = () => {
  completedChecks++;
  // A pending read runs after the next poll delivers native closes and
  // before the next immediate batch, with a checkpoint between callbacks.
  if (deferredEnds) {
    readyEnds = deferredEnds.reverse();
    deferredEnds = null;
  }
  if (!pendingCloses.length && !nativeCloses.length) return beginTimers();
  // libuv already delivered the native callbacks in reverse close order.
  closingBatch = nativeCloses.length ? nativeCloses.reverse().concat(pendingCloses) : pendingCloses;
  nativeCloses = [];
  pendingCloses = [];
  return closingBatch.length + beginTimers();
};
R.timer = () => closingBatch.length ? closingBatch.pop()() : runTimer();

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
    q.resource = createAsyncWrap(type, this, { inheritStores, autoDestroy: true });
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
  getsockname(out) {
    const local = this.#state.local || this.#state.address;
    if (!this.#live() || !local) return -R.builtins.os.constants.errno.EBADF;
    Object.assign(out, local);
    return 0;
  }
  getpeername(out) {
    if (!this.#live()) return -R.builtins.os.constants.errno.EBADF;
    if (!this.#state.remote) return -R.builtins.os.constants.errno.ENOTCONN;
    Object.assign(out, this.#state.remote);
    return 0;
  }
  setNoDelay(enabled) {
    return this.#live() ? H.tcpConfigure(this.#state.id, 'noDelay', enabled === true) : 0;
  }
  setKeepAlive(enabled, delay, interval, count) {
    if (!this.#live()) return 0;
    // Only uint32 options override the native defaults. Zero is explicit.
    if (!Number.isInteger(interval) || interval < 0 || interval > 0xffffffff) interval = 1;
    if (!Number.isInteger(count) || count < 0 || count > 0xffffffff) count = 10;
    return H.tcpConfigure(this.#state.id, 'keepAlive', enabled, delay, interval, count);
  }
  setTypeOfService(value) {
    return this.#live() ? H.tcpConfigure(this.#state.id, 'tos', true, value) : -R.builtins.os.constants.errno.EBADF;
  }
  getTypeOfService() {
    return this.#live() ? H.tcpConfigure(this.#state.id, 'tos', false) : -R.builtins.os.constants.errno.EBADF;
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
  if (!q.handle) {
    q.handle = new TCP(socket, q, 'TCPWRAP', inheritStores);
    if (q.onread) nextReadBuffer(q);
  }
  const resource = q.resource;
  const dispatch = (name, a, b) => {
    // libuv can complete a shutdown and read a final EOF in one uv_run.
    // Host callbacks run outside uv_run, so a close triggered by the
    // shutdown cannot complete until the next poll. Keep the read queued
    // across that boundary, including the pending-read guard used by IPC.
    if (name === 'end' && shutdownClosing && socket.writableFinished && id === q.id) {
      (deferredEnds ??= []).push(() => {
        if (id === q.id && !socket.destroyed) {
          resource.runInCallbackScope(socketEvent, null, socket, id, name);
        }
      });
      return;
    }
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
  const forget = q.forgetPending || R.trackHandle(socket, 'TCPSocketWrap', () => q.referenced);
  q.forgetPending = null;
  return id;
}

function socketEvent(socket, id, name, a, b) {
  const q = socket[kSocket];
  if (q.id !== id) return;
  if (name === 'close') return disconnected(socket);
  if (socket.destroyed) return;
  if (name === 'data' || name === 'end') {
    if (name === 'end' || !q.onread) q.handle.reading = false;
    H.tcpPending(id, true);
  }
  if (name === 'error') {
    if (socket.connecting && q.fail) q.fail(a, b);
    else socket.destroy(a);
    return;
  }
  socket._unrefTimer();
  if (name === 'connect' && core.step(q.state, 'connected')) {
    const stop = q.stopConnect;
    q.stopConnect = null;
    q.fail = null;
    clearTimeout(q.attemptTimer);
    q.local = a;
    q.remote = b;
    socket._sockname = null;
    socketOptions(socket);
    socket.emit('connect');
    socket.emit('ready');
    if (!socket.destroyed && !socket.isPaused()) socket.read(0);
    stop?.();
  } else if (name === 'data' && core.step(q.state, 'data')) {
    const chunk = Buffer.from(a);
    q.bytesRead += chunk.length;
    if (q.onread) {
      const buffer = q.readBuffer;
      if (buffer.byteLength < chunk.length) {
        socket.destroy(error('ERR_BUFFER_OUT_OF_BOUNDS', 'onread buffer was detached'));
        return;
      }
      buffer.set(chunk);
      // The next user buffer is selected immediately, even if the callback
      // pauses reads. Do not arm the next native read until its size is known.
      q.inDirectRead = true;
      try {
        const more = q.onread.callback.call(socket, chunk.length, buffer);
        if (socket.destroyed) return;
        // A transfer in onread can detach (and even reconnect) the source.
        // Advance this read's buffer without pausing a different descriptor.
        if ((q.id === id || q.detached) && typeof q.onread.buffer === 'function') nextReadBuffer(q);
        if (q.id !== id) return;
        if (more === false) {
          q.userPaused = true;
          q.handle.reading = false;
        }
      } finally { q.inDirectRead = false; }
      startRead(socket);
    } else if (socket.push(chunk)) startRead(socket);
  } else if (name === 'end' && core.step(q.state, 'eof')) {
    socket.push(null);
    // A peer can half-close without sending a byte. Poll EOF even on a
    // socket without a data listener, leaving any unread payload buffered.
    socket.read(0);
  }
}

function waitForConnect(socket, resume, cancel) {
  function connected() {
    socket.removeListener('close', closed);
    resume();
  }
  function closed() {
    socket.removeListener('connect', connected);
    cancel?.(error('ERR_SOCKET_CLOSED_BEFORE_CONNECTION', 'Socket closed before the connection was established'));
  }
  socket.once('connect', connected);
  socket.once('close', closed);
}

Object.assign(Socket.prototype, {
  address() { return this._getsockname(); },
  // Public name objects are mutable caches. They must never replace the
  // actual endpoints used by connect(), IPC, or the listener.
  _getsockname() {
    const handle = this._handle;
    if (!handle?.getsockname) return {};
    if (!this._sockname) {
      this._sockname = {};
      handle.getsockname(this._sockname);
    }
    return this._sockname;
  },
  _getpeername() {
    const handle = this._handle;
    if (!handle?.getpeername || this.connecting) return this._peername || {};
    if (!this._peername) {
      const out = {};
      if (handle.getpeername(out)) return out;
      this._peername = out;
    }
    return this._peername;
  },
  pause() {
    const q = this[kSocket];
    if (q.onread && q.optionHandle) {
      if (q.optionHandle.reading) stopStreamHandle(this, q.optionHandle);
    } else if (q.onread && q.handle?.reading && !this.destroyed) {
      q.userPaused = true;
      q.handle.reading = false;
      // A read already queued for JS owns its bytes until socketEvent()
      // acknowledges it. Only cancel an outstanding libuv read here.
      if (!q.inDirectRead && !H.tcpPending(q.id, false)) {
        try {
          H.tcpRead(q.id, null);
          core.step(q.state, 'data');
        } catch (err) { this.destroy(err); }
      }
    }
    return Duplex.prototype.pause.call(this);
  },
  resume() {
    resumeDirectRead(this);
    return Duplex.prototype.resume.call(this);
  },
  read(n) {
    resumeDirectRead(this);
    return Duplex.prototype.read.call(this, n);
  },
  setNoDelay(value = true) {
    const q = this[kSocket];
    const enabled = !!value;
    const handle = this._handle;
    if (!handle) q.noDelay = enabled;
    else if (handle.setNoDelay && q.noDelay !== enabled) {
      q.noDelay = enabled;
      handle.setNoDelay(enabled);
    }
    return this;
  },
  setKeepAlive(value = false, initialDelay = 0, interval, count) {
    if (value !== null && typeof value === 'object') {
      ({ enable: value, initialDelay, interval, count } = value);
    }
    const q = this[kSocket];
    const enabled = !!value;
    const delay = optionSeconds(initialDelay);
    const seconds = interval === undefined ? undefined : optionSeconds(interval);
    const handle = this._handle;
    if (handle && !handle.setKeepAlive) return this;
    if (!handle || q.keepAlive !== enabled || (enabled &&
        (q.delay !== delay || q.interval !== seconds || q.count !== count))) {
      Object.assign(q, { keepAlive: enabled, delay, interval: seconds, count });
      handle?.setKeepAlive(enabled, delay, seconds, count);
    }
    return this;
  },
  setTypeOfService(value) {
    const q = this[kSocket];
    checkTrafficClass(value, 'tos');
    if (q.tos !== value) {
      q.tos = value;
      const code = this._handle?.setTypeOfService?.(value);
      if (code) throw R.builtins.util._errnoException(code, 'setTypeOfService');
    }
    return this;
  },
  getTypeOfService() {
    const q = this[kSocket];
    const handle = this._handle;
    if (handle?.getTypeOfService) {
      const result = handle.getTypeOfService();
      if (typeof result === 'number' && result < 0) throw R.builtins.util._errnoException(result, 'getTypeOfService');
      return result;
    }
    return q.tos ?? 0;
  },
  setTimeout(ms, callback) {
    if (this.destroyed) return this;
    this.timeout = ms;
    const duration = socketDuration(ms);
    const q = this[kSocket];
    cancelTimer(q);
    if (duration) q.timeout = setTimeout(() => this._onTimeout(), duration).unref();
    if (callback !== undefined) {
      checkCallback(callback);
      if (duration) this.once('timeout', callback);
      else this.removeListener('timeout', callback);
    }
    return this;
  },
  _unrefTimer() { visitTimers(this, refreshTimer); },
  _onTimeout() {
    const q = this[kSocket];
    // A single asynchronous write can span several idle intervals. Give
    // the peer more time only while the native queue is actually draining.
    if (q.lastWriteQueueSize > 0 && this._handle) {
      const remaining = this._handle.writeQueueSize;
      if (remaining !== q.lastWriteQueueSize) {
        q.lastWriteQueueSize = remaining;
        this._unrefTimer();
        return;
      }
    }
    this.emit('timeout');
  },
  ref() { return setReference(this, kSocket, true); },
  unref() { return setReference(this, kSocket, false); },
  _read() {
    const q = this[kSocket];
    if (!this.connecting && this._handle) return startRead(this);
    // A request made before connect still starts the handle, even if the
    // socket is paused. Keep its position among the user's connect handlers.
    if (!this.destroyed && !q.readOnConnect) {
      q.readOnConnect = () => {
        q.readOnConnect = null;
        startRead(this);
      };
      this.once('connect', q.readOnConnect);
    }
  },
  _write(chunk, encoding, cb) {
    const q = this[kSocket];
    if (this.connecting) {
      q.connectBytes = Buffer.byteLength(chunk, encoding);
      waitForConnect(this, () => this._write(chunk, encoding, cb), cb);
      return;
    }
    q.connectBytes = 0;
    if (!core.step(q.state, 'open')) return cb(error('ERR_SOCKET_CLOSED', 'Socket is closed'));
    if (q.optionHandle) return writeStreamHandle(this, chunk, encoding, cb);
    if (typeof chunk === 'string') chunk = Buffer.from(chunk, encoding);
    const size = chunk.byteLength;
    const handle = q.handle;
    this._unrefTimer();
    function complete(err) {
      if (q.handle === handle) {
        q.pendingBytes = q.lastWriteQueueSize = 0;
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
    q.pendingBytes = q.lastWriteQueueSize = size;
    const request = Object.assign(new WriteWrap(), {
      handle, callback: cb, async: true, bytes: size, buffer: chunk,
      oncomplete: err => { if (q.handle === handle) this._unrefTimer(); complete(err); },
    });
    queued = transferCallback('WRITEWRAP', request);
  },
  _writev(chunks, cb) {
    if (this[kSocket].optionHandle?.writev) return writeStreamHandle(this, chunks, null, cb);
    this._write(Buffer.concat(chunks.map(({ chunk, encoding }) =>
      typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk)), 'buffer', cb);
  },
  _final(cb) {
    const q = this[kSocket];
    if (this.connecting) {
      waitForConnect(this, () => this._final(cb));
      return;
    }
    if (!core.step(q.state, 'open')) return cb();
    const done = err => cb(err?.code === 'ENOTCONN' ? null : err);
    if (q.optionHandle) {
      const handle = q.optionHandle;
      if (!handle.shutdown) return cb();
      const req = new core.streamWrap.ShutdownWrap();
      req.handle = handle;
      req.callback = cb;
      // Only submission errors reject end(). A completed shutdown calls
      // back without an error, including when the peer is already gone.
      req.oncomplete = () => req.callback();
      const code = handle.shutdown(req);
      if (code === 1) cb();
      else if (code) done(R.builtins.util._errnoException(code, 'shutdown'));
      return;
    }
    let queued;
    try { R.netDispatch.tcpShutdown(q.id, err => queued(err)); }
    catch (err) { return done(err); }
    const handle = q.handle;
    const request = Object.assign(new ShutdownWrap(), {
      handle, callback: cb, oncomplete: err => {
        if (!err && q.handle === handle && this.readableEnded) q.shutdownComplete = true;
        done(err);
      },
    });
    queued = transferCallback('SHUTDOWNWRAP', request);
  },
  _destroy(err, cb) {
    const q = this[kSocket];
    const connecting = this.connecting;
    if (!core.step(q.state, 'destroy')) return cb(err);
    q.detached = false;
    q.hadError = !!err;
    q.local = null;
    this._sockname = null;
    q.readBuffer = null;
    q.readPaused = false;
    q.userPaused = false;
    if (q.readOnConnect) {
      this.removeListener('connect', q.readOnConnect);
      q.readOnConnect = null;
    }
    q.initialAbort = false;
    const handle = q.optionHandle;
    if (handle) {
      q.bytesRead = handle.bytesRead ?? q.bytesRead;
      q.bytesWritten = handle.bytesWritten ?? q.bytesWritten;
    }
    q.optionHandle = null;
    visitTimers(this, cancelTimer);
    clearTimeout(q.attemptTimer);
    q.stopConnect = null;
    q.fail = null;
    if (q.reset) this.resetAndClosing = false;
    if (q.id) {
      H.tcpClose(q.id, q.reset);
      if (q.shutdownComplete && !err && !q.reset && this.writableFinished) shutdownClosing = true;
    }
    q.shutdownComplete = false;
    // The server owns only live clients. Release that reference at destroy,
    // before libuv completes the independent close callback for the socket.
    if (q.server) {
      const server = q.server;
      q.server = null;
      releaseClient(server, this);
    }
    if (q.id) return cb(err);
    // No libuv close callback can arrive. Finalize this generation before
    // user code may re-open the object and leave just its event queued.
    core.step(q.state, 'close');
    if (handle && typeof handle.close === 'function') {
      handle.close(() => this.emit('close', !!err));
      handle.onread = () => {};
      return cb(err);
    }
    const resource = q.resource;
    const forget = q.forgetPending;
    q.forgetPending = null;
    q.handle = q.resource = null;
    cb(err);
    if (resource) pendingCloses.push(() => {
      forget?.();
      try { resource.runInCallbackScope(this.emit, this, 'close', !!err); }
      finally { resource.emitDestroy(); }
    });
    else if (connecting) process.nextTick(() => this.emit('close', !!err));
    else process.nextTick(() => this.emit('close'));
  },
  resetAndDestroy() {
    const q = this[kSocket];
    if ((this.encrypted || q.optionHandle) && !this.destroyed)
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

function endpointError(err, syscall, address, port, localAddress, localPort) {
  err.syscall = syscall;
  err.address = address;
  err.message = syscall + ' ' + err.code + ' ' + address;
  if (port) {
    err.port = port;
    err.message += ':' + port;
  }
  if (localAddress && localPort) {
    err.localAddress = localAddress;
    err.localPort = localPort;
    err.message += ' - Local (' + localAddress + ':' + localPort + ')';
  }
  return err;
}

function connectHost(socket, settings, addresses, port) {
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
  function discardAttempt() {
    if (!q.id) return;
    H.tcpClose(q.id);
    q.id = 0;
    q.handle = q.resource = q.local = null;
    socket._sockname = null;
  }
  const { localAddress, localPort, timeout } = settings;
  let next = 0;
  function attempt() {
    // In the single-address case Node announces an attempt before checking
    // the block list. Family auto-selection reports each blocked candidate
    // as a failed attempt without adding it to the list of opened sockets.
    let address, family, local;
    for (;;) {
      if (!socket.connecting || q.generation !== generation) return;
      ({ address, family } = addresses[next++]);
      local = localAddress || (localPort ? (family === 4 ? '0.0.0.0' : '::') : undefined);
      if (local) {
        q.id ||= openSocket(socket);
        try {
          q.local = H.tcpBindLocal(q.id, local, localPort, family);
          socket._sockname = null;
        }
        catch (err) {
          errors.push(endpointError(err, 'bind', local, localPort));
          if (next === addresses.length) return failed();
          discardAttempt();
          continue;
        }
      }
      if (!multiple) socket.emit('connectionAttempt', address, port, family);
      if (!socket.connecting || q.generation !== generation) return;
      if (!socket.blockList?.check(address, 'ipv' + family)) break;
      const err = error('ERR_IP_BLOCKED', 'IP(' + address + ') is blocked by net.BlockList');
      errors.push(err);
      if (multiple) socket.emit('connectionAttemptFailed', address, port, family, err);
      if (!socket.connecting || q.generation !== generation) return;
      if (next === addresses.length) return failed();
      discardAttempt();
    }
    const more = next < addresses.length;
    const id = q.id || openSocket(socket);
    q.id = id;
    q.fail = (err, sockname, immediate = false) => {
      if (q.id !== id || !socket.connecting) return;
      q.stopConnect = null;
      takeConnectResource(q)?.emitDestroy();
      clearTimeout(q.attemptTimer);
      errors.push(endpointError(err, 'connect', address, port, local, localPort));
      if (!multiple) {
        if (immediate) return failed();
        core.step(q.state, 'failed');
        q.local = sockname || q.local;
        socket._sockname = null;
      }
      if (err.code !== 'ETIMEDOUT') socket.emit('connectionAttemptFailed', address, port, family, err);
      if (q.id !== id || socket.destroyed) return;
      if (more) {
        discardAttempt();
        attempt();
      } else failed();
    };
    if (!q.referenced) socket.unref();
    if (multiple) {
      socket.emit('connectionAttempt', address, port, family);
      if (!socket.connecting || q.id !== id) return;
      socket.autoSelectFamilyAttemptedAddresses.push(address + ':' + port);
    }
    const request = new TCPConnectWrap(socket, address, port);
    try {
      H.tcpConnect(id, address, port);
      q.connectRequest = R.trackRequest(request, 'TCPConnectWrap');
      q.stopConnect = R.startPerformanceEntry?.('net', 'connect', { host: address, port });
    }
    catch (err) { q.fail(err, undefined, true); return; }
    if (more) {
      q.attemptTimer = setTimeout(() => {
        if (socket.connecting && q.id === id) {
          socket.emit('connectionAttemptTimeout', address, port, family);
          if (q.fail) q.fail(error('ETIMEDOUT', 'Connection attempt timed out'));
        }
      }, timeout);
      q.attemptTimer.unref();
    }
  }
  attempt();
}

Socket.prototype.connect = function(...args) {
  const [options, cb] = Array.isArray(args[0]) && args[0][kNormalized] ? args[0] : normalizeArgs(args);
  if (clientChannel.hasSubscribers) clientChannel.publish({ socket: transportOwners.get(this) || this });
  if (cb !== null) this.once('connect', cb);
  if (options.port === undefined && options.path == null) {
    throw error('ERR_MISSING_ARGS', 'The "options" or "port" or "path" argument must be specified', TypeError);
  }
  const q = this[kSocket];
  if (!core.step(q.state, 'prepare')) throw error('ERR_SOCKET_ALREADY_CONNECTED', 'Socket is already connected');
  if (this.destroyed || q.detached) {
    if (this.destroyed) this._undestroy();
    q.detached = false;
    if (this.write === writeAfterPeerEnd) delete this.write;
    q.local = q.remote = null;
    this._sockname = this._peername = null;
    q.bytesRead = q.bytesWritten = q.pendingBytes = q.connectBytes = q.lastWriteQueueSize = 0;
    q.reset = q.hadError = false;
    delete this.autoSelectFamilyAttemptedAddresses;
  }
  const reserved = core.step(q.state, 'reserved');
  const path = options.path;
  if (!reserved && path) {
    if (typeof path !== 'string') throw R.invalidArgType('options.path', 'string', path);
    R.unsupported('net.connect(path) (Unix sockets)');
  }
  // The TCP wrapper is already observable during validation. Keep it on
  // the socket for retries, even if no native request is ever submitted.
  if (!q.handle) {
    q.handle = new TCP(this, q, 'TCPWRAP');
    this._readableState.reading = false;
    q.forgetPending = R.trackHandle(this, 'TCPSocketWrap', socketReferenced, { weak: true });
    if (q.onread) nextReadBuffer(q);
  }
  this._unrefTimer();
  const { localAddress, localPort, host: rawHost, port: rawPort,
    autoSelectFamilyAttemptTimeout, autoSelectFamily } = options;
  const host = rawHost || 'localhost';
  if (typeof host !== 'string') throw R.invalidArgType('options.host', 'string', host);
  if (host.includes('\0')) throw invalidValue('options.host', host, 'must be a string without null bytes');
  if (reserved && (localAddress !== undefined || localPort !== undefined)) {
    throw invalidValue('options', options, 'localAddress and localPort cannot be used with an adopted bound socket');
  }
  if (localAddress && !isIP(localAddress)) {
    throw error('ERR_INVALID_IP_ADDRESS', 'Invalid IP address: ' + localAddress, TypeError);
  }
  if (localPort) {
    if (typeof localPort !== 'number') throw R.invalidArgType('options.localPort', 'number', localPort);
    validatePort(localPort);
  }
  if (rawPort !== undefined && typeof rawPort !== 'string' && typeof rawPort !== 'number') {
    throw error('ERR_INVALID_ARG_TYPE', 'The "options.port" property must be one of type number or string. Received ' +
      R.received(rawPort), TypeError);
  }
  const port = rawPort === undefined ? 0 : validatePort(rawPort);
  if (autoSelectFamily != null && typeof autoSelectFamily !== 'boolean') {
    throw R.invalidArgType('options.autoSelectFamily', 'boolean', autoSelectFamily);
  }
  // Neither a later DNS callback nor a deferred literal-IP connect should
  // re-read the caller's mutable options after endpoint validation.
  const timeout = autoSelectFamilyAttemptTimeout == null ? attemptTimeout :
    checkAttemptTimeout(autoSelectFamilyAttemptTimeout, 'options.autoSelectFamilyAttemptTimeout');
  const settings = { localAddress, localPort: localPort || 0, timeout };
  const literal = isIP(host);
  this._host = host;
  let resolve, dnsOptions, all;
  if (!literal) {
    const resolver = R.builtins.dns;
    if (options.lookup != null) {
      const lookup = options.lookup;
      if (typeof lookup !== 'function') throw R.invalidArgType('options.lookup', 'function', lookup);
    }
    const given = options.family;
    const family = given === 'IPv4' ? 4 : given === 'IPv6' ? 6 : given;
    const fixedFamily = family === 4 || family === 6;
    all = !reserved && !fixedFamily && !localAddress && (autoSelectFamily ?? autoSelect);
    const hints = options.hints || (fixedFamily ? 0 : resolver.ADDRCONFIG);
    dnsOptions = { family, hints };
    resolve = options.lookup || resolver.lookup;
    if (all) dnsOptions.all = true;
  }
  if (!core.step(q.state, 'start')) return this;
  // A lookup from a destroyed connection can finish after the same object
  // has been connected again. Never let it activate this new connection.
  const generation = q.generation = {};
  if (literal) {
    const start = () => {
      if (generation === q.generation) connectHost(this, settings, [{ address: host, family: literal }], port);
    };
    if (reserved) start();
    else R.withTriggerAsyncId(q.resource.asyncId(), process.nextTick, start);
    return this;
  }
  let answered = false;
  const lookedUp = (err, value, version) => {
    if (q.generation !== generation || answered) return;
    answered = true;
    // The single-address lookup reports the resolver's original callback
    // arguments, even if destroy() raced the result. Multi-address lookups
    // only emit events for a still-active connection.
    if (!all) this.emit('lookup', err, value, version, host);
    if (q.generation !== generation || !this.connecting) return;
    if (err) {
      if (all) this.emit('lookup', err, undefined, undefined, host);
      process.nextTick(() => { if (generation === q.generation && this.connecting) this.destroy(err); });
      return;
    }
    const list = all && Array.isArray(value) ? value : [{ address: value, family: version }];
    const names = [], families = [];
    for (const entry of list) {
      const { address, family } = entry || {};
      if (all) this.emit('lookup', err, address, family, host);
      if (generation !== q.generation || !this.connecting) return;
      names.push(typeof address === 'string' ? address : '');
      families.push(family === 4 || family === 6 ? family : 0);
    }
    const addresses = Array.from(core.order(names, families), i => ({ address: names[i], family: families[i] }));
    if (!addresses.length) {
      const { address, family } = list[0] || {};
      const reason = typeof address === 'string' && isIP(address)
        ? Object.assign(error('ERR_INVALID_ADDRESS_FAMILY',
          'Invalid address family: ' + family + ' ' + rawHost + ':' + rawPort, RangeError),
          { host: rawHost, port: rawPort })
        : error('ERR_INVALID_IP_ADDRESS', R.builtins.util.format('Invalid IP address: %s', address), TypeError);
      process.nextTick(() => { if (generation === q.generation && this.connecting) this.destroy(reason); });
    } else {
      this._unrefTimer();
      connectHost(this, settings, addresses, port);
    }
  };
  try { R.withTriggerAsyncId(q.resource.asyncId(), resolve, host, dnsOptions, lookedUp); }
  catch (err) {
    // A resolver (including argument validation in dns.lookup) can throw
    // synchronously before taking ownership of the request.
    if (!answered && generation === q.generation && core.step(q.state, 'retry')) {
      q.generation = null;
    }
    throw err;
  }
  return this;
};

function createConnection(...args) {
  const normalized = normalizeArgs(args);
  const options = normalized[0];
  const socket = new Socket(options);
  if (options.timeout) socket.setTimeout(options.timeout);
  return socket.connect(normalized);
}

function Server(options, listener) {
  if (!(this instanceof Server)) return new Server(options, listener);
  if (typeof options === 'function') { listener = options; options = undefined; }
  if (options == null) options = {};
  if (typeof options !== 'object') throw R.invalidArgType('options', 'object', options);
  options = { ...options };
  EventEmitter.call(this);
  this.allowHalfOpen = options.allowHalfOpen || false;
  this.pauseOnConnect = !!options.pauseOnConnect;
  this.noDelay = !!options.noDelay;
  this.keepAlive = !!options.keepAlive;
  validateKeepAliveDelay(options);
  this.keepAliveInitialDelay = optionSeconds(options.keepAliveInitialDelay);
  const mark = options.highWaterMark;
  if (mark !== undefined && typeof mark !== 'number') throw R.invalidArgType('options.highWaterMark', 'number', mark);
  this.highWaterMark = mark === undefined || mark < 0 ? R.builtins.stream.getDefaultHighWaterMark(false) : mark;
  setBlockList(this, options.blockList);
  this[kServer] = { state: core.server(), id: 0, referenced: true, address: null, cancel: null };
  if (typeof listener === 'function') this.on('connection', listener);
}
inherit(Server, EventEmitter);
Object.defineProperties(Server.prototype, {
  _handle: { get() { return this[kServer]?.handle ?? null; } },
  listening: { get() { return core.listen(this[kServer].state, 'listening'); } },
  _connections: { get() { return localConnections(this[kServer]); } },
  _workers: { get() { return Array.from(this[kServer].workers ?? []); } },
  _usingWorkers: { get() { return !!this[kServer].workers; } },
});

function localConnections(q) {
  // A pending handle still owns the descriptor until the peer replies,
  // but no longer contributes to the sending server's public count.
  return core.count(q.state) - (q.outgoing?.size ?? 0) + (q.waiting?.size ? 1 : 0);
}

function releaseClient(server, socket) {
  const q = server[kServer];
  q.outgoing?.delete(socket);
  core.listen(q.state, 'disconnect');
  drained(server);
}

function waitForReceiver(server, worker, pending) {
  const q = server[kServer];
  worker.close(() => {
    if (q.waiting !== pending) return;
    pending.delete(worker);
    drained(server);
  });
}

function drained(server) {
  const q = server[kServer];
  if (q.waiting?.size) return;
  if (core.listen(q.state, 'drained')) {
    q.waiting = null;
    const cancel = q.cancel;
    R.withTriggerAsyncId(q.serverAsyncId, process.nextTick, () => {
      try { server.emit('close'); }
      finally {
        // Also release the registration if user code removed the close listeners.
        if (cancel && q.cancel === cancel) cancel();
      }
    });
  }
}

function watchServerSignal(server, signal, attempt) {
  const q = server[kServer];
  const abort = () => { if (core.listenerId(q.state) === attempt) server.close(); };
  if (signal.aborted) {
    process.nextTick(abort);
    return;
  }
  if (typeof signal.addEventListener !== 'function') {
    throw new TypeError('signal.addEventListener is not a function');
  }
  const subscription = EventEmitter.addAbortListener(signal, abort);
  const onClose = () => {
    // An earlier close can still be queued when listen() starts a new attempt.
    if (core.listenerId(q.state) !== attempt) cancel();
  };
  const cancel = () => {
    if (q.cancel !== cancel) return;
    q.cancel = null;
    server.removeListener('close', onClose);
    subscription[Symbol.dispose]();
  };
  q.cancel = cancel;
  server.on('close', onClose);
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
// A group belongs to the server, not its transient port. Distinct
// port-zero listeners can share a child and a server can listen again.
let socketGroup = 0;
R.omitTCPHandle = socket => {
  if (!(socket instanceof Socket) || socket.encrypted) return false;
  const q = socket[kSocket];
  return !!q && !q.streamHandle && (socket.destroyed || (!q.id && !q.handle));
};
R.socketListKey = socket => {
  const q = socket?.[kSocket]?.server?.[kServer];
  if (q) return q.ipcKey ??= 'tcp:' + ++socketGroup;
};
R.trackSocketTransfer = (server, socket, list, keepOpen) => {
  if (!server) return;
  const q = server[kServer];
  const workers = q.workers ??= new Set();
  if (!workers.has(list)) {
    workers.add(list);
    list.once('exit', () => workers.delete(list));
  }
  if (!keepOpen) (q.outgoing ??= new Set()).add(socket);
  // A handle queued behind another IPC acknowledgement can be submitted
  // after close() began. Its destination must join this same drain.
  if (q.waiting && !q.waiting.has(list)) {
    q.waiting.add(list);
    waitForReceiver(server, list, q.waiting);
  }
};
R.validateTCPHandle = socket => {
  if (!(socket instanceof Socket) || !socket[kSocket])
    throw error('ERR_INVALID_HANDLE_TYPE', 'This handle type cannot be sent', TypeError);
};
R.exportTCP = (socket, keepOpen) => {
  R.validateTCPHandle(socket);
  if (socket.encrypted) R.unsupported('IPC transfer of a TLS session');
  const q = socket[kSocket];
  if (!q.id || !core.step(q.state, 'open')) throw error('ERR_SOCKET_CLOSED', 'Socket is closed');
  const id = q.id;
  // uv_read can finish earlier in the same loop turn. Its bytes are already
  // out of the kernel, so passing the descriptor cannot transfer them.
  if (H.tcpPending(id, false)) R.unsupported('IPC transfer with an undispatched socket read');
  if (keepOpen) return { id, server: q.server };
  if (socket.readableLength) R.unsupported('IPC transfer with buffered, unread socket bytes');
  const { state, handle, resource, server, local, remote, readPaused, bytesRead, bytesWritten,
    pendingBytes, lastWriteQueueSize } = q;
  const timeout = socket.timeout;
  const running = !!q.timeout;
  const idle = core.socket();
  H.tcpRead(id, null);
  const reading = core.step(state, 'data');
  q.readPaused = true;
  let submitted = false;
  return {
    id, server,
    submitted() {
      if (submitted) return;
      submitted = true;
      // Only the IPC write and possible retransmissions own the descriptor
      // now. The original stream can be destroyed or reconnected before ACK.
      q.state = idle;
      q.detached = true;
      q.handle = q.resource = q.server = q.local = q.remote = null;
      q.id = q.bytesRead = q.bytesWritten = q.pendingBytes = q.lastWriteQueueSize = 0;
      q.readPaused = false;
      cancelTimer(q);
      socket.timeout = 0;
    },
    finish(err) {
      if (!submitted) {
        if (q.id !== id || socket.destroyed) return;
      } else if (err && q.detached && q.state === idle && !socket.destroyed) {
        // A failed write can return ownership only to the same generation.
        server?.[kServer].outgoing?.delete(socket);
        Object.assign(q, { id, state, handle, resource, server, local, remote, bytesRead,
          bytesWritten, pendingBytes, lastWriteQueueSize, detached: false });
        if (socket.timeout === 0 && !q.timeout) {
          if (running) Socket.prototype.setTimeout.call(socket, timeout);
          else socket.timeout = timeout;
        }
      } else {
        // openSocket releases the async resource on native close. Its id
        // check prevents that notification reaching the detached stream.
        H.tcpClose(id);
        if (server) releaseClient(server, socket);
        return;
      }
      q.readPaused = readPaused;
      if (reading) startRead(socket);
    },
  };
};

function accepted(server, id, local, remote) {
  const q = server[kServer];
  if (!server.listening) {
    H.tcpClose(id);
    return;
  }
  // At capacity, report a drop even if the same peer is also blocked.
  // These handles are always closed and never become sockets.
  if (server.maxConnections != null && localConnections(q) >= server.maxConnections) {
    H.tcpClose(id);
    server.emit('drop', {
      __proto__: null,
      localAddress: local?.address, localPort: local?.port, localFamily: local?.family,
      remoteAddress: remote?.address, remotePort: remote?.port, remoteFamily: remote?.family,
    });
    return;
  }
  if (server.blockList) {
    const family = remote && isIP(remote.address);
    if (!family || server.blockList.check(remote.address, 'ipv' + family)) {
      H.tcpClose(id);
      return;
    }
  }
  // libuv creates the accepted TCP handle before invoking the listener.
  // Its trigger is the server, but its reads must not inherit stores that
  // belong to the code which called listen(). IPC is already a JS callback.
  const socket = takeSocket({id, local, remote}, {
    allowHalfOpen: server.allowHalfOpen, keepAlive: server.keepAlive,
    keepAliveInitialDelay: server.keepAliveInitialDelay * 1000, noDelay: server.noDelay,
    highWaterMark: server.highWaterMark,
  }, !q.id);
  core.listen(q.state, 'accept');
  socket[kSocket].server = server;
  socket.server = socket._server = server;
  if (server.pauseOnConnect) socket.pause();
  else socket.read(0);
  server.emit('connection', socket);
  if (serverChannel.hasSubscribers) serverChannel.publish({ socket });
}

function bind(server, host, port, backlog, ipv6Only, exclusive, bound) {
  const q = server[kServer];
  if (!core.listen(q.state, 'opening')) return;
  const attempt = core.listenerId(q.state);
  try {
    if (R.clusterListen && !exclusive && !bound) {
      const registration = R.clusterListen({address:host, port, backlog, ipv6Only:!!ipv6Only}, {
        ready(address) {
          if (attempt !== core.listenerId(q.state) || !core.listen(q.state, 'listen')) return;
          q.address = address;
          registration.reference(q.referenced);
          if (listenTrace.asyncEnd.hasSubscribers) listenTrace.asyncEnd.publish({ server });
          process.nextTick(() => { if (q.address === address) server.emit('listening'); });
        },
        fail(err) {
          if (attempt !== core.listenerId(q.state) || !core.listen(q.state, 'failed')) return;
          q.cluster = null;
          q.cancel?.();
          if (listenTrace.error.hasSubscribers) listenTrace.error.publish({ server, error: err });
          server.emit('error', err);
        },
        deliver(token) {
          const info = received.get(token);
          if (attempt !== core.listenerId(q.state) || !info || !server.listening) return false;
          if (server.maxConnections != null && localConnections(q) >= server.maxConnections &&
              !server.dropMaxConnection) return false;
          received.delete(token);
          accepted(server, info.id, info.local, info.remote);
          return true;
        },
        close(callback) { server.close(callback); }
      }, server);
      // A newListener handler can close or restart a server during setup.
      if (attempt === core.listenerId(q.state)) q.cluster = registration;
      else registration.close();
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
    server._connectionKey = bound ? '-1:null:-1' : isIP(host) + ':' + host + ':' + port;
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
    q.cancel?.();
    Object.assign(err, { address: host, port, syscall: 'listen', message: 'listen ' + err.code + ' ' + host + ':' + port });
    if (listenTrace.error.hasSubscribers) listenTrace.error.publish({ server, error: err });
    process.nextTick(() => server.emit('error', err));
  }
}

Object.assign(Server.prototype, {
  [EventEmitter.captureRejectionSymbol](err, event, socket) {
    if (event === 'connection') socket.destroy(err);
    else this.emit('error', err);
  },
  listen(...args) {
    const [options, callback] = normalizeArgs(args);
    if (this.listening) {
      throw error('ERR_SERVER_ALREADY_LISTEN', 'Listen method has been called more than once without closing.');
    }
    if (listenTrace.asyncStart.hasSubscribers) listenTrace.asyncStart.publish({ server: this, options });
    if (callback) this.once('listening', callback);
    const bound = reservations.has(options) ? options : reservations.has(options.handle) ? options.handle : null;
    const signal = bound ? undefined : options.signal;
    if (signal !== undefined && (!signal || typeof signal !== 'object' || !('aborted' in signal))) {
      throw error('ERR_INVALID_ARG_TYPE', 'The "options.signal" property must be an instance of AbortSignal. Received ' +
        R.received(signal), TypeError);
    }
    let port = 0;
    if (!bound) {
      if ((typeof options.fd === 'number' && options.fd >= 0) || options.handle != null) {
        R.unsupported('net.Server.listen(fd/handle) (only TCP loopback is supported)');
      }
      if (!args.length || typeof args[0] === 'function' || ('port' in options && options.port == null)) {
        options.port = 0;
      }
      // For listen(), an explicit port takes precedence over a path. Invalid
      // option shapes are distinct from out-of-range numeric/string ports.
      if (typeof options.port === 'number' || typeof options.port === 'string') {
        port = validatePort(options.port, 'options.port');
      } else if (pipeName(options.path)) {
        R.unsupported('net.Server.listen(path) (only TCP loopback is supported)');
      } else if (!('port' in options) && !('path' in options)) {
        throw invalidValue('options', options, 'must have the property "port" or "path"');
      } else {
        throw invalidValue('options', options);
      }
    }
    const host = bound ? reservation(bound).host : options.host || '127.0.0.1';
    if (!core.allowed(host, port)) R.unsupported('net.Server.listen (requires loopback and port 0)');
    const backlog = options.backlog || (typeof args[1] === 'number' ? args[1] : args[2]) || 511;
    const q = this[kServer];
    if (!core.listen(q.state, 'start')) throw error('ERR_SERVER_ALREADY_LISTEN', 'Listen method has been called more than once');
    q.waiting = null;
    const attempt = core.listenerId(q.state);
    if (q.cluster) { q.cluster.close(); q.cluster = null; }
    q.cancel?.();
    if (signal) watchServerSignal(this, signal, attempt);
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
    const q = this[kServer];
    const { serverAsyncId } = q;
    const done = (err, count) => R.withTriggerAsyncId(serverAsyncId, process.nextTick, cb, err, count);
    let total = localConnections(q);
    const workers = Array.from(q.workers ?? []);
    let left = workers.length;
    if (!left) done(null, total);
    for (const worker of workers) {
      worker.getConnections((err, count) => {
        if (!left) return;
        if (err) {
          left = 0;
          done(err);
          return;
        }
        total += count;
        if (!--left) done(null, total);
      });
    }
    return this;
  },
  close(cb) {
    const q = this[kServer];
    const listening = this.listening;
    const running = core.listen(q.state, 'close');
    if (typeof cb === 'function') {
      if (listening) this.once('close', cb);
      else this.once('close', () => cb(error('ERR_SERVER_NOT_RUNNING', 'Server is not running.')));
    }
    if (running) {
      q.address = null;
      if (q.cluster) { q.cluster.close(); q.cluster = null; }
      if (q.id) H.tcpClose(q.id);
      q.id = 0;
      q.handle = q.resource = null;
      core.listen(q.state, 'unbind');
      const pending = q.waiting = new Set(q.workers);
      for (const worker of pending) waitForReceiver(this, worker, pending);
      drained(this);
    } else if (!q.id && !core.count(q.state) && !q.waiting?.size) process.nextTick(() => this.emit('close'));
    return this;
  },
  ref() { return setReference(this, kServer, true); },
  unref() { return setReference(this, kServer, false); },
});
if (Symbol.asyncDispose) {
  Server.prototype[Symbol.asyncDispose] = async function() {
    if (this.listening) await Reflect.apply(promisify(this.close), this, []);
  };
}

function createServer(options, callback) { return new Server(options, callback); }
R.builtins.net = {
  isIP, isIPv4, isIPv6, SocketAddress, BlockList, BoundSocket, Socket, Stream: Socket, Server, createServer,
  createConnection, connect: createConnection, _normalizeArgs: normalizeArgs,
  getDefaultAutoSelectFamily: () => autoSelect,
  setDefaultAutoSelectFamily(value) {
    if (typeof value !== 'boolean') throw R.invalidArgType('value', 'boolean', value);
    autoSelect = value;
  },
  getDefaultAutoSelectFamilyAttemptTimeout: () => attemptTimeout,
  setDefaultAutoSelectFamilyAttemptTimeout(value) {
    attemptTimeout = checkAttemptTimeout(value, 'value');
  },
};
