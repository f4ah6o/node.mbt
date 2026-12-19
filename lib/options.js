// Only flags supported by this runtime may be supplied by the environment.
// The parser never expands variables or launches a command interpreter.
const unary = [
  '--zero-fill-buffers','--no-zero-fill-buffers',
  '--network-family-autoselection','--enable-network-family-autoselection',
  '--no-network-family-autoselection',
  '--trace-warnings','--no-trace-warnings','--trace-deprecation','--no-trace-deprecation',
  '--no-warnings','--warnings','--no-deprecation','--deprecation','--pending-deprecation',
  '--no-pending-deprecation','--no-addons','--addons','--no-node-snapshot',
  '--webstorage','--no-webstorage','--experimental-eventsource','--no-experimental-eventsource',
  '--experimental-websocket','--no-experimental-websocket','--experimental-stream-iter',
  '--strip-types','--no-strip-types','--experimental-strip-types','--no-experimental-strip-types',
  '--experimental-strip-private-modules','--no-experimental-strip-private-modules',
  '--require-module','--no-require-module','--experimental-require-module',
  '--no-experimental-require-module','--expose-gc','--jitless',
  '--enable-source-maps','--no-enable-source-maps','--test-only','--test-forbid-only',
  '--trace-events-enabled',
  '--no-test-forbid-only','--test-randomize','--no-test-randomize'
];
const valued = new Set([
  '--require','-r','--import','--conditions','-C','--input-type','--localstorage-file',
  '--max-old-space-size','--disable-warning','--test-isolation','--test-random-seed',
  '--test-reporter','--test-reporter-destination','--test-name-pattern','--test-skip-pattern',
  '--dns-result-order','--network-family-autoselection-attempt-timeout','--unhandled-rejections',
  '--trace-event-categories','--trace-event-file-pattern',
  '--test-global-setup','--test-shard','--test-rerun-failures'
]);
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
function rejectEnvironmentOption(message) {
  process.stderr.write(process.execPath + ': ' + message + '\n');
  process.exit(9);
}
R.environmentOptions = (value = process.env.NODE_OPTIONS, reject = rejectEnvironmentOption) => {
  if (!value) return [];
  const flags = Array.from(R.parseOptions(value, reason => {
    reject('invalid value for NODE_OPTIONS (' + reason + ')');
  }));
  for (let i = 0; i < flags.length; ++i) {
    const raw = flags[i].split('=', 1)[0];
    const key = raw.replaceAll('_', '-');
    if (!permitted.has(key)) reject((key.startsWith('-') ? key : 'input') + ' is not allowed in NODE_OPTIONS');
    flags[i] = key + flags[i].slice(raw.length);
    if (valued.has(key)) {
      if (!flags[i].includes('=') && ++i >= flags.length) reject(key + ' requires an argument');
    } else if (flags[i].includes('=')) reject(key + ' does not take an argument');
  }
  return flags;
};
