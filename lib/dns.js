// The OS handles DNS wire encoding and bounded name expansion. Name server
// traversal, alias eligibility, cancellation and result codes live in MoonBit.
const dns = R.builtins.dns;
const net = R.builtins.net;
const core = R.net.dns;
const channels = new WeakMap();
const randomDelay = Math.random;
const types = {
  A: [1, 'resolve4'], AAAA: [28, 'resolve6'], ANY: [255, 'resolveAny'],
  CAA: [257, 'resolveCaa'], CNAME: [5, 'resolveCname'], MX: [15, 'resolveMx'],
  NAPTR: [35, 'resolveNaptr'], NS: [2, 'resolveNs'], PTR: [12, 'resolvePtr'],
  SOA: [6, 'resolveSoa'], SRV: [33, 'resolveSrv'], TLSA: [52, 'resolveTlsa'],
  TXT: [16, 'resolveTxt'],
};
const names = new Map(Object.keys(types).map(name => [types[name][0], name]));

function error(code, message, Kind = Error) {
  const err = Object.assign(new Kind(message), { code });
  if (code.startsWith('ERR_')) Object.defineProperty(err, 'toString', {
    configurable: true, writable: true, value() { return this.name + ' [' + this.code + ']: ' + this.message; },
  });
  return err;
}
function setting(options, name, min, defaultValue) {
  const value = options?.[name];
  if (value === undefined) return defaultValue;
  if (typeof value !== 'number') throw R.invalidArgType('options.' + name, 'number', value);
  const max = name === 'maxTimeout' ? 4294967295 : 2147483647;
  if (!Number.isInteger(value) || value < min || value > max) {
    const constraint = Number.isInteger(value) ? '>= ' + min + ' && <= ' + max : 'an integer';
    throw error('ERR_OUT_OF_RANGE', 'The value of "options.' + name +
      '" is out of range. It must be ' + constraint + '. Received ' + value, RangeError);
  }
  // The public maximum is a uint32. Our host timers take signed delays.
  if (value > 2147483647) throw error('ERR_OUT_OF_RANGE',
    'The value of "options.maxTimeout" exceeds the timer limit of 2147483647. Received ' + value, RangeError);
  return value;
}
function resolverSettings(options) {
  return [setting(options, 'timeout', -1, -1), setting(options, 'tries', 1, 4),
    setting(options, 'maxTimeout', 0, 0)];
}
function formatServer(ip, port) {
  if (!port || port === 53) return ip;
  return (net.isIPv6(ip) ? '[' + ip + ']' : ip) + ':' + port;
}
function endpoint(server, index) {
  if (typeof server !== 'string') throw R.invalidArgType('servers[' + index + ']', 'string', server);
  const [address, digits] = core.endpoint(server);
  if (!address) throw error('ERR_INVALID_IP_ADDRESS', 'Invalid IP address: ' + server, TypeError);
  const port = +digits || 53;
  if (port > 65535) throw error('ERR_SOCKET_BAD_PORT',
    'Port should be >= 0 and < 65536. Received ' + R.received(port) + '.', RangeError);
  return [net.isIP(address), address, port];
}

// c-ares status codes are distinct from both libuv errno and DNS RCODE.
const statusMessages = [
  'Successful completion', 'DNS server returned answer with no data',
  'DNS server claims query was misformatted', 'DNS server returned general failure',
  'Domain name not found', 'DNS server does not implement requested operation',
  'DNS server refused query', 'Misformatted DNS query', 'Misformatted domain name',
  'Unsupported address family', 'Misformatted DNS reply', 'Could not contact DNS servers',
  'Timeout while contacting DNS servers', 'End of file', 'Error reading file',
  'Out of memory', 'Channel is being destroyed', 'Misformatted string',
  'Illegal flags specified', 'Given hostname is not numeric', 'Illegal hints flags specified',
  'c-ares library initialization not yet performed', 'Error loading iphlpapi.dll',
  'Could not find GetNetworkParams function', 'DNS query cancelled',
  'Invalid service name or number', 'No DNS servers were configured',
];
const pendingQueries = -1000;
function strerror(status) {
  if (status === pendingQueries) return 'There are pending queries.';
  return Number.isInteger(status) && status >= 0 && status < statusMessages.length ?
    statusMessages[status] : 'unknown';
}

// Resolver settings and outstanding requests have the channel's lifetime.
// Each query still gets its own QUERYWRAP and the initiating caller's stores.
class ChannelWrap extends R.net.AsyncWrap {
  constructor(timeout, tries, maxTimeout) {
    super();
    // The private constructor is also reachable through --expose-internals.
    [timeout, tries, maxTimeout] = resolverSettings({ timeout, tries, maxTimeout });
    channels.set(this, {
      servers: null, pending: new Set(), tries, local: {},
      timeout: timeout > 0 ? timeout : 2000, maxTimeout,
    });
    R.net.createAsyncWrap('DNSCHANNEL', this, { autoDestroy: true });
  }
  getServers() {
    const { servers } = channels.get(this);
    return servers ? servers.map(({ ip, port }) => [ip, port]) : H.dnsServers().map(ip => [ip, 53]);
  }
  setServers(rows) {
    const channel = channels.get(this);
    if (channel.pending.size) return pendingQueries;
    const items = new Map();
    for (const [family, address, port] of rows) {
      if (typeof address !== 'string' || !family || family !== net.isIP(address) ||
          !Number.isInteger(port) || port < 0 || port > 65535) return 17;
      const ip = H.ipInfo(address).address;
      items.set(formatServer(ip, port), { ip, port, family });
    }
    channel.servers = [...items.values()];
    return 0;
  }
  setLocalAddress(first, second) {
    const local = {};
    for (const address of second === undefined ? [first] : [first, second]) {
      if (typeof address !== 'string') throw R.invalidArgType('address', 'string', address);
      const family = net.isIP(address);
      if (!family) throw error('ERR_INVALID_ARG_VALUE', 'Invalid IP address.', TypeError);
      if (local[family]) throw error('ERR_INVALID_ARG_VALUE', 'Cannot specify two IPv' + family + ' addresses.', TypeError);
      if (!R.net.allowed(address, 0)) R.unsupported('dns.setLocalAddress (loopback only)');
      local[family] = address;
    }
    channels.get(this).local = local;
  }
  cancel() {
    for (const cancel of [...channels.get(this).pending]) cancel();
  }
}
const getChannelServers = ChannelWrap.prototype.getServers;

class Settings {
  constructor(options) {
    this._handle = new R.net.cares.ChannelWrap(...resolverSettings(options));
  }
  setServers(servers) {
    if (!Array.isArray(servers)) throw error('ERR_INVALID_ARG_TYPE',
      'The "servers" argument must be an instance of Array. Received ' + R.received(servers), TypeError);
    const rows = [];
    Array.prototype.forEach.call(servers, (server, index) => rows.push(endpoint(server, index)));
    const handle = this._handle;
    // The built-in channel replaces its list atomically. Keep the system
    // resolver implicit, without fetching its addresses just to replace it.
    const implicit = channels.get(handle)?.servers === null && handle.getServers === getChannelServers;
    const original = implicit ? null : (handle.getServers() || []).map(([ip, port]) => [net.isIP(ip), ip, port]);
    const status = handle.setServers(rows);
    if (status !== 0) {
      if (original) handle.setServers(original);
      throw error('ERR_DNS_SET_SERVERS_FAILED',
        'c-ares failed to set servers: "' + R.net.cares.strerror(status) + '" [' + R.builtins.util.inspect(servers) + ']');
    }
  }
  getServers() {
    return (this._handle.getServers() || []).map(([ip, port]) => formatServer(ip, port));
  }
  setLocalAddress(first, second) {
    const values = second === undefined ? [first] : [first, second];
    for (const [i, address] of values.entries()) {
      const name = i === 0 ? 'ipv4' : 'ipv6';
      if (typeof address !== 'string') throw R.invalidArgType(name, 'string', address);
      if (address.includes('\0')) {
        throw error('ERR_INVALID_ARG_VALUE', "The argument '" + name + "' must be a string without null bytes. Received " + R.builtins.util.inspect(address), TypeError);
      }
    }
    this._handle.setLocalAddress(first, second);
  }
  cancel() { this._handle.cancel(); }
}

function answer(plan, question, records, ttls) {
  let canonical;
  for (let pass = 0; pass < 16; pass++) {
    let changed = false;
    for (const r of records) {
      if (r.type === 5 && core.alias(plan, r.owner, r.value, Math.min(r.ttl, 2147483647))) {
        changed = true;
        canonical = r;
      }
    }
    if (!changed) break;
  }
  if (question === 'CNAME') return canonical ? [canonical.value] : [];
  if (question === 'ANY') records.sort((a, b) => core.priority(a.type) - core.priority(b.type));
  const result = [];
  for (const r of records) {
    if (!core.accept(plan, r.owner, r.type)) continue;
    const type = names.get(r.type);
    if (canonical && question === 'ANY' && (type === 'A' || (type === 'CNAME' && r !== canonical))) continue;
    let value = r.value;
    if (type === 'CAA') value = { critical: value.critical, type, [value.tag]: value.value };
    else if (type === 'MX' || type === 'SRV') value.type = type;
    if (type === 'A' || type === 'AAAA') {
      const ttl = core.ttl(plan, r.owner, Math.min(r.ttl, 2147483647));
      if (question === 'ANY') value = { address: value, ttl, type };
      else ttls.push(ttl);
    } else if (question === 'ANY' && type !== 'TLSA') {
      if (type === 'TXT') value = { entries: value, type };
      else if (typeof value === 'string') value = { value, type };
      else value = { ...value, type };
    }
    result.push(value);
  }
  return result;
}

// Connected UDP sockets reject datagrams from a different endpoint. An
// explicitly truncated answer is retried against the same peer over TCP.
function customQuery(item, local, packet, timeout, complete) {
  let socket, timer, active = true;
  function close() {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    if (socket instanceof net.Socket) socket.destroy();
    else socket?.close();
  }
  function done(code, reply) {
    if (!active) return;
    close();
    complete(code, reply);
  }
  function tcp() {
    socket.close();
    const stream = socket = net.connect({ host: item.ip, port: item.port, localAddress: local[item.family] });
    let bytes = Buffer.alloc(0);
    stream.on('error', err => done(err.code || 'ECONNREFUSED'));
    stream.on('end', () => done('EOF'));
    stream.on('connect', () => {
      const prefix = Buffer.alloc(2);
      prefix.writeUInt16BE(packet.length);
      stream.write(Buffer.concat([prefix, packet]));
    });
    stream.on('data', chunk => {
      if (!active) return;
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length < 2) return;
      const length = bytes.readUInt16BE(0);
      if (bytes.length < length + 2) return;
      const reply = H.dnsRead(packet, bytes.subarray(2, length + 2));
      if (reply && !reply.truncated) done(null, reply);
      else done('EBADRESP');
    });
  }
  const udp = socket = R.builtins.dgram.createSocket('udp' + item.family);
  udp.on('error', err => { if (socket === udp) done(err.code || 'ECONNREFUSED'); });
  udp.on('message', data => {
    if (!active || socket !== udp) return;
    const reply = H.dnsRead(packet, data);
    if (!reply) return;
    if (reply.truncated) tcp();
    else done(null, reply);
  });
  timer = setTimeout(() => done('ETIMEOUT'), timeout);
  if (local[item.family]) udp.bind(0, local[item.family]);
  udp.connect(item.port, item.ip, err => {
    if (!active || socket !== udp) return;
    if (err) return done(err.code || 'ECONNREFUSED');
    udp.send(packet, failure => {
      if (failure && socket === udp) done(failure.code || 'ECONNREFUSED');
    });
  });
  return close;
}

class QueryReqWrap extends R.net.AsyncWrap {}
Object.assign(R.net.cares, { ChannelWrap, QueryReqWrap, strerror });
function checkedName(host) {
  if (typeof host !== 'string') throw R.invalidArgType('name', 'string', host);
  if (host.includes('\0')) throw error('ERR_INVALID_ARG_VALUE',
    "The argument 'name' must be a string without null bytes. Received " + R.builtins.util.inspect(host), TypeError);
}
function bindingName(type, reverse) {
  return reverse ? 'getHostByAddr' : 'query' + type[0] + type.slice(1).toLowerCase();
}
const queryTimings = new WeakMap();
function onresolve(status, result, ttls) {
  if (status) {
    const err = new R.net.DNSException(status, this.bindingName, this.hostname);
    if (this.callback) this.callback(err);
    else this.reject(err);
    return;
  }
  if (ttls && this.ttl) result = result.map((address, index) => ({ address, ttl: ttls[index] }));
  if (this.callback) this.callback(null, result);
  else this.resolve(result);
  queryTimings.get(this)?.({ result });
}
function query(resolver, host, type, options, cb, reverse, promise) {
  checkedName(host);
  if (!promise && typeof cb !== 'function') throw R.invalidArgType('callback', 'function', cb);
  const ttl = !!options?.ttl;
  const syscall = bindingName(type, reverse);
  function submit(resolve, reject) {
    const req = new QueryReqWrap();
    req.bindingName = syscall;
    if (!promise) req.callback = cb;
    req.hostname = host;
    req.oncomplete = onresolve;
    if (promise) Object.assign(req, { resolve, reject });
    req.ttl = ttl;
    const status = resolver._handle[syscall](req, host);
    if (status) throw new R.net.DNSException(status, syscall, host);
    const stop = R.startPerformanceEntry?.('dns', syscall, { host, ttl });
    if (stop) queryTimings.set(req, stop);
    return req;
  }
  return promise ? new Promise(submit) : submit();
}
function startQuery(channel, req, host, type, reverse) {
  if (!(req instanceof QueryReqWrap)) throw R.invalidArgType('req', 'QueryReqWrap', req);
  checkedName(host);
  const { servers, local, tries, timeout, maxTimeout, pending } = channels.get(channel);
  if (servers?.some(item => !R.net.allowed(item.ip, 0))) {
    R.unsupported('dns.resolve with a custom non-loopback name server');
  }
  if (!servers && Object.keys(local).length) R.unsupported('dns.setLocalAddress with the system resolver');
  let name = host;
  if (reverse) {
    if (!net.isIP(host)) return -R.builtins.os.constants.errno.EINVAL;
    name = core.reverse(new Uint8Array(H.ipInfo(host).bytes));
  } else if (/[^\x00-\x7f]/.test(name)) {
    try { name = H.dnsName(name); }
    catch (err) {
      if (err.code !== 'EAI_NONAME') throw err;
      // Reuse the empty-packet path so cancellation, completion and async
      // cleanup match all other EBADNAME errors without sending a query.
      name = '';
    }
  }
  const rrtype = types[type][0];
  const plan = core.create(name, rrtype, servers?.length || 0, tries);
  // One logical resource spans DNS retries and UDP-to-TCP fallback. Keep
  // the callback's original async context even when another task cancels it.
  const resource = R.net.createAsyncWrap('QUERYWRAP', req);
  let stop, packet;
  function finish(...args) {
    if (!core.finish(plan)) return;
    pending.delete(cancel);
    if (stop) stop();
    process.nextTick(() => {
      try { resource.runInAsyncScope(req.oncomplete, req, ...args); }
      finally { resource.emitDestroy(); }
    });
  }
  const cancel = () => finish('ECANCELLED');
  pending.add(cancel);
  function next(code) {
    const index = core.next(plan);
    if (index < 0) return finish(code || 'ENOSERVER');
    const delay = core.delay(plan, timeout, maxTimeout, randomDelay());
    stop = customQuery(servers[index], local, packet, delay, received);
  }
  function received(code, reply) {
    if (!code) code = reply ? core.error(reply.status) : 'EBADRESP';
    if (code) {
      if (servers && core.retry(code)) next(code);
      else finish(code);
      return;
    }
    const ttls = type === 'A' || type === 'AAAA' ? [] : undefined;
    const result = answer(plan, type, reply.records, ttls);
    if (!result.length) finish('ENODATA');
    else if (ttls) finish(0, result, ttls);
    else finish(0, type === 'SOA' ? result[0] : result);
  }
  try { packet = Buffer.from(H.dnsQuery(name, rrtype)); }
  catch { finish('EBADNAME'); return 0; }
  if (servers) next();
  else {
    try {
      const delay = core.delay(plan, timeout, maxTimeout, 0);
      H.dnsSystem(packet, Math.ceil(delay / 1000), tries, (err, data) => {
        if (!pending.has(cancel)) return;
        if (err) received(err.code);
        else received(null, H.dnsRead(packet, new Uint8Array(data)));
      });
    } catch (err) { finish(err.code || 'EBADQUERY'); }
  }
  return 0;
}

function rrtype(value) {
  if (typeof value !== 'string') throw R.invalidArgType('rrtype', 'string', value);
  if (!Object.hasOwn(types, value)) throw error('ERR_INVALID_ARG_VALUE',
    "The argument 'rrtype' is invalid. Received " + R.builtins.util.inspect(value), TypeError);
  return value;
}

class Resolver extends Settings {
  resolve(host, type, cb) {
    if (typeof type === 'function') { cb = type; type = 'A'; }
    return query(this, host, rrtype(type), undefined, cb, false, false);
  }
}

class PromisesResolver extends Settings {
  resolve(host, type) {
    return query(this, host, type === undefined ? 'A' : rrtype(type), undefined, undefined, false, true);
  }
}
Object.defineProperty(PromisesResolver, 'name', { value: 'Resolver' });

function installQuery(type, method, reverse) {
  const name = bindingName(type, reverse);
  ChannelWrap.prototype[name] = function(req, host) {
    return startQuery(this, req, host, type, reverse);
  };
  Object.defineProperty(ChannelWrap.prototype[name], 'name', { value: name });
  Resolver.prototype[method] = function(host, cb) {
    let options;
    if (arguments.length > 2) { options = cb; cb = arguments[2]; }
    return query(this, host, type, options, cb, reverse, false);
  };
  PromisesResolver.prototype[method] = function(host, options) {
    return query(this, host, type, options, undefined, reverse, true);
  };
  Object.defineProperty(Resolver.prototype[method], 'name', { value: name });
  Object.defineProperty(PromisesResolver.prototype[method], 'name', { value: name });
}
for (const [type, [, method]] of Object.entries(types)) installQuery(type, method, false);
installQuery('PTR', 'reverse', true);
function bindDefaults(target, API, defaults) {
  for (const method of ['resolve', 'reverse', 'getServers', ...Object.values(types).map(t => t[1])]) {
    target[method] = API.prototype[method].bind(defaults);
  }
}
const promises = dns.promises;
dns.Resolver = Resolver;
promises.Resolver = PromisesResolver;
dns.EOF = promises.EOF = 'EOF';

// Creating the default DNS channel at startup would consume an async ID
// even for scripts which never import DNS. Both entry points share it.
let loaded = false;
function initialize() {
  if (loaded) return;
  loaded = true;
  const defaults = new Resolver();
  bindDefaults(dns, Resolver, defaults);
  bindDefaults(promises, PromisesResolver, defaults);
}
Object.defineProperty(R.builtins, 'dns', {
  configurable: true, enumerable: true, get() { initialize(); return dns; },
});

// Replacing a module default must not mutate a resolver used by a query in
// flight. dns.promises shares updates after the callback API loads it.
let promisesLoaded = false, linked = false;
function loadPromises() {
  // The promise API captures both native methods when the module loads.
  // The callback API reads the current method at request submission.
  if (!promisesLoaded) R.net.promiseLookupMethods();
  promisesLoaded = true;
  return promises;
}
Object.defineProperty(R.builtins, 'dns/promises', {
  configurable: true, enumerable: true, get() {
    initialize();
    return loadPromises();
  },
});
Object.defineProperty(dns, 'promises', {
  configurable: true, enumerable: true, get() { linked = true; return loadPromises(); },
});
dns.setServers = servers => {
  const next = new Resolver();
  next.setServers(servers);
  bindDefaults(dns, Resolver, next);
  if (!promisesLoaded || linked) bindDefaults(promises, PromisesResolver, next);
};
promises.setServers = servers => {
  const next = new PromisesResolver();
  next.setServers(servers);
  bindDefaults(promises, PromisesResolver, next);
};
