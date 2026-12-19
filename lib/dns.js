// The OS handles DNS wire encoding and bounded name expansion. Name server
// traversal, alias eligibility, cancellation and result codes live in MoonBit.
const dns = R.builtins.dns;
const net = R.builtins.net;
const core = R.net.dns;
const state = Symbol('resolver');
const types = {
  A: [1, 'resolve4'], AAAA: [28, 'resolve6'], ANY: [255, 'resolveAny'],
  CAA: [257, 'resolveCaa'], CNAME: [5, 'resolveCname'], MX: [15, 'resolveMx'],
  NAPTR: [35, 'resolveNaptr'], NS: [2, 'resolveNs'], PTR: [12, 'resolvePtr'],
  SOA: [6, 'resolveSoa'], SRV: [33, 'resolveSrv'], TLSA: [52, 'resolveTlsa'],
  TXT: [16, 'resolveTxt'],
};
const names = new Map(Object.keys(types).map(name => [types[name][0], name]));

function error(code, message, Kind = Error) { return Object.assign(new Kind(message), { code }); }
function invalid(name) { throw error('ERR_INVALID_ARG_TYPE', 'Invalid type for ' + name, TypeError); }
function badValue(name) { throw error('ERR_INVALID_ARG_VALUE', 'Invalid value for ' + name, TypeError); }
function queryError(code, syscall, hostname) {
  return Object.assign(error(code, syscall + ' ' + code + ' ' + hostname), { hostname, syscall });
}
function setting(options, name, min, defaultValue) {
  const value = options?.[name] ?? defaultValue;
  if (typeof value !== 'number') invalid('options.' + name);
  if (!Number.isInteger(value) || value < min || value > 2147483647) {
    throw error('ERR_OUT_OF_RANGE', 'Invalid ' + name, RangeError);
  }
  return value;
}
function endpoint(server) {
  if (typeof server !== 'string') invalid('servers');
  let ip = server, port = 53;
  if (!net.isIP(ip)) {
    const parts = /^\[([^\]]+)\](?::(\d+))?$/.exec(server) || /^([^:]+):(\d+)$/.exec(server);
    if (!parts || !net.isIP(parts[1])) throw error('ERR_INVALID_IP_ADDRESS', 'Invalid DNS server', TypeError);
    ip = parts[1];
    port = +parts[2] || 53;
    if (port > 65535) throw error('ERR_SOCKET_BAD_PORT', 'Invalid server port', RangeError);
  }
  ip = H.ipInfo(ip).address;
  const family = net.isIP(ip);
  const text = port === 53 ? ip : (family === 6 ? '[' + ip + ']' : ip) + ':' + port;
  return { ip, port, family, text };
}

class Settings {
  constructor(options) {
    const timeout = setting(options, 'timeout', -1, -1);
    const tries = setting(options, 'tries', 1, 4);
    const max = setting(options, 'maxTimeout', -1, -1);
    this[state] = {
      servers: null, pending: new Set(), tries, local: {},
      timeout: Math.min(timeout > 0 ? timeout : 5000, max > 0 ? max : 2147483647),
    };
  }
  setServers(servers) {
    if (!Array.isArray(servers)) invalid('servers');
    const items = servers.map(endpoint);
    this[state].servers = Array.from(new Map(items.map(item => [item.text, item])).values());
  }
  getServers() { return this[state].servers?.map(item => item.text) ?? H.dnsServers(); }
  setLocalAddress(first, second) {
    const local = {};
    const values = second == null ? [first] : [first, second];
    for (const [i, address] of values.entries()) {
      if (typeof address !== 'string') invalid('localAddress');
      if (address.includes('\0')) {
        const name = i === 0 ? 'ipv4' : 'ipv6';
        throw error('ERR_INVALID_ARG_VALUE', "The argument '" + name + "' must be a string without null bytes. Received " + JSON.stringify(address), TypeError);
      }
      const family = net.isIP(address);
      if (!family || local[family]) badValue('localAddress');
      if (!R.net.allowed(address, 0)) R.unsupported('dns.setLocalAddress (loopback only)');
      local[family] = address;
    }
    this[state].local = local;
  }
  cancel() {
    for (const cancel of [...this[state].pending]) cancel();
  }
}

function answer(plan, question, records, ttl) {
  for (let pass = 0; pass < 16; pass++) {
    let changed = false;
    for (const r of records) if (r.type === 5 && core.alias(plan, r.owner, r.value)) changed = true;
    if (!changed) break;
  }
  const result = [];
  for (const r of records) {
    if (!core.accept(plan, r.owner, r.type)) continue;
    const type = names.get(r.type);
    let value = r.value;
    if (type === 'CAA') value = { critical: value.critical, type, [value.tag]: value.value };
    else if (type === 'MX' || type === 'SRV') value.type = type;
    else if (type === 'TLSA') value.data = Buffer.from(value.data);
    if (question === 'ANY') {
      if (type === 'A' || type === 'AAAA') value = { address: value, ttl: r.ttl, type };
      else if (type === 'TXT') value = { entries: value, type };
      else if (typeof value === 'string') value = { value, type };
      else value = { ...value, type };
    } else if (ttl && (type === 'A' || type === 'AAAA')) value = { address: value, ttl: r.ttl };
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
    const stream = socket = net.connect({ host: item.ip, port: item.port });
    let bytes = Buffer.alloc(0);
    stream.on('error', err => done(err.code || 'ECONNREFUSED'));
    stream.on('end', () => done('EEOF'));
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
  udp.connect(item.port, item.ip, () => udp.send(packet, err => {
    if (err && socket === udp) done(err.code || 'ECONNREFUSED');
  }));
  return close;
}

function query(resolver, host, type, ttl, cb, reverse) {
  if (typeof host !== 'string') throw R.invalidArgType('name', 'string', host);
  if (typeof cb !== 'function') throw R.invalidArgType('callback', 'function', cb);
  const { servers, local, tries, timeout, pending } = resolver[state];
  const syscall = reverse ? 'getHostByAddr' : 'query' + type;
  if (servers?.some(item => !R.net.allowed(item.ip, 0))) {
    R.unsupported('dns.resolve with a custom non-loopback name server');
  }
  if (!servers && Object.keys(local).length) R.unsupported('dns.setLocalAddress with the system resolver');
  let name = host;
  if (reverse) {
    if (!net.isIP(host)) throw queryError('EINVAL', syscall, host);
    name = core.reverse(new Uint8Array(H.ipInfo(host).bytes));
  } else if (/[^\x00-\x7f]/.test(name)) name = R.builtins.url.domainToASCII(name);
  const rrtype = types[type][0];
  const plan = core.create(name, rrtype, servers?.length || 0, tries);
  let stop, packet;
  function finish(code, result) {
    if (!core.finish(plan)) return;
    pending.delete(cancel);
    if (stop) stop();
    if (code) process.nextTick(cb, queryError(code, syscall, host));
    else process.nextTick(cb, null, result);
  }
  const cancel = () => finish('ECANCELLED');
  pending.add(cancel);
  function next(code) {
    const index = core.next(plan);
    if (index < 0) return finish(code || 'ENOSERVER');
    stop = customQuery(servers[index], local, packet, timeout, received);
  }
  function received(code, reply) {
    if (!code) code = reply ? core.error(reply.status) : 'EBADRESP';
    if (code) {
      if (servers && ['ETIMEOUT', 'ECONNREFUSED', 'ESERVFAIL', 'EREFUSED', 'ENOTIMP'].includes(code)) next(code);
      else finish(code);
      return;
    }
    const result = answer(plan, type, reply.records, ttl);
    if (!result.length) finish('ENODATA');
    else finish(null, type === 'SOA' ? result[0] : result);
  }
  try { packet = Buffer.from(H.dnsQuery(name, rrtype)); }
  catch { finish('EBADNAME'); return; }
  if (servers) next();
  else {
    try {
      H.dnsSystem(packet, Math.ceil(timeout / 1000), tries, (err, data) => {
        if (!pending.has(cancel)) return;
        if (err) received(err.code);
        else received(null, H.dnsRead(packet, new Uint8Array(data)));
      });
    } catch (err) { finish(err.code || 'EBADQUERY'); }
  }
}

function rrtype(value) {
  if (typeof value !== 'string') throw R.invalidArgType('rrtype', 'string', value);
  if (!Object.hasOwn(types, value)) badValue('rrtype');
  return value;
}

class Resolver extends Settings {
  resolve(host, type, cb) {
    if (typeof type === 'function') { cb = type; type = 'A'; }
    query(this, host, rrtype(type), false, cb, false);
  }
  reverse(address, cb) { query(this, address, 'PTR', false, cb, true); }
}

function promised(settings, host, type, ttl, reverse) {
  if (typeof host !== 'string') throw R.invalidArgType('name', 'string', host);
  return new Promise((resolve, reject) => {
    query(settings, host, type, ttl, (err, data) => err ? reject(err) : resolve(data), reverse);
  });
}
class PromisesResolver extends Settings {
  resolve(host, type = 'A') { return promised(this, host, rrtype(type), false, false); }
  reverse(address) { return promised(this, address, 'PTR', false, true); }
}

for (const [type, [, method]] of Object.entries(types)) {
  const address = type === 'A' || type === 'AAAA';
  Resolver.prototype[method] = function(host, options, cb) {
    if (typeof options === 'function' || !address) { cb = options; options = null; }
    query(this, host, type, !!options?.ttl, cb, false);
  };
  PromisesResolver.prototype[method] = function(host, options) {
    return promised(this, host, type, !!options?.ttl, false);
  };
}
for (const [target, API] of [[dns, Resolver], [dns.promises, PromisesResolver]]) {
  const defaults = new API();
  target.Resolver = API;
  for (const method of ['resolve', 'reverse', 'getServers', 'setServers', ...Object.values(types).map(t => t[1])]) {
    target[method] = API.prototype[method].bind(defaults);
  }
}
