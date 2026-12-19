// MoonBit owns timeline ordering, mark lookup and resource-buffer overflow.
// Preserve the identity of entries and observer callbacks in this JS context.
const clock = globalThis.performance;
const core = R.webCore.timing;
const entryState = new WeakMap();
const observerState = new WeakMap();
const lists = new WeakMap();
const internal = Symbol();
const customInspect = Symbol.for('nodejs.util.inspect.custom');
const resourceFull = 'resourcetimingbufferfull';
const types = Object.freeze(['dns', 'function', 'gc', 'http', 'http2', 'mark', 'measure', 'net', 'resource']);
const observers = new Set();
const now = clock.now;
function problem(code, text) { throw Object.assign(new TypeError(text), { code }); }
function check(key) {
  if (key !== internal) problem('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
}
function required(args, name = 'name') {
  if (!args.length) problem('ERR_MISSING_ARGS', 'The "' + name + '" argument must be specified');
}
function string(value) {
  if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
  return String(value);
}
function state(map, receiver) {
  return map.get(receiver) ?? problem('ERR_INVALID_THIS', 'Illegal invocation');
}
function timestamp(value) {
  if (typeof value !== 'number') problem('ERR_INVALID_ARG_TYPE', 'Expected a numeric timestamp');
  if (value < 0) problem('ERR_PERFORMANCE_INVALID_TIMESTAMP', value + ' is not a valid timestamp');
  return value;
}
function detail(value) { return value == null ? null : structuredClone(value); }

class PerformanceEntry {
  constructor(key = undefined, data) {
    check(key);
    entryState.set(this, data);
  }
  toJSON() { return { ...state(entryState, this) }; }
  [customInspect](depth, opts, inspect) {
    return this.constructor.name + ' ' + inspect(this.toJSON(), { ...opts, depth });
  }
}
class PerformanceMark extends PerformanceEntry {
  constructor(name, options = undefined) {
    required(arguments);
    const start = options?.startTime;
    super(internal, { name: string(name), entryType: 'mark',
      startTime: start === undefined ? now() : timestamp(start), duration: 0, detail: detail(options?.detail) });
  }
}
class PerformanceMeasure extends PerformanceEntry {}
class PerformanceResourceTiming extends PerformanceEntry {
  toJSON() { return super.toJSON(); }
}
class PerformanceNodeEntry extends PerformanceEntry {
  get detail() { return state(entryState, this).detail; }
  toJSON() { return super.toJSON(); }
}
function getters(ctor, fields) {
  for (const field of fields) Object.defineProperty(ctor.prototype, field, {
    enumerable: true, configurable: true,
    get() {
      const data = state(entryState, this);
      if (ctor !== PerformanceEntry && !(this instanceof ctor)) problem('ERR_INVALID_THIS', 'Illegal invocation');
      return data[field];
    },
  });
}
getters(PerformanceEntry, ['name', 'entryType', 'startTime', 'duration']);
getters(PerformanceMark, ['detail']);
getters(PerformanceMeasure, ['detail']);
getters(PerformanceResourceTiming, [
  'name', 'startTime', 'duration', 'initiatorType', 'workerStart',
  'redirectStart', 'redirectEnd', 'fetchStart', 'domainLookupStart', 'domainLookupEnd',
  'connectStart', 'connectEnd', 'secureConnectionStart', 'nextHopProtocol', 'requestStart', 'finalResponseHeadersStart',
  'firstInterimResponseStart', 'responseStart', 'responseEnd', 'encodedBodySize',
  'decodedBodySize', 'transferSize', 'deliveryType', 'responseStatus', 'renderBlockingStatus', 'contentType', 'contentEncoding',
]);

function select(kind, name) {
  const entries = [];
  core.select(kind !== undefined, kind ?? '', name !== undefined, name ?? '', item => entries.push(item));
  return entries;
}
function clear(kind, name) { core.clear(kind, name !== undefined, name === undefined ? '' : string(name)); }
function enqueue(observer, items) {
  const slot = state(observerState, observer);
  slot.records.push(...items);
  if (slot.scheduled) return;
  slot.scheduled = true;
  setImmediate(() => {
    slot.scheduled = false;
    const records = observer.takeRecords();
    if (records.length) {
      const list = new PerformanceObserverEntryList(internal, records);
      slot.callback.call(observer, list, observer);
    }
  });
}
function publish(entry) {
  R.tracePerformance?.(entry);
  const { entryType, name, startTime } = state(entryState, entry);
  if (!(entry instanceof PerformanceNodeEntry) && core.add(entryType, name, startTime, entry)) {
    setImmediate(() => {
      try { timeline.dispatchEvent(new Event(resourceFull)); }
      finally { core.flush(); }
    });
  }
  for (const observer of observers) {
    if (observerState.get(observer).types.has(entryType)) enqueue(observer, [entry]);
  }
  return entry;
}

// Only operations that start while observed incur the cost of keeping
// request details. Native operation entries are delivered directly and
// never occupy the user timing timeline or its resource buffer.
R.startPerformanceEntry = function startPerformanceEntry(entryType, name, initial) {
  for (const observer of observers) {
    if (!observerState.get(observer).types.has(entryType)) continue;
    const startTime = now();
    let finished = false;
    return function stop(extra) {
      if (finished) return;
      finished = true;
      const duration = now() - startTime;
      const detail = { ...initial, ...extra };
      publish(new PerformanceNodeEntry(internal, { name, entryType, startTime, duration, detail }));
    };
  }
};

// Numeric constants are API values, not a claim about engine generations.
// QuickJS checks the entire object graph for cycles. Report those passes
// as major collections and mark only explicit global.gc() calls as forced.
const constants = {};
for (const [key, value] of Object.entries({
  MAJOR: 4, MINOR: 1, MINOR_MARK_SWEEP: 2, INCREMENTAL: 8, WEAKCB: 16,
  FLAGS_NO: 0, FLAGS_CONSTRUCT_RETAINED: 2, FLAGS_FORCED: 4,
  FLAGS_SYNCHRONOUS_PHANTOM_PROCESSING: 8, FLAGS_ALL_AVAILABLE_GARBAGE: 16,
  FLAGS_ALL_EXTERNAL_MEMORY: 32, FLAGS_SCHEDULE_IDLE: 64,
})) Object.defineProperty(constants, 'NODE_PERFORMANCE_GC_' + key, { value, enumerable: true });
let observingGC = false;
function syncGC() {
  let active = false;
  for (const observer of observers) {
    if (observerState.get(observer).types.has('gc')) { active = true; break; }
  }
  if (active === observingGC) return;
  H.observeGC(active ? deliverGC : null);
  observingGC = active;
}
function deliverGC(start, duration, forced) {
  const detail = {
    kind: constants.NODE_PERFORMANCE_GC_MAJOR,
    flags: forced ? constants.NODE_PERFORMANCE_GC_FLAGS_FORCED : constants.NODE_PERFORMANCE_GC_FLAGS_NO,
  };
  const startTime = start - R.timeOrigin;
  const entry = new PerformanceNodeEntry(internal,
    { name: 'gc', entryType: 'gc', startTime, duration, detail });
  for (const observer of observers) {
    const slot = observerState.get(observer);
    // An observer installed after collection must not see queued history.
    if (slot.types.has('gc') && startTime >= slot.gcStart) enqueue(observer, [entry]);
  }
}

class PerformanceObserverEntryList {
  constructor(key = undefined, records) {
    check(key);
    lists.set(this, records.sort((a, b) => a.startTime - b.startTime));
  }
  getEntries() { return state(lists, this).slice(); }
  getEntriesByType(type) {
    required(arguments, 'type');
    type = string(type);
    return state(lists, this).filter(entry => entry.entryType === type);
  }
  getEntriesByName(name, type = undefined) {
    required(arguments);
    name = string(name);
    if (type !== undefined) type = string(type);
    return state(lists, this).filter(entry => entry.name === name && (type === undefined || type === entry.entryType));
  }
}
class PerformanceObserver {
  constructor(callback) {
    if (typeof callback !== 'function') problem('ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function');
    observerState.set(this, { callback, types: new Set(), records: [], scheduled: false });
  }
  static get supportedEntryTypes() { return types; }
  observe(options = undefined) {
    const slot = state(observerState, this);
    if (!options || typeof options !== 'object') problem('ERR_INVALID_ARG_TYPE', 'Expected observer options');
    const { type, entryTypes, buffered } = options;
    const hadGC = slot.types.has('gc');
    if (type === undefined && entryTypes === undefined)
      problem('ERR_MISSING_ARGS', 'Either "entryTypes" or "type" must be provided');
    if (type !== undefined && entryTypes !== undefined)
      problem('ERR_INVALID_ARG_VALUE', 'Only one of type or entryTypes can be supplied');
    const mode = type === undefined ? 'multiple' : 'single';
    if (slot.mode && slot.mode !== mode)
      throw new DOMException('The observer is already configured for a different mode.', 'InvalidModificationError');
    slot.mode = mode;
    if (mode === 'multiple') {
      if (!Array.isArray(entryTypes)) problem('ERR_INVALID_ARG_TYPE', 'Expected an array of entry types');
      slot.types = new Set(entryTypes.filter(item => types.includes(item)));
    } else if (types.includes(type)) {
      slot.types.add(type);
      if (buffered) enqueue(this, select(type));
    }
    if (slot.types.size) {
      observers.add(this);
      const hasGC = slot.types.has('gc');
      if (hasGC && !hadGC) slot.gcStart = now();
      if (hasGC !== hadGC) syncGC();
    } else this.disconnect();
  }
  disconnect() {
    const slot = state(observerState, this);
    slot.mode = undefined;
    const hadGC = slot.types.has('gc');
    slot.types.clear();
    slot.records.length = 0;
    observers.delete(this);
    if (hadGC) syncGC();
  }
  takeRecords() { return state(observerState, this).records.splice(0); }
}

function eventLoopUtilization(first, second) {
  return R.eventLoopUtilization(undefined, first, second);
}
// Preserve Node's public milestone names. The underlying engine here is
// QuickJS, so v8Start measures the start of JS_NewRuntime in native/host.c.
const milestones = {
  nodeStart: () => 0,
  v8Start: () => H.engineStart - R.timeOrigin,
  environment: () => H.contextStart - R.timeOrigin,
  loopStart() {
    const start = R.loopStart();
    return start < 0 ? -1 : start - R.timeOrigin;
  },
  loopExit: () => R.loopExit ?? -1,
  bootstrapComplete: () => H.bootstrapComplete - R.timeOrigin,
};
class PerformanceNodeTiming extends PerformanceEntry {
  constructor() {
    const data = { name: 'node', entryType: 'node', startTime: 0 };
    super(internal, data);
    for (const [key, value] of Object.entries(data))
      Object.defineProperty(this, key, { value, enumerable: true, configurable: true });
    const fields = { duration: now, ...milestones, idleTime: () => eventLoopUtilization().idle,
      uvMetricsInfo: () => H.uvMetricsInfo(), uvMetricsInfoBigInt: () => H.uvMetricsInfo(true) };
    for (const [key, get] of Object.entries(fields)) {
      Object.defineProperty(this, key, { get, enumerable: key !== 'uvMetricsInfoBigInt', configurable: true });
      if (key === 'duration') Object.defineProperty(data, key, { get, enumerable: true });
    }
  }
  toJSON() {
    const { name, entryType, startTime, duration, nodeStart, v8Start, bootstrapComplete,
      environment, loopStart, loopExit, idleTime } = this;
    return { name, entryType, startTime, duration, nodeStart, v8Start, bootstrapComplete,
      environment, loopStart, loopExit, idleTime };
  }
}
const nodeTiming = new PerformanceNodeTiming();
function resolveTime(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value === 'number') return timestamp(value);
  const key = string(value);
  if (Object.hasOwn(milestones, key)) return nodeTiming[key];
  const mark = core.lastMark(key);
  if (mark < 0) throw new DOMException('The "' + key + '" performance mark has not been set', 'SyntaxError');
  return mark;
}
function measure(name, start, end) {
  const options = typeof start === 'object' && start !== null;
  const opts = options ? start : { start, end };
  const duration = opts.duration === undefined ? undefined : timestamp(opts.duration);
  if (options && (end !== undefined || (duration !== undefined && (opts.start === undefined) === (opts.end === undefined))))
    problem('ERR_PERFORMANCE_MEASURE_INVALID_OPTIONS', 'Invalid performance.measure() options');
  const right = resolveTime(opts.end, now());
  const left = resolveTime(opts.start, duration === undefined ? 0 : right - duration);
  return new PerformanceMeasure(internal, { name: string(name), entryType: 'measure',
      startTime: left, duration: duration ?? right - left, detail: detail(opts.detail) });
}
function resource(info, url, source, cache, body, status, delivery) {
  if (cache !== '' && cache !== 'local') problem('ERR_INTERNAL_ASSERTION', 'Invalid cache mode');
  const connection = info.finalConnectionTimingInfo;
  const interim = info.firstInterimNetworkResponseStartTime || 0;
  return new PerformanceResourceTiming(internal, {
    name: url, entryType: 'resource', startTime: info.startTime, duration: info.endTime - info.startTime,
    initiatorType: source, nextHopProtocol: connection?.ALPNNegotiatedProtocol,
    workerStart: info.finalServiceWorkerStartTime, redirectStart: info.redirectStartTime,
    redirectEnd: info.redirectEndTime, fetchStart: info.postRedirectStartTime,
    domainLookupStart: connection?.domainLookupStartTime, domainLookupEnd: connection?.domainLookupEndTime,
    connectStart: connection?.connectionStartTime, connectEnd: connection?.connectionEndTime,
    secureConnectionStart: connection?.secureConnectionStartTime, requestStart: info.finalNetworkRequestStartTime,
    finalResponseHeadersStart: info.finalNetworkResponseStartTime, firstInterimResponseStart: interim,
    responseStart: interim || info.finalNetworkResponseStartTime, responseEnd: info.endTime,
    transferSize: core.transferSize(cache, info.encodedBodySize), encodedBodySize: info.encodedBodySize,
    decodedBodySize: info.decodedBodySize, deliveryType: delivery, responseStatus: status,
    renderBlockingStatus: info.renderBlocking ? 'blocking' : 'non-blocking',
    contentType: body?.contentType ?? '', contentEncoding: body?.contentEncoding ?? '',
  });
}

function timerify(fn, options = {}) {
  if (typeof fn !== 'function')
    problem('ERR_INVALID_ARG_TYPE', 'The "fn" argument must be of type function');
  const histogram = options?.histogram;
  if (histogram !== undefined && !R.recordableHistogram(histogram)) {
    problem('ERR_INVALID_ARG_TYPE', 'Expected a RecordableHistogram');
  }
  function wrapped(...args) {
    const startTime = now();
    const result = new.target
      ? Reflect.construct(fn, args, new.target === wrapped ? fn : new.target)
      : Reflect.apply(fn, this, args);
    const finish = () => {
      const entry = new PerformanceNodeEntry(internal, {
        name: fn.name, entryType: 'function', startTime, duration: now() - startTime, detail: args,
      });
      if (histogram) histogram.record(Math.round(entry.duration * 1e6));
      for (let i = 0; i < args.length; i++) entry[i] = args[i];
      publish(entry);
    };
    if (typeof result?.finally === 'function') return result.finally(finish);
    finish();
    return result;
  }
  Object.defineProperties(wrapped, {
    name: { value: 'timerified ' + fn.name, configurable: true },
    length: { value: fn.length, configurable: true },
  });
  return wrapped;
}
let fullListener = null;
class Performance extends EventTarget {
  constructor(key = undefined) { check(key); super(); }
  get timeOrigin() { return clock.timeOrigin; }
  now() { return now(); }
  mark(name, options = undefined) {
    required(arguments);
    return publish(new PerformanceMark(name, options));
  }
  measure(name, start = undefined, end = undefined) {
    required(arguments);
    return publish(measure(name, start, end));
  }
  markResourceTiming(info, url, source, global, cache, body, status, delivery = '') {
    return publish(resource(info, url, source, cache, body, status, delivery));
  }
  setResourceTimingBufferSize(maxSize) {
    required(arguments, 'maxSize');
    const type = typeof maxSize;
    if (type === 'bigint' || type === 'symbol') {
      const kind = type === 'bigint' ? 'BigInt' : 'Symbol';
      problem('ERR_INVALID_ARG_TYPE', 'maxSize is a ' + kind + ' and cannot be converted to a number.');
    }
    core.resize(Number(maxSize) >>> 0);
  }
  get onresourcetimingbufferfull() { return fullListener; }
  set onresourcetimingbufferfull(fn) {
    if (fullListener) this.removeEventListener(resourceFull, fullListener);
    fullListener = typeof fn === 'function' ? fn : null;
    if (fullListener) this.addEventListener(resourceFull, fullListener);
  }
  clearMarks(name = undefined) { clear('mark', name); }
  clearMeasures(name = undefined) { clear('measure', name); }
  clearResourceTimings(name = undefined) { clear('resource', name); }
  getEntries() { return select(); }
  getEntriesByName(name, type = undefined) {
    required(arguments);
    return select(type === undefined ? undefined : string(type), string(name));
  }
  getEntriesByType(type) {
    required(arguments, 'type');
    return select(string(type));
  }
  toJSON() { return { nodeTiming, timeOrigin: this.timeOrigin, eventLoopUtilization: eventLoopUtilization() }; }
}
const timeline = globalThis.performance = new Performance(internal);
Object.defineProperties(Performance.prototype, {
  nodeTiming: { value: nodeTiming, configurable: true, writable: true },
  timerify: { value: timerify, configurable: true, writable: true },
  eventLoopUtilization: { value: eventLoopUtilization, configurable: true, writable: true },
});
// Web IDL attributes and operations are enumerable in declaration order.
// Node-specific extensions such as timerify remain non-enumerable.
function expose(ctor, names) {
  const prototype = ctor.prototype;
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
    delete prototype[name];
    Object.defineProperty(prototype, name, { ...descriptor, enumerable: true });
  }
}
expose(Performance, [
  'clearMarks', 'clearMeasures', 'clearResourceTimings', 'getEntries', 'getEntriesByName',
  'getEntriesByType', 'mark', 'measure', 'now', 'setResourceTimingBufferSize', 'timeOrigin',
  'toJSON', 'onresourcetimingbufferfull',
]);
expose(PerformanceEntry, ['toJSON']);
expose(PerformanceObserver, ['observe', 'disconnect', 'takeRecords']);
expose(PerformanceObserverEntryList, ['getEntries', 'getEntriesByType', 'getEntriesByName']);
for (const field of ['name', 'duration', 'startTime'])
  Object.defineProperty(PerformanceResourceTiming.prototype, field, { enumerable: false });
expose(PerformanceResourceTiming, ['toJSON']);
const hooks = R.builtins.perf_hooks = { performance: timeline, timerify, eventLoopUtilization,
  ...R.histogramHooks };
Object.defineProperty(hooks, 'constants', { value: constants, enumerable: true });
// Measure each HTTP fetch once at end of body. Observe existing streams so
// byte accounting doesn't add a second consumer or bypass backpressure.
R.fetchTiming = url => {
  const startTime = now();
  const info = {
    startTime, postRedirectStartTime: startTime,
    finalServiceWorkerStartTime: 0, redirectStartTime: 0, redirectEndTime: 0,
    firstInterimNetworkResponseStartTime: 0, encodedBodySize: 0, decodedBodySize: 0,
  };
  return {
    start() {
      info.finalNetworkRequestStartTime = now();
      info.firstInterimNetworkResponseStartTime = 0;
    },
    interim() {
      if (!info.firstInterimNetworkResponseStartTime) info.firstInterimNetworkResponseStartTime = now();
    },
    headers() { info.finalNetworkResponseStartTime = now(); },
    redirect() {
      if (!info.redirectStartTime) info.redirectStartTime = startTime;
      info.redirectEndTime = info.postRedirectStartTime = now();
    },
    body(incoming, decoded) {
      const complete = () => {
        info.endTime = now();
        publish(resource(info, url, 'fetch', '', undefined, incoming.statusCode, ''));
      };
      if (decoded == null) return complete();
      incoming.on('data', data => { info.encodedBodySize += data.byteLength; });
      decoded.on('data', data => { info.decodedBodySize += data.byteLength; });
      decoded.once('end', complete);
    },
  };
};
for (const Ctor of [Performance, PerformanceEntry, PerformanceMark, PerformanceMeasure,
    PerformanceObserver, PerformanceObserverEntryList, PerformanceResourceTiming]) {
  if (Ctor !== PerformanceEntry)
    Object.defineProperty(Ctor.prototype, Symbol.toStringTag, { value: Ctor.name, configurable: true });
  Object.defineProperty(globalThis, Ctor.name, { value: Ctor, writable: true, configurable: true });
  hooks[Ctor.name] = Ctor;
}
