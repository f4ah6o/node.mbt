// Only flags supported by this runtime may be supplied by the environment.
// The parser never expands variables or launches a command interpreter.
// The enabled and disabled forms name one setting. Keep the accepted CLI and
// environment spellings together so precedence follows the order of parsing.
const switches = new Map();
for (const [name, property, initial = true] of [
  ['experimental-global-navigator', 'navigatorEnabled'],
  ['experimental-detect-module', 'detectModule'],
  ['experimental-sqlite', 'sqliteEnabled'],
  ['experimental-vm-modules', 'vmModules', false],
  ['experimental-web-worker', 'webWorkerEnabled', false],
  ['experimental-import-text', 'importText', false],
  ['experimental-import-meta-resolve', 'allowResolveParent', false],
  ['entry-url', 'entryURL', false],
  ['trace-exit', 'traceExit', false],
  ['extra-info-on-fatal-exception', 'extraFatalInfo'],
  ['experimental-print-required-tla', 'printRequiredTLA', false],
  ['async-context-frame', 'asyncContextFrame'],
  ['global-search-paths', 'globalSearchPaths'],
  ['preserve-symlinks', 'preserveSymlinks', false],
  ['preserve-symlinks-main', 'preserveSymlinksMain', false],
]) {
  R[property] = initial;
  switches.set('--' + name, property);
  switches.set('--no-' + name, property);
}
R.featureSwitches = switches;
const unary = [
  '--zero-fill-buffers','--no-zero-fill-buffers',
  '--network-family-autoselection','--enable-network-family-autoselection',
  '--no-network-family-autoselection',
  '--trace-sync-io','--no-trace-sync-io',
  '--trace-warnings','--no-trace-warnings','--trace-deprecation','--no-trace-deprecation',
  '--no-warnings','--warnings','--throw-deprecation','--no-throw-deprecation','--no-deprecation','--deprecation','--pending-deprecation',
  '--no-pending-deprecation','--no-addons','--addons','--no-node-snapshot',
  '--experimental-vfs','--no-experimental-vfs',
  '--webstorage','--no-webstorage','--experimental-eventsource','--no-experimental-eventsource',
  '--experimental-websocket','--no-experimental-websocket','--experimental-stream-iter',
  ...switches.keys(),
  '--strip-types','--no-strip-types','--experimental-strip-types','--no-experimental-strip-types',
  '--experimental-strip-private-modules','--no-experimental-strip-private-modules',
  '--require-module','--no-require-module','--experimental-require-module',
  '--no-experimental-require-module','--expose-gc','--jitless',
  '--enable-source-maps','--no-enable-source-maps','--test-only','--test-forbid-only',
  '--trace-events-enabled',
  '--no-test-forbid-only','--test-randomize','--no-test-randomize'
];
const valued = new Set([
  '--title','--stack-trace-limit','--trace-require-module','--experimental-package-map',
  '--require','-r','--import','--loader','--experimental-loader','--conditions','-C','--input-type','--localstorage-file',
  '--max-old-space-size','--disable-warning','--redirect-warnings','--test-isolation','--test-random-seed',
  '--test-reporter','--test-reporter-destination','--test-name-pattern','--test-skip-pattern',
  '--dns-result-order','--network-family-autoselection-attempt-timeout','--unhandled-rejections',
  '--trace-event-categories','--trace-event-file-pattern',
  '--test-global-setup','--test-shard','--test-rerun-failures'
]);
R.optionTakesValue = (key, next) => valued.has(key.replaceAll('_', '-')) ||
  ['--vfs-load', '--vfs_load', '-e', '--eval', '-pe', '-ep'].includes(key) ||
  (['--print', '-p'].includes(key) && next && !next.startsWith('-'));
const permitted = new Set([...unary,...valued]);
const aliases = new Set([...permitted].map(key => key.replace(/^-+/, '')));
class NodeEnvironmentFlagsSet extends Set {
  constructor() {
    super();
    for (const key of permitted) Set.prototype.add.call(this, key);
    Object.freeze(this);
  }
  add() { return this; }
  clear() {}
  delete() { return false; }
  has(value) {
    if (typeof value !== 'string') return false;
    const name = value.replaceAll('_', '-');
    return name.startsWith('-') ? permitted.has(name.split('=', 1)[0]) : aliases.has(name);
  }
}
process.allowedNodeEnvironmentFlags = new NodeEnvironmentFlagsSet();
R.warningFilter = new Set();
R.requireModule = true;
R.traceRequireModule = '';
function rejectEnvironmentOption(message) {
  process.stderr.write(process.argv0 + ': ' + message + '\n');
  process.exit(9);
}
R.environmentOptions = (value = process.env.NODE_OPTIONS, reject = rejectEnvironmentOption,
                        allowTitle = true) => {
  if (!value) return [];
  const flags = Array.from(R.parseOptions(value, reason => {
    reject('invalid value for NODE_OPTIONS (' + reason + ')');
  }));
  let traceRequire;
  for (let i = 0; i < flags.length; ++i) {
    const raw = flags[i].split('=', 1)[0];
    const key = raw.replaceAll('_', '-');
    if (key === '--title' && !allowTitle)
      reject(key + (flags[i].includes('=') ? '=' : '') + ' is not allowed in NODE_OPTIONS');
    if (key === '--no-trace-require-module' || key === '--no-experimental-package-map')
      reject(key + ' is an invalid negation because it is not a boolean option');
    if (key === '--title' || key === '--stack-trace-limit' ||
        key === '--trace-require-module' || key === '--experimental-package-map') {
      const inline = flags[i].includes('=');
      if (inline ? flags[i] === raw + '=' : !flags[i + 1] || flags[i + 1].startsWith('-')) {
        reject(key + (inline ? '=' : '') + ' requires an argument');
      }
    }
    if (key === '--trace-require-module')
      traceRequire = flags[i].includes('=') ? flags[i].slice(raw.length + 1) : flags[i + 1];
    if (!permitted.has(key)) {
      const option = key.startsWith('-') ? key + (flags[i].includes('=') ? '=' : '') : 'input';
      reject(option + ' is not allowed in NODE_OPTIONS');
    }
    flags[i] = key + flags[i].slice(raw.length);
    // The spelling determines polarity even with text after an equals sign.
    if (switches.has(key) || key === '--trace-sync-io' || key === '--no-trace-sync-io')
      flags[i] = key;
    else if (valued.has(key)) {
      if (!flags[i].includes('=') && ++i >= flags.length) reject(key + ' requires an argument');
    } else if (flags[i].includes('=')) reject(key + ' does not take an argument');
  }
  // NODE_OPTIONS and the command line are two separate parsing passes.
  if (traceRequire !== undefined && traceRequire !== 'all' && traceRequire !== 'no-node-modules')
    reject('invalid value for --trace-require-module');
  return flags;
};

// Capture parsed values before executing any preload. The public process
// fields and the arrays returned from internal/options are mutable, but
// refreshOptions() restores the original startup values.
R.internalOptions = ({ conditions, preloads, imports, loaders, inputType, invocation, vfsLoad, isolation }) => {
  const startup = {
    ...invocation,
    conditions, require: preloads, import: imports, 'experimental-loader': loaders,
    'input-type': inputType ?? '',
    'test-isolation': isolation ?? 'process',
    'experimental-vfs': !!R.builtins.vfs,
    'vfs-load': vfsLoad ?? '',
    'title': R.startupTitle ?? '',
    'stack-trace-limit': R.stackTraceLimit ?? 10,
    'unhandled-rejections': R.rejectionMode ?? '',
    'expose-internals': R.exposeInternals,
    'strip-types': !!R.stripTypes,
    'experimental-strip-private-modules': !!R.stripPrivate,
    'require-module': R.requireModule,
    'trace-require-module': R.traceRequireModule,
    'experimental-package-map': R.packageMapPath ?? '',
    'experimental-require-module': R.requireModule,
    'warnings': !R.noWarnings,
    'throw-deprecation': !!process.throwDeprecation,
    'redirect-warnings': R.redirectWarnings ?? '',
    'disable-warning': [...R.warningFilter],
    'trace-warnings': !!process.traceProcessWarnings,
    'trace-sync-io': !!R.enableSyncIOTrace,
    'trace-deprecation': !!process.traceDeprecation,
    'deprecation': !process.noDeprecation,
    'pending-deprecation': !!R.pendingDeprecation,
    'enable-source-maps': !!process.sourceMapsEnabled,
    'addons': !R.noAddons,
    'zero-fill-buffers': !!R.zeroFillBuffers,
    'experimental-websocket': R.webSocketEnabled !== false,
    'experimental-eventsource': !!R.eventSourceEnabled,
  };
  for (const [key, property] of switches) {
    if (!key.startsWith('--no-')) startup[key.slice(2)] = R[property];
  }
  let values;
  function refreshOptions() {
    values = Object.create(null);
    for (const [name, value] of Object.entries(startup)) {
      values['--' + name] = Array.isArray(value) ? value.slice() : value;
      if (typeof value === 'boolean') values['--no-' + name] = !value;
    }
  }
  function getOptionValue(key) {
    if (key === '[vfs_load_set]') return vfsLoad !== undefined && !R.workerExecArgv;
    return values[key];
  }
  refreshOptions();
  return { getOptionValue, refreshOptions };
};
