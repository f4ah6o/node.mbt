// MoonBit manages the sparse bucket layout, corrections and statistics.
// Keep JS wrappers for Node's constructors, cloning, clocks and byte views.
const bins = R.webCore.histogram;
const secret = Symbol();
const holders = new WeakMap();
const windows = new WeakMap();
const max = 9223372036854775807n;
const inspectSymbol = Symbol.for('nodejs.util.inspect.custom');

function error(code, message, Ctor = TypeError) {
  throw Object.assign(new Ctor(message), { code });
}
function typeError(key) { error('ERR_INVALID_ARG_TYPE', 'Invalid type for ' + key); }
function range(key) { error('ERR_OUT_OF_RANGE', 'Value out of range for ' + key, RangeError); }
function invalid() { error('ERR_INVALID_ARG_VALUE', 'Invalid histogram data or configuration'); }
function state(value) {
  const current = holders.get(value) ?? error('ERR_INVALID_THIS', 'Illegal invocation');
  if (current.shared && current.shared.seen !== Atomics.load(current.shared.gate, 1))
    synchronized(current, null);
  return current;
}
function source(value) { return holders.has(value) ? state(value) : typeError('histogram'); }
function options(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) typeError('options');
}
function numeric(value, name) {
  if (typeof value !== 'number') typeError(name);
  return value;
}
function integer(value, name, limit = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(numeric(value, name)) || value < 1 || value > limit) range(name);
  return value;
}
function counter(value, key, min = 0n) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) range(key);
    value = BigInt(value);
  }
  if (typeof value !== 'bigint') typeError(key);
  if (value < min || value > max) range(key);
  return value;
}
function configuration(input, lowestDefault = 1n, highestDefault = BigInt(Number.MAX_SAFE_INTEGER)) {
  options(input);
  const { lowest = lowestDefault, highest = highestDefault, figures = 3,
    halfLife = 0, threshold = 0 } = input;
  const low = counter(lowest, 'options.lowest', 1n);
  const high = counter(highest, 'options.highest', low * 2n);
  integer(figures, 'options.figures', 5);
  if (!(numeric(halfLife, 'options.halfLife') >= 0)) range('options.halfLife');
  if (!(numeric(threshold, 'options.threshold') >= 0) || threshold > Number.MAX_SAFE_INTEGER)
    range('options.threshold');
  return { lowest: low, highest: high, figures, alpha: halfLife ? 1 - Math.pow(2, -1 / halfLife) : 0,
    threshold: BigInt(Math.trunc(threshold)), offset: 0, ratio: 1 };
}
function allocate(config) {
  const core = bins.make(config.lowest, config.highest, config.figures, config.alpha, config.threshold);
  if (!bins.read(core, 'size')) invalid();
  return { core, config, resets: 0, last: undefined };
}
function duplicate(current) {
  const copy = allocate(current.config);
  const from = current.core;
  bins.each(from, (index, low, width, count) => {
    if (!bins.restore(copy.core, index, count)) invalid();
  });
  bins.metadata(copy.core, bins.read(from, 'rawMin'), bins.read(from, 'rawMax'), bins.read(from, 'exceeds'),
    bins.metric(from, 'ewmaMean'), bins.metric(from, 'ewmaVariance'), bins.metric(from, 'ewmaErrorRate'));
  copy.resets = current.resets;
  return copy;
}
function quantile(value) {
  if (!(numeric(value, 'percentile') > 0 && value <= 100)) range('percentile');
  return value;
}
function percentiles(self, convert) {
  const result = new Map();
  bins.percentiles(state(self).core, (q, v) => result.set(q, convert(v)));
  return result;
}
function lookup(self, value, cumulative) {
  const current = state(self);
  numeric(value, 'value');
  if (value < 0) {
    if (!cumulative) return 0;
    value = 0;
  }
  return bins.lookup(current.core, BigInt.asIntN(64, BigInt(Number.isFinite(value) ? Math.trunc(value) : 0)), cumulative);
}
class Histogram {
  constructor(token, internal) {
    if (token !== secret) error('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
    holders.set(this, internal);
  }
  get countBigInt() { return bins.read(state(this).core, 'count'); }
  get count() { return Number(this.countBigInt); }
  get minBigInt() { return bins.read(state(this).core, 'min'); }
  get min() { return Number(this.minBigInt); }
  get maxBigInt() { return bins.read(state(this).core, 'max'); }
  get max() { return Number(this.maxBigInt); }
  get exceedsBigInt() { return bins.read(state(this).core, 'exceeds'); }
  get exceeds() { return Number(this.exceedsBigInt); }
  get mean() { return bins.metric(state(this).core, 'mean'); }
  get stddev() { return bins.metric(state(this).core, 'stddev'); }
  get skewness() { return bins.metric(state(this).core, 'skewness'); }
  get kurtosis() { return bins.metric(state(this).core, 'kurtosis'); }
  get ewmaMean() { return bins.metric(state(this).core, 'ewmaMean'); }
  get ewmaStddev() { return Math.sqrt(bins.metric(state(this).core, 'ewmaVariance')); }
  get ewmaErrorRate() { return bins.metric(state(this).core, 'ewmaErrorRate'); }
  get resetCount() { return state(this).resets; }
  reset() {
    const current = state(this);
    synchronized(current, () => {
      current.core = allocate(current.config).core;
      current.last = undefined;
      current.resets++;
    });
  }
  percentileBigInt(value) { return bins.percentile(state(this).core, quantile(value)); }
  percentile(value) { return Number(this.percentileBigInt(value)); }
  get percentiles() { return percentiles(this, Number); }
  get percentilesBigInt() { return percentiles(this, BigInt); }
  percentilesAt(values) {
    if (!Array.isArray(values)) typeError('percentiles');
    const result = new Map();
    for (const q of values.map(quantile).sort((a, b) => a - b)) result.set(q, this.percentile(q));
    return result;
  }
  countAt(value) { return lookup(this, value, false); }
  cdf(value) { return lookup(this, value, true); }
  ccdf(value) { return 1 - this.cdf(value); }
  ksTest(other) { return bins.compare(state(this).core, source(other).core, 'ksTest'); }
  cliffsD(other) { return bins.compare(state(this).core, source(other).core, 'cliffsD'); }
  cohensD(other) { return bins.compare(state(this).core, source(other).core, 'cohensD'); }
  burnRate(target) {
    numeric(target, 'target');
    if (!(target > 0 && target < 1)) range('target');
    return this.ewmaErrorRate / (1 - target);
  }
  snapshot() { return new Histogram(secret, duplicate(state(this))); }
  diff(previous) {
    const current = state(this);
    const before = source(previous);
    if (current.resets !== before.resets) error('ERR_INVALID_STATE', 'Histogram was reset', Error);
    for (const key of ['lowest', 'highest', 'figures', 'offset'])
      if (current.config[key] !== before.config[key]) invalid();
    const copy = duplicate(current);
    copy.config = { ...copy.config, alpha: 0, threshold: 0n };
    if (!bins.combine(copy.core, before.core, 'diff')) invalid();
    bins.metadata(copy.core, -1n, -1n, bins.read(copy.core, 'exceeds'), 0, 0, 0);
    return new Histogram(secret, copy);
  }
  export() { return encode(state(this)); }
  toJSON() {
    const { count, min, max, mean, exceeds, stddev, skewness, kurtosis, ewmaMean, ewmaStddev,
      ewmaErrorRate } = this;
    return { count, min, max, mean, exceeds, stddev, skewness, kurtosis, ewmaMean, ewmaStddev,
      ewmaErrorRate, percentiles: Object.fromEntries(this.percentiles) };
  }
  [inspectSymbol](depth, opts, inspect) {
    if (depth < 0) return '[' + this.constructor.name + ']';
    const { min, max, mean, exceeds, stddev, skewness, kurtosis, count, percentiles } = this;
    return 'Histogram ' + inspect({ min, max, mean, exceeds, stddev, skewness, kurtosis, count, percentiles },
      { ...opts, depth: depth == null ? null : depth - 1 });
  }
}

class RecordableHistogram extends Histogram {
  record(value) {
    const current = state(this);
    const n = counter(value, 'val');
    synchronized(current, () => bins.record(current.core, n, 0n));
  }
  recordCorrected(value, interval) {
    const current = state(this);
    const n = counter(value, 'val');
    const delay = counter(interval, 'expectedInterval', 1n);
    synchronized(current, () => bins.record(current.core, n, delay));
  }
  recordDelta() {
    sample(state(this), process.hrtime.bigint());
  }
  add(value) {
    const current = state(this);
    const other = source(value);
    synchronized(current, () => {
      if (!bins.combine(current.core, other.core, 'add')) invalid();
    });
  }
  subtract(value) {
    const current = state(this);
    const other = source(value);
    synchronized(current, () => {
      bins.combine(current.core, other.core, 'subtract');
      current.resets++;
    });
  }
}
function createHistogram(input = {}) {
  return new RecordableHistogram(secret, allocate(configuration(input)));
}
R.cloneHistogram = value => {
  if (windows.has(value)) throw new DOMException("Cannot clone a sliding window histogram", "DataCloneError");
  const current = holders.get(value);
  if (!current) return;
  const Ctor = value instanceof RecordableHistogram ? RecordableHistogram : Histogram;
  return new Ctor(secret, current);
};
R.recordableHistogram = value => holders.has(value) && value instanceof RecordableHistogram;

// Sample the existing check phase without continuously rescheduling
// immediates. A monitor by itself must not keep the process running.
const checks = new Set();
const beginCheck = R.beginCheck;
function sample(current, now) {
  synchronized(current, () => {
    if (current.last !== undefined && now >= current.last)
      bins.record(current.core, now - current.last, 0n);
    current.last = now;
  });
}
function sampleCheck() {
  const now = process.hrtime.bigint();
  for (const current of checks) sample(current, now);
  return beginCheck();
}
function arm(current, remaining) {
  // setTimeout supports only signed 32-bit delays. Long resolutions
  // require multiple waits and must never wrap into a short interval.
  const delay = Math.min(remaining, 2147483647);
  current.timer = setTimeout(() => {
    if (!current.enabled) return;
    if (delay < remaining) return arm(current, remaining - delay);
    sample(current, process.hrtime.bigint());
    arm(current, current.resolution);
  }, delay).unref();
}
class ELDHistogram extends Histogram {
  enable() {
    const current = state(this);
    if (current.enabled) return false;
    current.enabled = true;
    current.last = undefined;
    if (current.perIteration) {
      checks.add(current);
      R.beginCheck = sampleCheck;
    } else arm(current, current.resolution);
    return true;
  }
  disable() {
    const current = state(this);
    if (!current.enabled) return false;
    current.enabled = false;
    if (current.perIteration) {
      checks.delete(current);
      if (!checks.size) R.beginCheck = beginCheck;
    } else clearTimeout(current.timer);
    return true;
  }
  [Symbol.dispose]() { this.disable(); }
}
function monitorEventLoopDelay(input = {}) {
  options(input);
  const { samplePerIteration = false, resolution = 10 } = input;
  if (typeof samplePerIteration !== 'boolean') typeError('options.samplePerIteration');
  integer(resolution, 'options.resolution');
  const current = allocate(configuration(input, samplePerIteration ? 1n : 1000n, max));
  current.perIteration = samplePerIteration;
  current.resolution = resolution;
  return new ELDHistogram(secret, current);
}

function windowState(value) {
  return windows.get(value) ?? error('ERR_INVALID_THIS', 'Illegal invocation');
}
function generation(window, next) {
  if (window.duration) return Math.floor((H.now() - window.started) / window.duration);
  // Rotate before accepting the next observation, so a full last chunk
  // remains visible until the first observation in its successor.
  return Math.floor(Math.max(0, window.records - (next ? 0 : 1)) / window.recordsPerChunk);
}
class SlidingWindowHistogram {
  constructor(token, window) {
    if (token !== secret) error('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
    windows.set(this, window);
  }
  record(value) {
    const window = windowState(this);
    const sample = counter(value, 'val');
    const id = generation(window, true);
    const index = id % window.chunks;
    if (window.parts[index]?.id !== id)
      window.parts[index] = { id, core: allocate(window.config).core };
    bins.record(window.parts[index].core, sample, 0n);
    window.records++;
  }
  snapshot() {
    const window = windowState(this);
    const current = generation(window, false);
    const copy = allocate(window.config);
    for (const part of window.parts) {
      if (part && part.id > current - window.chunks) bins.combine(copy.core, part.core, 'add');
    }
    return new Histogram(secret, copy);
  }
  reset() {
    const window = windowState(this);
    window.started = H.now();
    window.parts = [];
    window.records = 0;
  }
}
function createSlidingWindowHistogram(input) {
  options(input);
  const { chunks, recordsPerChunk, chunkDuration: duration } = input;
  integer(chunks, 'options.chunks', 1024);
  if ((duration === undefined) === (recordsPerChunk === undefined)) invalid();
  if (duration !== undefined) integer(duration, 'options.chunkDuration', 18446744073709);
  if (recordsPerChunk !== undefined) integer(recordsPerChunk, 'options.recordsPerChunk');
  const config = configuration(input);
  allocate(config);
  return new SlidingWindowHistogram(secret, { config, chunks, recordsPerChunk, duration,
    parts: [], started: H.now(), records: 0 });
}

// The public histogram interchange format is a CBOR map. Encode sparse
// bin indices as deltas and keep integer counts exact throughout.
function encode(current) {
  const { core, config } = current;
  const bytes = [];
  function head(major, value) {
    const prefix = major << 5;
    let n = BigInt(value);
    if (n < 24n) return bytes.push(prefix | Number(n));
    const tag = n < 256n ? 24 : n <= 65535n ? 25 : n <= 4294967295n ? 26 : 27;
    const width = 1 << (tag - 24);
    bytes.push(prefix | tag);
    for (let i = width - 1; i >= 0; i--) bytes.push(Number((n >> BigInt(i * 8)) & 255n));
  }
  function integer(key, value) { bytes.push(key); head(0, value); }
  function floating(key, value) {
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setFloat64(0, value);
    bytes.push(key, 251, ...buf);
  }
  head(5, config.alpha ? 12 : 11);
  integer(0, 2);
  integer(1, config.lowest);
  integer(2, config.highest);
  integer(3, config.figures);
  integer(4, bins.read(core, 'count'));
  integer(5, bins.read(core, 'rawMin'));
  integer(6, bins.read(core, 'rawMax'));
  integer(7, config.offset);
  floating(8, config.ratio);
  integer(9, bins.read(core, 'size'));
  const counts = [];
  let previous = 0;
  bins.each(core, (index, low, width, count) => {
    counts.push(index - previous, count);
    previous = index;
  });
  bytes.push(10);
  head(4, counts.length);
  for (const n of counts) head(0, n);
  if (config.alpha) {
    bytes.push(11);
    head(5, 5);
    floating(0, config.alpha);
    floating(1, bins.metric(core, 'ewmaMean'));
    floating(2, bins.metric(core, 'ewmaVariance'));
    floating(3, bins.metric(core, 'ewmaErrorRate'));
    integer(4, config.threshold);
  }
  return Uint8Array.from(bytes);
}
function importHistogram(input) {
  if (!(input instanceof Uint8Array)) typeError('data');
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let offset = 0;
  let unknown = false;
  function advance(n) {
    const before = offset;
    if (n > input.length - before) invalid();
    offset += n;
    return before;
  }
  function argument(expected) {
    const initial = input[advance(1)];
    if ((initial >>> 5) !== expected) invalid();
    const code = initial & 31;
    if (code < 24) return BigInt(code);
    if (code > 27) invalid();
    const width = 1 << (code - 24);
    let n = 0n;
    const end = advance(width) + width;
    for (let i = end - width; i < end; i++) n = n * 256n + BigInt(input[i]);
    return n;
  }
  function floating() {
    if (input[advance(1)] !== 251) invalid();
    const number = view.getFloat64(advance(8));
    if (!Number.isFinite(number)) invalid();
    return number;
  }
  function skip(depth = 0) {
    const kind = input[offset] >>> 5;
    const n = Number(argument(kind));
    if (kind === 2 || kind === 3) advance(n);
    if (kind === 4 || kind === 5 || kind === 6) {
      if (depth >= 16) invalid();
      const items = kind === 6 ? 1 : kind === 5 ? 2 * n : n;
      if (items > input.length - offset) invalid();
      for (let i = 0; i < items; i++) skip(depth + 1);
    }
  }
  function fields(ewma) {
    const map = new Map();
    const size = Number(argument(5));
    if (size > (input.length - offset) / 2) invalid();
    for (let i = 0; i < size; i++) {
      const key = Number(argument(0));
      if (map.has(key)) invalid();
      if (key > (ewma ? 4 : 11)) {
        unknown = true;
        skip();
      } else if (ewma ? key < 4 : key === 8) {
        map.set(key, floating());
      } else if (!ewma && key === 10) {
        const length = Number(argument(4));
        if (length % 2 || length > input.length - offset) invalid();
        const values = [];
        for (let j = 0; j < length; j++) values.push(argument(0));
        map.set(key, values);
      } else if (!ewma && key === 11) {
        map.set(key, fields(true));
      } else {
        const n = argument(0);
        if (n > max) invalid();
        map.set(key, n);
      }
    }
    return map;
  }
  const data = fields(false);
  const version = data.get(0) ?? 1n;
  if (offset !== input.length || (version !== 1n && version !== 2n) || (unknown && version < 2n)) invalid();
  const scale = data.get(11) ?? new Map();
  const config = {
    lowest: data.get(1) ?? 1n, highest: data.get(2) ?? BigInt(Number.MAX_SAFE_INTEGER),
    figures: Number(data.get(3) ?? 3n), offset: Number(data.get(7) ?? 0n),
    ratio: data.get(8) ?? 1, alpha: scale.get(0) ?? 0, threshold: scale.get(4) ?? 0n,
  };
  if (config.lowest < 1n || config.highest < 2n * config.lowest || config.figures < 1 ||
      config.figures > 5 || config.offset > 2147483647 || config.ratio <= 0 ||
      config.alpha < 0 || config.alpha > 1) invalid();
  const result = allocate(config);
  const size = bins.read(result.core, 'size');
  if (data.get(9) !== size || config.offset >= size) invalid();
  const counts = data.get(10) ?? [];
  let index = 0n;
  for (let i = 0; i < counts.length; i += 2) {
    if (i !== 0 && counts[i] === 0n) invalid();
    index += counts[i];
    if (index >= size || !bins.restore(result.core, Number(index), counts[i + 1])) invalid();
  }
  if (data.has(4) && data.get(4) !== bins.read(result.core, 'count')) invalid();
  bins.metadata(result.core, data.get(5) ?? -1n, data.get(6) ?? -1n, 0n,
    scale.get(1) ?? 0, scale.get(2) ?? 0, scale.get(3) ?? 0);
  return new RecordableHistogram(secret, result);
}
R.histogramHooks = { createHistogram, createSlidingWindowHistogram, importHistogram, monitorEventLoopDelay };

// A histogram posted to a MessagePort remains a shared, mutable handle.
// Publish only occupied bins. Reserving capacity up front keeps existing
// handles valid if more bins become occupied in a different context.
// The atomic words hold a mutex and a revision. All 64-bit values below
// them are accessed only while the shared lock is held.
function backing(current, buffer) {
  const slots = Number(bins.read(current.core, 'size'));
  const memory = buffer ?? new SharedArrayBuffer(80 + slots * 12);
  return {
    memory, seen: buffer ? -1 : 0, gate: new Int32Array(memory, 0, 2),
    words: new BigInt64Array(memory, 8, 9), moments: new Float64Array(memory, 56, 3),
    counts: new BigInt64Array(memory, 80, slots), indices: new Uint32Array(memory, 80 + slots * 8, slots),
  };
}
function readShared(current) {
  const { words, moments, counts, indices } = current.shared;
  const core = allocate(current.config).core;
  const count = Number(words[0]);
  for (let i = 0; i < count; i++)
    if (!bins.restore(core, indices[i], counts[i])) invalid();
  bins.metadata(core, words[1], words[2], words[3], moments[0], moments[1], moments[2]);
  current.core = core;
  current.resets = Number(words[4]);
  current.last = words[5] < 0n ? undefined : words[5];
}
function publishShared(current) {
  const { words, moments, counts, indices, gate } = current.shared;
  const core = current.core;
  let n = 0;
  bins.each(core, (index, low, width, count) => {
    indices[n] = index;
    counts[n++] = count;
  });
  words[0] = BigInt(n);
  words[1] = bins.read(core, 'rawMin');
  words[2] = bins.read(core, 'rawMax');
  words[3] = bins.read(core, 'exceeds');
  words[4] = BigInt(current.resets);
  words[5] = current.last ?? -1n;
  moments[0] = bins.metric(core, 'ewmaMean');
  moments[1] = bins.metric(core, 'ewmaVariance');
  moments[2] = bins.metric(core, 'ewmaErrorRate');
  current.shared.seen = (Atomics.add(gate, 1, 1) + 1) | 0;
}
function synchronized(current, update) {
  const shared = current.shared;
  if (!shared) return update();
  const deadline = H.now() + 2000;
  while (Atomics.compareExchange(shared.gate, 0, 0, 1)) {
    if (H.now() >= deadline) error('ERR_INVALID_STATE', 'Histogram owner unavailable', Error);
    Atomics.wait(shared.gate, 0, 1, 5);
  }
  try {
    const version = Atomics.load(shared.gate, 1);
    if (shared.seen !== version) {
      readShared(current);
      shared.seen = version;
    }
    if (update) {
      update();
      publishShared(current);
    }
  } finally {
    Atomics.store(shared.gate, 0, 0);
    Atomics.notify(shared.gate, 0, 1);
  }
}
R.isHistogram = value => holders.has(value);
R.packHistogram = value => {
  const current = state(value);
  if (!current.shared) {
    current.shared = backing(current);
    synchronized(current, () => {});
  }
  return { config: current.config, memory: current.shared.memory, recordable: value instanceof RecordableHistogram };
};
R.unpackHistogram = packet => {
  const current = allocate(packet.config);
  current.shared = backing(current, packet.memory);
  const Ctor = packet.recordable ? RecordableHistogram : Histogram;
  return new Ctor(secret, current);
};
