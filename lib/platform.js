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
R.builtins.constants = Object.assign({}, fs.constants, errno, signals, os.constants.dlopen);
const osFunctions = ['tmpdir','homedir','hostname','uptime','totalmem','freemem','type','release',
  'platform','arch','endianness','machine','version','availableParallelism'];
for (const name of osFunctions) os[name][Symbol.toPrimitive] = () => os[name]();

const memoryUsage = () => {
  const info = H.heap();
  return { rss: H.resident(), heapTotal: info.allocated, heapUsed: info.used,
           external: info.binary, arrayBuffers: info.binary };
};
memoryUsage.rss = H.resident;

// Validate the caller's sample before taking the current one. A sample may
// contain fractional microseconds or be ahead of the current counters.
function processUsage(previous, read) {
  if (previous) {
    for (const key of ['user', 'system']) {
      const value = previous[key];
      if (typeof value === 'number' && R.cpuCore.valid(value)) continue;
      if (key === 'user' && (typeof previous !== 'object' || Array.isArray(previous)))
        throw R.invalidArgType('prevValue', 'object', previous);
      const name = 'prevValue.' + key;
      if (typeof previous[key] !== 'number') throw R.invalidArgType(name, 'number', previous[key]);
      throw R.codedError(new RangeError("The property '" + name + "' is invalid. Received " +
        previous[key]), 'ERR_INVALID_ARG_VALUE');
    }
  }
  const current = read();
  if (typeof current === 'number')
    throw Object.assign(new Error('Unable to read thread CPU usage'), { code: 'ERR_OPERATION_FAILED', errno: current });
  if (!previous) return current;
  return R.cpuCore.delta(current.user, current.system, previous.user, previous.system);
}
function readCpu() {
  const info = H.resourceUsage();
  return { user: info.userCPUTime, system: info.systemCPUTime };
}
Object.assign(process, {
  config: Object.freeze({ target_defaults: Object.freeze({ default_configuration: 'Release' }),
    variables: Object.freeze({
      node_without_node_options: false, node_builtin_shareable_builtins: Object.freeze([]),
      host_arch: process.arch, target_arch: process.arch, node_shared: false, node_use_amaro: typeof H.amaro === "function",
      node_use_openssl: !!H.opensslVersion, node_module_version: undefined,
      v8_enable_i18n_support: H.icuVersion ? 1 : 0, v8_enable_sandbox: 0,
      v8_enable_temporal_support: typeof globalThis.Temporal === 'object' ? 1 : 0
    }) }),
  features: Object.freeze({ debug: false, uv: true, inspector: false, ipv6: true,
    tls: !!H.opensslVersion, tls_alpn: !!H.opensslVersion, tls_sni: !!H.opensslVersion,
    tls_ocsp: false, openssl_is_boringssl: false,
    get dtls() { return false; }, get quic() { return false; },
    get typescript() { return R.stripTypes ? 'strip' : false; },
    get require_module() { return R.requireModule !== false; }, cached_builtins: false }),
  memoryUsage, resourceUsage: H.resourceUsage, constrainedMemory: number(3), availableMemory: number(4),
  getuid: number(5), getgid: number(6), geteuid: number(7), getegid: number(8),
  cpuUsage(previous) { return processUsage(previous, readCpu); },
  threadCpuUsage(previous) { return processUsage(previous, H.threadCpuUsage); },
  chdir(dir) {
    if (H.threadId) throw Object.assign(new Error('chdir is not supported in workers'), {code:'ERR_WORKER_UNSUPPORTED_OPERATION'});
    if (typeof dir !== 'string') throw R.invalidArgType('directory', 'string', dir);
    try { H.chdir(dir); }
    catch (error) {
      // Report both endpoints for a failed directory change. Preserve the
      // original error even if the current directory was already unlinked.
      let from;
      try { from = H.cwd(); } catch { throw error; }
      error.path = from;
      error.dest = dir;
      error.message = error.message.split(", chdir '", 1)[0] + ", chdir '" + from + "' -> '" + dir + "'";
      throw error;
    }
  },
  umask(mask) {
    if (mask === undefined) return H.umask();
    if (H.threadId) throw Object.assign(new Error('Setting process.umask() is not supported in workers'), {code:'ERR_WORKER_UNSUPPORTED_OPERATION'});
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
let colorWarning = false;
function getColorDepth(env = process.env) {
  const disabled = ['NODE_DISABLE_COLORS', 'NO_COLOR'].filter(k => env[k] !== undefined && env[k] !== '');
  const force = env.FORCE_COLOR === undefined ? 'unset' : String(env.FORCE_COLOR);
  const depth = core.colors(force, !!disabled.length, env.TERM || '', env.COLORTERM || '');
  if (!colorWarning && disabled.length && depth > 1 && force !== 'unset') {
    colorWarning = true;
    process.emitWarning("The '" + disabled.join("' and '") +
      "' env is ignored due to the 'FORCE_COLOR' env being set.");
  }
  return depth;
}
R.getColorDepth = getColorDepth;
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
    const limit = core.heapLimit(os.totalmem(), heap.engineLimit, heap.addressLimit ?? 0, process.constrainedMemory());
    return { total_heap_size: heap.allocated, used_heap_size: heap.used, external_memory: heap.binary,
             heap_size_limit: limit, total_available_size: Math.max(0, limit - heap.allocated) };
  }
};
// Diagnostics stay in memory. Do not include the environment and network
// interfaces by default, even when the caller serializes the entire report.
process.report = {
  excludeEnv: true, excludeNetwork: true,
  getReport(error = new Error('JavaScript API')) {
    if (typeof error !== 'object' || !error) invalid('err', error);
    const now = new Date();
    const header = {
      reportVersion: 5, event: 'JavaScript API', trigger: 'GetReport', filename: null,
      dumpEventTime: now.toISOString(), dumpEventTimeStamp: String(now.getTime()),
      processId:process.pid, threadId:R.builtins.worker_threads?.threadId ?? 0,
      cwd:process.cwd(), nodejsVersion:process.version, componentVersions:{...process.versions},
      wordSize:64, arch:process.arch, platform:process.platform, release:{...process.release},
      osName:os.type(), osRelease:os.release(), osVersion:os.version(), osMachine:os.machine()
    };
    if (H.runtimeLibc) {
      header.glibcVersionRuntime = H.runtimeLibc;
      header.glibcVersionCompiler = H.compilerLibc;
    }
    if (!this.excludeNetwork) header.networkInterfaces = os.networkInterfaces();
    const heap = R.builtins.v8.getHeapStatistics();
    const usage = process.resourceUsage();
    const report = {
      header, sharedObjects:H.libraries(),
      javascriptStack:{message:String(error), stack:String(error.stack ?? '').split('\n').slice(1)},
      javascriptHeap:{totalMemory:heap.total_heap_size, usedMemory:heap.used_heap_size,
                      memoryLimit:heap.heap_size_limit, availableMemory:heap.total_available_size},
      resourceUsage:{rss:H.resident(), maxRss:usage.maxRSS * 1024,
        total_memory:os.totalmem(), free_memory:os.freemem(), available_memory:process.availableMemory(),
        userCpuSeconds:usage.userCPUTime / 1e6, kernelCpuSeconds:usage.systemCPUTime / 1e6}
    };
    if (!this.excludeEnv) report.environmentVariables = {...process.env};
    return report;
  },
  writeReport() { R.unsupported('process.report.writeReport'); }
};
