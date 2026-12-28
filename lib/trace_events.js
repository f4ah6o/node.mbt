// The MoonBit registry keeps ownership independent of the lifetime of this
// writer. Attach below async_hooks and fs so each native operation is counted
// once and the writer's own I/O never produces trace events.
const core = R.traceCore;
const nativeSync = H.fsSync;
const nativeAsync = H.fsAsync;
const stringify = JSON.stringify;
const main = !H.threadId;
const enabledTracers = new Set();
const customInspect = Symbol.for('nodejs.util.inspect.custom');
const fsSync = 'node,node.fs,node.fs.sync';
const dirSync = 'node,node.fs_dir,node.fs_dir.sync';
const fsAsync = 'node,node.fs,node.fs.async';
const dirAsync = 'node,node.fs_dir,node.fs_dir.async';
const consoleGroup = 'node,node.console';
const hooksGroup = 'node,node.async_hooks';
let pattern = 'node_trace.${rotation}.log';
let output, failure, closed = false;
let pending = '', first = true, rotation = 0, eventCount = 0;
let hook, gcObserver, fsID = 0;
let fileSync = false, fileAsync = false, directorySync = false, directoryAsync = false;
const pid = process.pid;
const pidText = String(pid);
const hex = value => '0x' + value.toString(16);
function writeChunk() {
  const bytes = Buffer.from(pending);
  pending = '';
  for (let at = 0; at < bytes.length;) {
    const count = nativeSync('write', output, bytes.subarray(at), -1);
    if (count <= 0) throw new Error('Incomplete trace write');
    at += count;
  }
}
function closeOutput() {
  if (output === undefined) return;
  try {
    pending += ']}';
    writeChunk();
  } finally {
    const fd = output;
    output = undefined;
    nativeSync('close', fd);
  }
}
function openOutput() {
  const { O_WRONLY, O_CREAT, O_TRUNC } = H.fsConstants;
  const file = core.file(pattern, pidText, String(++rotation));
  output = nativeSync('open', file, O_WRONLY | O_CREAT | O_TRUNC, 0o600);
  pending = '{"traceEvents":[';
  first = true;
  eventCount = 0;
  const metadata = (name, args) => event('__metadata', name, 'M', undefined, args);
  metadata('thread_name', { name: 'JavaScriptMainThread' });
  metadata('process_name', { name: process.title });
  metadata('version', { node: process.versions.node });
  metadata('node', { process: {
    versions: { ...process.versions }, platform: process.platform, arch: process.arch,
    release: { name: process.release.name },
  } });
}
function threadTime() {
  const cpu = H.threadCpuUsage();
  return typeof cpu === 'number' ? 0 : cpu.user + cpu.system;
}
function event(cat, name, ph, id, args = {}, ts = Math.round(H.now() * 1000), dur = 0,
               tts = threadTime(), tdur = 0) {
  if (closed || failure || output === undefined) return;
  try {
    // A filename without a rotation placeholder always refers to one file.
    if (eventCount >= (1 << 19) && pattern.includes('${rotation}')) {
      closeOutput();
      openOutput();
    }
    const item = { pid, tid: pid, ts, tts, ph, cat, name, dur, tdur, id, args };
    pending += (first ? '' : ',') + stringify(item);
    first = false;
    eventCount++;
    if (pending.length >= 65536) writeChunk();
  } catch (error) {
    // Do not throw from an async_hooks callback or interrupt user file I/O.
    failure = error;
  }
}

function resultCode(op, error, value) {
  if (error) return error.errno ?? -1;
  if (op === 'read') return value.byteLength;
  if (op === 'write') return value;
  if (op === 'open' || op === 'mkstemp')
    return typeof value === 'number' ? value : value?.fd;
  if (op === 'scandir') return value.length / 2;
  if (op === 'readdir') return value.length;
  return 0;
}
if (main && nativeSync) H.fsSync = function (op, ...args) {
  if (!fileSync && !directorySync) return nativeSync(op, ...args);
  const dir = core.directory(op);
  if (!(dir ? directorySync : fileSync) || op === 'retryDelay') return nativeSync(op, ...args);
  if (dir) {
    const ts = Math.round(H.now() * 1000);
    const tts = threadTime();
    try { return nativeSync(op, ...args); }
    finally {
      event(dirSync, core.syncName(op), 'X', undefined, {}, ts,
        Math.round(H.now() * 1000) - ts, tts, threadTime() - tts);
    }
  }
  const name = core.syncName(op === 'readdirRecursive' ? 'scandir' : op);
  event(fsSync, name, 'B');
  try { return nativeSync(op, ...args); }
  finally { event(fsSync, name, 'E'); }
};
if (main && nativeAsync) H.fsAsync = function (op, callback, ...args) {
  if (!fileAsync && !directoryAsync) return nativeAsync(op, callback, ...args);
  const dir = core.directory(op);
  if (!(dir ? directoryAsync : fileAsync)) return nativeAsync(op, callback, ...args);
  const cat = dir ? dirAsync : fsAsync;
  const id = hex(++fsID);
  // A whole-file job has one lifetime. It reports the operation, with
  // neither a descriptor nor an individual syscall result on completion.
  const name = core.asyncName(op === 'readdirRecursive' ? 'scandir' : op);
  const wholeFile = op === 'readFileJob' || op === 'writeFileJob';
  event(cat, name, 'b', id);
  let finished = false;
  function done(error, value) {
    if (finished || !(dir ? directoryAsync : fileAsync)) return;
    finished = true;
    event(cat, name, 'e', id, wholeFile ? {} : { result: resultCode(op, error, value) });
  }
  try {
    return nativeAsync(op, function (...values) {
      done(...values);
      return Reflect.apply(callback, this, values);
    }, ...args);
  } catch (error) {
    done(error);
    throw error;
  }
};
function toggleHooks(active) {
  if (active && !hook) {
    const api = R.builtins.async_hooks;
    function callback(id, phase) {
      const name = core.lookup(id, false);
      if (name) event(hooksGroup, name, phase, hex(id));
    }
    hook = api.createHook({
      init(id, type, triggerAsyncId) {
        core.init(id, type);
        event(hooksGroup, type, 'b', hex(id), {
          data: { triggerAsyncId, executionAsyncId: api.executionAsyncId() },
        });
      },
      before(id) { callback(id, 'B'); },
      after(id) { callback(id, 'E'); },
      destroy(id) {
        const name = core.lookup(id, true);
        if (!name) return;
        event(hooksGroup, name, 'e', hex(id));
      },
    });
    hook.enable();
  } else if (!active && hook) {
    hook.disable();
    hook = undefined;
    core.reset();
  }
}
function consoleEvent(type, label, phase, count) {
  const tally = type === 'count';
  event(consoleGroup, type + '::' + label, tally ? 'C' : phase, '0x0',
    tally ? { data: count } : {});
}
// Explicit engine categories expose real QuickJS GC and user timing without
// presenting QuickJS events as V8 data. Detail objects can contain user data.
function performanceEvent(entry) {
  if (entry.entryType !== 'mark' && entry.entryType !== 'measure' && entry.entryType !== 'function') return;
  timedEvent('node.mbt.perf', entry.name, entry, { type: entry.entryType });
}
function timedEvent(cat, name, entry, args) {
  const start = Math.round((entry.startTime + R.timeOrigin) * 1000);
  event(cat, name, 'X', undefined, args, start, Math.round(entry.duration * 1000));
}
function gcEvents(entries) {
  for (const entry of entries) timedEvent('quickjs.gc', 'JS_RunGC', entry, entry.detail);
}
function toggleGC(active) {
  if (active && !gcObserver) {
    gcObserver = new R.builtins.perf_hooks.PerformanceObserver(list => gcEvents(list.getEntries()));
    gcObserver.observe({ type: 'gc' });
  } else if (!active && gcObserver) {
    gcEvents(gcObserver.takeRecords());
    gcObserver.disconnect();
    gcObserver = undefined;
  }
}
function refresh() {
  if (closed || !main) return;
  if (output === undefined && core.list()) openOutput();
  fileSync = core.active(fsSync);
  fileAsync = core.active(fsAsync);
  directorySync = core.active(dirSync);
  directoryAsync = core.active(dirAsync);
  R.traceConsole = core.active(consoleGroup) ? consoleEvent : undefined;
  R.tracePerformance = core.active('node.mbt.perf') ? performanceEvent : undefined;
  toggleHooks(core.active(hooksGroup));
  toggleGC(core.active('quickjs.gc'));
}
function change(names, active) {
  for (const name of names) core.change(name, active);
  try { refresh(); }
  catch (error) {
    for (const name of names) core.change(name, !active);
    throw error;
  }
}
class Tracing {
  #enabled = false;
  #categories;
  #selection;
  constructor(categories) {
    this.#categories = categories;
    this.#selection = new Set(categories);
  }
  enable() {
    if (this.#enabled) return;
    change(this.#selection, true);
    this.#enabled = true;
    enabledTracers.add(this);
    if (enabledTracers.size > 10) {
      process.emitWarning('Possible trace_events memory leak detected. There are more than 10 enabled Tracing objects.');
    }
  }
  disable() {
    if (!this.#enabled) return;
    change(this.#selection, false);
    this.#enabled = false;
    enabledTracers.delete(this);
  }
  get enabled() { return this.#enabled; }
  get categories() { return this.#categories.join(','); }
  [customInspect](depth) {
    if (typeof depth === 'number' && depth < 0) return this;
    return 'Tracing ' + R.builtins.util.inspect({ enabled: this.enabled, categories: this.categories });
  }
}
function createTracing(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw R.invalidArgType('options', 'object', options);
  const { categories } = options;
  if (!Array.isArray(categories))
    throw R.codedError(new TypeError('The "options.categories" property must be an instance of Array. Received ' +
      R.received(categories)), 'ERR_INVALID_ARG_TYPE');
  if (categories.length === 0) throw R.codedError(
    new TypeError('At least one category is required'), 'ERR_TRACE_EVENTS_CATEGORY_REQUIRED');
  for (let i = 0; i < categories.length; i++) {
    if (typeof categories[i] !== 'string')
      throw R.invalidArgType('options.categories[' + i + ']', 'string', categories[i]);
  }
  return new Tracing(categories);
}
function getEnabledCategories() { return core.list() || undefined; }
const api = { createTracing, getEnabledCategories };
Object.defineProperty(R.builtins, 'trace_events', {
  enumerable: true,
  get() {
    if (!main) throw R.codedError(new Error('Trace events are unavailable'), 'ERR_TRACE_EVENTS_UNAVAILABLE');
    return api;
  },
});
R.installTracing = (enabled, categories, filePattern) => {
  if (!main) return;
  if (filePattern) pattern = filePattern;
  if (enabled || categories) change(new Set((categories || 'node,node.async_hooks,v8').split(',')), true);
};
R.flushTraces = () => {
  if (closed || output === undefined) return;
  toggleHooks(false);
  toggleGC(false);
  closed = true;
  closeOutput();
  if (failure) throw failure;
};
