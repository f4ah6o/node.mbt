const { fs, events: EventEmitter } = R.builtins;
const { platform: core } = R;
const number = id => () => H.systemNumber(id);
function invalid(name, value, range = false) {
  throw Object.assign(new (range ? RangeError : TypeError)(
    'Invalid ' + name + ': ' + String(value)), { code: range ? 'ERR_OUT_OF_RANGE' : 'ERR_INVALID_ARG_TYPE' });
}
function requireNumber(name, n) { if (typeof n !== 'number') invalid(name, n); }
const errno = {};
for (const [num, name] of H.systemErrors()) if (num < 0 && -num < 4094 && !name.startsWith('EAI_')) errno[name] = -num;
const signals = {};
for (const [index, name] of [
  '', 'HUP', 'INT', 'QUIT', 'ILL', 'TRAP', 'ABRT', 'BUS', 'FPE', 'KILL', 'USR1', 'SEGV',
  'USR2', 'PIPE', 'ALRM', 'TERM', 'STKFLT', 'CHLD', 'CONT', 'STOP', 'TSTP', 'TTIN',
  'TTOU', 'URG', 'XCPU', 'XFSZ', 'VTALRM', 'PROF', 'WINCH', 'IO', 'PWR', 'SYS'
].entries()) if (name) signals['SIG' + name] = index;
signals.SIGIOT = signals.SIGABRT;
signals.SIGPOLL = signals.SIGIO;
const os = R.builtins.os = {
  EOL: '\n', devNull: '/dev/null',
  arch: () => process.arch, endianness: () => 'LE', platform: () => process.platform,
  type: () => H.systemInfo().type, release: () => H.systemInfo().release,
  machine: () => H.systemInfo().machine, version: () => H.systemInfo().version,
  hostname: () => H.systemInfo().hostname,
  tmpdir() {
    const { TMPDIR, TMP, TEMP } = process.env;
    return core.tmp(TMPDIR || '', TMP || '', TEMP || '');
  },
  homedir: () => process.env.HOME || H.userInfo().homedir,
  cpus: H.cpus, totalmem: number(0), freemem: number(1), availableParallelism: number(2),
  uptime: number(10), loadavg: H.loadavg,
  userInfo({ encoding = 'utf8' } = {}) {
    const info = H.userInfo();
    if (encoding === 'buffer') {
      for (const key of ['username', 'homedir', 'shell']) if (info[key] != null) info[key] = Buffer.from(info[key]);
    } else if (!Buffer.isEncoding(encoding)) invalid('encoding', encoding);
    return info;
  },
  getPriority(pid = 0) { requireNumber('pid', pid); return H.priority(pid); },
  networkInterfaces() {
    const result = Object.create(null);
    for (const { name, prefix, ...item } of H.interfaces()) {
      item.cidr = item.address + '/' + prefix;
      (result[name] ??= []).push(item);
    }
    return result;
  },
  constants: {
    errno, signals, dlopen: { RTLD_LAZY: 1, RTLD_NOW: 2, RTLD_GLOBAL: 256, RTLD_LOCAL: 0, RTLD_DEEPBIND: 8 },
    priority: { PRIORITY_LOW: 19, PRIORITY_BELOW_NORMAL: 10, PRIORITY_NORMAL: 0,
      PRIORITY_ABOVE_NORMAL: -7, PRIORITY_HIGH: -14, PRIORITY_HIGHEST: -20 }
  }
};
R.builtins.constants = Object.assign(Object.create(null), fs.constants, errno, signals, os.constants.dlopen);
const osFunctions = ['tmpdir','homedir','hostname','uptime','totalmem','freemem','type','release',
  'platform','arch','endianness','machine','version','availableParallelism'];
for (const name of osFunctions) os[name][Symbol.toPrimitive] = () => os[name]();

const memoryUsage = () => {
  const info = H.heap();
  return { rss: H.resident(), heapTotal: info.allocated, heapUsed: info.used,
           external: info.binary, arrayBuffers: info.binary };
};
memoryUsage.rss = H.resident;
Object.assign(process, {
  config: Object.freeze({ target_defaults: Object.freeze({ default_configuration: 'Release' }),
    variables: Object.freeze({
      host_arch: process.arch, target_arch: process.arch, node_shared: false,
      node_use_openssl: !!H.opensslVersion, node_module_version: undefined,
      v8_enable_i18n_support: 0, v8_enable_sandbox: 0, v8_enable_temporal_support: 0
    }) }),
  features: Object.freeze({ debug: false, uv: true, inspector: false, ipv6: true,
    tls: !!H.opensslVersion, tls_alpn: !!H.opensslVersion, tls_sni: !!H.opensslVersion,
    require_module: true, cached_builtins: false }),
  memoryUsage, resourceUsage: H.resourceUsage, constrainedMemory: number(3), availableMemory: number(4),
  getuid: number(5), getgid: number(6), geteuid: number(7), getegid: number(8),
  cpuUsage(previous) {
    const info = H.resourceUsage();
    if (previous != null) {
      requireNumber('prevValue.user', previous.user);
      requireNumber('prevValue.system', previous.system);
    }
    return { user: info.userCPUTime - (previous?.user || 0), system: info.systemCPUTime - (previous?.system || 0) };
  },
  chdir(dir) {
    if (H.threadId) throw Object.assign(new Error('chdir is not supported in workers'), {code:'ERR_WORKER_UNSUPPORTED_OPERATION'});
    if (typeof dir !== 'string') invalid('directory', dir);
    H.chdir(dir);
  },
  umask(mask) {
    if (mask === undefined) return H.umask();
    if (H.threadId) throw Object.assign(new Error('Setting umask is not supported in workers'), {code:'ERR_WORKER_UNSUPPORTED_OPERATION'});
    if (typeof mask === 'string') {
      mask = core.mask(mask);
      if (mask === -1) throw Object.assign(new TypeError('Invalid octal mask'), {code:'ERR_INVALID_ARG_VALUE'});
    }
    requireNumber('mask', mask);
    if (!Number.isInteger(mask) || mask < 0 || mask > 0xffffffff) invalid('mask', mask, true);
    return H.umask(mask);
  },
  _rawDebug(...args) { H.write(2, R.builtins.util.format(...args) + '\n'); }
});
process.hrtime.bigint = number(9);

function isatty(fd) { return Number.isInteger(fd) && fd >= 0 && fd < 0x80000000 && H.terminal(fd) !== null; }
function terminal(fd) {
  if (!isatty(fd)) throw Object.assign(new Error('Not a TTY'), { code: 'ERR_TTY_INIT_FAILED' });
  return H.terminal(fd);
}
function getColorDepth(env = process.env) {
  return core.colors(env.FORCE_COLOR ?? 'unset', 'NO_COLOR' in env || !!env.NODE_DISABLE_COLORS,
                     env.TERM || '', env.COLORTERM || '');
}
function hasColors(count = 16, env) {
  if (typeof count === 'object' && count) { env = count; count = 16; }
  requireNumber('count', count);
  if (!Number.isInteger(count) || count < 2) invalid('count', count, true);
  return 2 ** getColorDepth(env) >= count;
}
function decorate(output) {
  [output.columns, output.rows] = terminal(output.fd);
  return Object.assign(output, { isTTY: true, getColorDepth, hasColors,
    getWindowSize() { return H.terminal(this.fd); },
    cursorTo(...args) { return R.builtins.readline.cursorTo(this, ...args); },
    moveCursor(...args) { return R.builtins.readline.moveCursor(this, ...args); },
    clearLine(...args) { return R.builtins.readline.clearLine(this, ...args); },
    clearScreenDown(...args) { return R.builtins.readline.clearScreenDown(this, ...args); }
  });
}
class ReadStream extends fs.ReadStream {
  constructor(fd, options) { terminal(fd); super(null, { ...options, fd, autoClose: false }); this.isTTY = true; }
}
class WriteStream extends fs.WriteStream {
  constructor(fd) { terminal(fd); super(null, { fd, autoClose: false }); decorate(this); }
}
for (const output of [process.stdout, process.stderr]) if (isatty(output.fd)) decorate(output);
R.builtins.tty = { isatty, ReadStream, WriteStream };

// A feature query for the actual engine. Its heap statistics are obtained
// via JS_ComputeMemoryUsage. It has no V8 startup snapshot builder.
R.builtins.v8 = {
  startupSnapshot: {
    isBuildingSnapshot: () => false,
    addSerializeCallback: () => R.unsupported('v8.startupSnapshot.addSerializeCallback'),
    addDeserializeCallback: () => R.unsupported('v8.startupSnapshot.addDeserializeCallback'),
    setDeserializeMainFunction: () => R.unsupported('v8.startupSnapshot.setDeserializeMainFunction')
  },
  getHeapStatistics() {
    const heap = H.heap();
    return { total_heap_size: heap.allocated, used_heap_size: heap.used, external_memory: heap.binary };
  }
};
const entries = [];
const markStart = (input, fallback) => {
  if (input === undefined) return fallback;
  if (typeof input === 'number') return input;
  const found = entries.findLast(e => e.entryType === 'mark' && e.name === String(input));
  if (!found) throw new DOMException('The mark has not been set', 'SyntaxError');
  return found.startTime;
};
function timing(name, entryType, startTime, duration, detail) {
  const item = { name: String(name), entryType, startTime, duration, detail: detail ?? null };
  Object.defineProperty(item, 'toJSON', { value() { return { ...this }; } });
  entries.push(item);
  return item;
}
function clear(type, name) {
  for (let i = entries.length-1; i >= 0; i--)
    if (entries[i].entryType === type && (name === undefined || entries[i].name === name)) entries.splice(i, 1);
}
Object.assign(performance, {
  mark(name, opts = {}) { return timing(name, 'mark', opts.startTime ?? performance.now(), 0, opts.detail); },
  measure(name, start, end) {
    const opts = typeof start === 'object' && start ? start : { start, end };
    const right = markStart(opts.end, performance.now());
    const left = markStart(opts.start, opts.duration === undefined ? 0 : right - opts.duration);
    return timing(name, 'measure', left, opts.duration ?? right - left, opts.detail);
  },
  clearMarks: name => clear('mark', name), clearMeasures: name => clear('measure', name),
  getEntries: () => entries.slice().sort((a,b)=>a.startTime-b.startTime),
  getEntriesByName: (name, type) => performance.getEntries().filter(e => e.name === name && (!type || e.entryType === type)),
  getEntriesByType: type => performance.getEntries().filter(e => e.entryType === type)
});
R.builtins.perf_hooks = { performance };
const channels = new Map();
class Channel {
  constructor(name) {
    if (typeof name !== 'string' && typeof name !== 'symbol') invalid('name', name);
    this.name = name;
    this.subscribers = [];
    this.stores = new Map();
  }
  get hasSubscribers() { return this.subscribers.length !== 0 || this.stores.size !== 0; }
  subscribe(fn) { if (typeof fn !== 'function') invalid('subscription', fn); this.subscribers.push(fn); }
  unsubscribe(fn) {
    const index = this.subscribers.indexOf(fn);
    if (index < 0) return false;
    this.subscribers.splice(index, 1);
    return true;
  }
  publish(data) {
    for (const cb of this.subscribers.slice()) {
      try { cb(data, this.name); } catch (e) { process.nextTick(() => { throw e; }); }
    }
  }
  bindStore(store, transform = value => value) { this.stores.set(store, transform); }
  unbindStore(store) { return this.stores.delete(store); }
  runStores(data, fn, self, ...args) {
    let run = () => { this.publish(data); return fn.apply(self, args); };
    for (const [store, transform] of this.stores) {
      const inner = run;
      run = () => store.run(transform(data), inner);
    }
    return run();
  }
}
function channel(name) {
  if (!channels.has(name)) channels.set(name, new Channel(name));
  return channels.get(name);
}
R.builtins.diagnostics_channel = {
  Channel, channel, hasSubscribers: name => channel(name).hasSubscribers,
  subscribe: (name, fn) => channel(name).subscribe(fn),
  unsubscribe: (name, fn) => channel(name).unsubscribe(fn)
};
const cluster = R.builtins.cluster = new EventEmitter();
Object.assign(cluster, {
  isPrimary: !process.env.NODE_UNIQUE_ID, isMaster: !process.env.NODE_UNIQUE_ID,
  isWorker: !!process.env.NODE_UNIQUE_ID, settings: {}, workers: Object.create(null),
  SCHED_NONE: 1, SCHED_RR: 2, schedulingPolicy: process.env.NODE_CLUSTER_SCHED_POLICY === 'none' ? 1 : 2,
  setupPrimary(settings = {}) {
    this.settings = { args: process.argv.slice(2), exec: process.argv[1], execArgv: process.execArgv,
                      silent: false, ...this.settings, ...settings };
    process.nextTick(() => this.emit('setup', this.settings));
  },
  fork() { R.unsupported('cluster.fork'); }
});
cluster.setupMaster = cluster.setupPrimary;
