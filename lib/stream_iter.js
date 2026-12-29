// Built-in iterator streams. JS performs protocol dispatch, iterator cleanup,
// conversion and Promise settlement. src/stream/iter.mbt owns byte budgets,
// per-write accounting, close acknowledgements and bounded sub-batches.
const core = R.iterCore;
const { Readable, Writable } = R.builtins.stream;
const toStreamable = Symbol.for('Stream.toStreamable');
const toAsyncStreamable = Symbol.for('Stream.toAsyncStreamable');
const broadcastProtocol = Symbol.for('Stream.broadcastProtocol');
const shareProtocol = Symbol.for('Stream.shareProtocol');
const shareSyncProtocol = Symbol.for('Stream.shareSyncProtocol');
const drainableProtocol = Symbol.for('Stream.drainableProtocol');
const trusted = Symbol('kValidatedSource');
const validated = R.streamIterValidated = Symbol('kValidatedTransform');
const noop = () => {};
const typeError = (code, message) => Object.assign(new TypeError(message), { code });
const invalid = (name, need, value) => typeError('ERR_INVALID_ARG_TYPE',
  'The "' + name + '" argument must be ' + need + '. Received ' + R.received(value));
const badState = message => typeError('ERR_INVALID_STATE', 'Invalid state: ' + message);
const changedView = () => badState('The buffer has been resized or detached');
const stopError = () => new DOMException('The operation was aborted', 'AbortError');
const object = v => v !== null && (typeof v === 'object' || typeof v === 'function');
const encoder = new TextEncoder();
const viewTag = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag)?.get;
const byteView = v => ArrayBuffer.isView(v) &&
  (v instanceof Uint8Array || viewTag?.call(v) === 'Uint8Array');
const batch = v => Array.isArray(v) && v.every(byteView);
const syncSeq = fn => ({ __proto__: null, [Symbol.iterator]: fn });
const asyncSeq = fn => ({ __proto__: null, [Symbol.asyncIterator]: fn });

function dictionary(options) {
  if (options == null) return Object.create(null);
  if (!object(options)) throw typeError('ERR_INVALID_ARG_TYPE', 'options cannot be converted to a dictionary');
  return options;
}
function signalOf(options, classic = false) {
  const signal = options.signal;
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    if (classic) throw invalid('signal', 'an instance of AbortSignal', signal);
    throw typeError('ERR_INVALID_ARG_TYPE', 'signal in options is not of type AbortSignal.');
  }
  return signal;
}
function toStringValue(value) {
  if (typeof value === 'symbol') throw typeError('ERR_INVALID_ARG_TYPE',
    'A Symbol cannot be converted to a string.');
  return String(value);
}
function scalar(value) {
  if (typeof value === 'string') return encoder.encode(value);
  if (!object(value)) return;
  if (byteView(value)) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (R.builtins.util.types.isAnyArrayBuffer(value)) return new Uint8Array(value);
}
function sourceError(name, value, async) {
  let expected = 'of type string or an instance of ArrayBuffer, ArrayBufferView, ';
  if (name === 'input' && value == null) expected = 'a non-null value';
  else if (async) expected += 'Iterable, or AsyncIterable or one of toStreamable or toAsyncStreamable';
  else if (typeof value?.[Symbol.asyncIterator] === 'function') expected = 'a synchronous input, not an async iterable';
  else if (typeof value?.then === 'function') expected = 'a synchronous input, not a promise';
  else expected += 'or Iterable or an toStreamable';
  return invalid(name, expected, value);
}
function* split(chunks) {
  for (let i = 0; i < chunks.length;) {
    const end = core.batchEnd(i, chunks.length);
    yield i === 0 && end === chunks.length ? chunks : chunks.slice(i, end);
    i = end;
  }
}

// Nesting flattens one outer value at a time. Generic sync sources coalesce
// consecutive byte views, while async sources forward available values at once.
function* flatten(value, name) {
  const chunk = scalar(value);
  if (chunk) { yield chunk; return; }
  const convert = value?.[toStreamable];
  if (typeof convert === 'function') { yield* flatten(convert.call(value), name); return; }
  if (typeof value?.[Symbol.iterator] !== 'function') throw sourceError(name, value, false);
  for (const item of value) yield* flatten(item, name);
}
function* collectSync(value, name = 'value') {
  if (batch(value)) { yield* split(value); return; }
  let group = [];
  for (const chunk of flatten(value, name)) {
    group.push(chunk);
    if (group.length === core.batchSize) { yield group; group = []; }
  }
  if (group.length) yield group;
}
function* normalizeSync(source) {
  let group = [];
  for (const value of source) {
    if (byteView(value)) {
      group.push(value);
      if (group.length === core.batchSize) { yield group; group = []; }
    } else {
      if (group.length) { yield group; group = []; }
      yield* collectSync(value);
    }
  }
  if (group.length) yield group;
}
function fromSync(input) {
  const chunk = scalar(input);
  if (chunk) return syncSeq(function*() { yield [chunk]; });
  const convert = input?.[toStreamable];
  if (typeof convert === 'function') return fromSync(convert.call(input));
  if (batch(input)) return syncSeq(() => split(input));
  const method = input?.[Symbol.iterator];
  if (typeof method !== 'function') throw sourceError('input', input, false);
  return syncSeq(() => normalizeSync(syncSeq(() => method.call(input))));
}

// Iterator.return() must interrupt a pending next(), including a thenable
// yielded by a nested source. Do not await cleanup of a stalled producer.
function release(iterator) {
  try { Promise.resolve(iterator.return?.()).catch(noop); } catch {}
}
class Iteration {
  constructor(signal) {
    this.observers = new Set();
    this.readers = new Set();
    this.stopped = false;
    this.signal = signal;
    this.abort = () => this.stop(signal.reason);
    if (signal?.aborted) this.abort();
    else signal?.addEventListener('abort', this.abort, { once: true });
  }
  check() { if (this.stopped) throw this.reason; }
  stop(reason) {
    if (this.stopped) return;
    this.stopped = true;
    this.reason = reason;
    if (this.controller) R.abortWithReason(this.controller.signal, reason);
    for (const reject of this.observers) reject(reason);
    this.observers.clear();
    this.cleanup();
  }
  cleanup() {
    this.signal?.removeEventListener('abort', this.abort);
    for (const reader of this.readers) release(reader);
    this.readers.clear();
  }
  wait(value) {
    const pending = Promise.resolve(value);
    if (this.stopped) { pending.catch(noop); return Promise.reject(this.reason); }
    return new Promise((resolve, reject) => {
      this.observers.add(reject);
      pending.then(
        result => { if (this.observers.delete(reject)) resolve(result); },
        error => { if (this.observers.delete(reject)) reject(error); },
      );
    });
  }
  async *read(iterator) {
    this.check();
    this.readers.add(iterator);
    try {
      for (;;) {
        this.check();
        const result = await this.wait(iterator.next());
        if (!object(result)) throw new TypeError('Iterator result is not an object');
        if (result.done) { this.readers.delete(iterator); return; }
        yield await this.wait(result.value);
      }
    } finally {
      if (this.readers.delete(iterator)) release(iterator);
    }
  }
}
function controlled(open, signal, onReturn) {
  const scope = new Iteration(signal);
  let reader, done = false;
  return {
    __proto__: null,
    [Symbol.asyncIterator]() { return this; },
    async next() {
      if (done) return { done: true, value: undefined };
      scope.check();
      try {
        reader ??= open(scope);
        const result = await scope.wait(reader.next());
        if (result.done) { done = true; scope.cleanup(); }
        return result;
      } catch (error) {
        // An externally aborted pipeline keeps rejecting with its reason.
        // A failed source instead terminates after reporting that error.
        if (!signal?.aborted) done = true;
        scope.stop(error);
        throw error;
      }
    },
    async return(value) {
      if (!done) {
        done = true;
        scope.stop(stopError());
        if (reader) release(reader);
        onReturn?.();
      }
      return { done: true, value };
    },
    async throw(error) {
      scope.stop(error);
      if (reader) release(reader);
      onReturn?.();
      throw error;
    },
  };
}
async function* collectAsync(value, scope, name = 'value') {
  if (object(value) && typeof value.then === 'function') value = await scope.wait(value);
  const chunk = scalar(value);
  if (chunk) { yield [chunk]; return; }
  if (batch(value)) { yield* split(value); return; }
  const convert = value?.[toAsyncStreamable] ?? value?.[toStreamable];
  if (typeof convert === 'function') {
    yield* collectAsync(convert.call(value), scope, name);
    return;
  }
  const method = value?.[Symbol.asyncIterator];
  if (typeof method === 'function') {
    for await (const nested of scope.read(method.call(value))) {
      yield* collectAsync(nested, scope, name);
    }
    return;
  }
  if (typeof value?.[Symbol.iterator] !== 'function') throw sourceError(name, value, true);
  let group = [];
  for (const item of value) {
    if (byteView(item)) {
      group.push(item);
      if (group.length === core.batchSize) { yield group; group = []; }
      continue;
    }
    if (group.length) { yield group; group = []; }
    yield* collectAsync(item, scope, name);
  }
  if (group.length) yield group;
}
async function* normalizeAsync(iterator, async, scope) {
  let group = [];
  for await (const value of scope.read(iterator)) {
    if (async) { yield* collectAsync(value, scope); continue; }
    if (byteView(value)) {
      group.push(value);
      if (group.length === core.batchSize) { yield group; group = []; }
    } else {
      if (group.length) { yield group; group = []; }
      yield* collectSync(value);
    }
  }
  if (group.length) yield group;
}
function from(input) {
  const chunk = scalar(input);
  if (chunk) return asyncSeq(async function*() { yield [chunk]; });
  const convert = input?.[toAsyncStreamable] ?? input?.[toStreamable];
  if (typeof convert === 'function') {
    const result = convert.call(input);
    if (!object(result) || typeof result.then !== 'function') return from(result);
    const pending = Promise.resolve(result);
    pending.catch(noop);
    return controlled(async function*(scope) {
      const source = from(await scope.wait(pending));
      yield* scope.read(source[Symbol.asyncIterator]());
    });
  }
  if (input?.[trusted]) return input;
  if (batch(input)) return asyncSeq(async function*() { yield* split(input); });
  const async = input?.[Symbol.asyncIterator];
  const method = async ?? input?.[Symbol.iterator];
  if (typeof method !== 'function') throw sourceError('input', input, true);
  return controlled(scope => normalizeAsync(method.call(input), !!async, scope));
}

class TransformOptions {
  constructor(signal) { this.signal = signal; }
}
class IterResult {
  constructor(done, value) { this.done = done; this.value = value; }
}
for (const type of [TransformOptions, IterResult]) {
  Object.setPrototypeOf(type.prototype, null);
  Object.freeze(type.prototype);
}
// FileHandle and iterator pipelines both parse trailing options. Preserve
// the original receiver and callable across that boundary without reading
// a stateful transform getter a second time.
const transformSteps = new WeakSet();
function transformStep(target) {
  if (transformSteps.has(target)) return target;
  const direct = typeof target === 'function';
  const fn = direct ? target : target?.transform;
  if (typeof fn !== 'function') return;
  const step = direct ? { fn } : { fn, target, validated:!!target[validated] };
  transformSteps.add(step);
  return step;
}
function parseSteps(args, withOptions = true) {
  let options, last;
  let count = args.length;
  if (withOptions && count) {
    // Inspect the last argument before validating any earlier transforms.
    last = transformStep(args[--count]);
    if (!last) options = args[count];
  }
  const transforms = [];
  for (let i = 0; i < count; i++) {
    const step = transformStep(args[i]);
    if (!step) {
      throw invalid('transforms[' + i + ']', 'of type function or an Object with transform()', args[i]);
    }
    transforms.push(step);
  }
  if (last) transforms.push(last);
  return { transforms, options };
}
function steps(args, withOptions) {
  const parsed = parseSteps(args, withOptions);
  parsed.options = dictionary(parsed.options);
  return parsed;
}
function* flushSync(source) {
  yield* source;
  yield null;
}
function* stepSync(source, { fn, target }) {
  const input = flushSync(source);
  try {
    if (target) {
      for (const result of fn.call(target, input)) {
        if (result !== null) yield* collectSync(result, 'result');
      }
    } else {
      for (const parts of input) {
        const result = fn(parts);
        if (result !== null) yield* collectSync(result, 'result');
      }
    }
  } finally { input.return(); }
}
function pipelineSync(source, transforms) {
  for (const step of transforms) {
    const previous = source;
    source = syncSeq(() => stepSync(previous, step));
  }
  return source;
}
function pullSync(source, ...args) {
  return pipelineSync(fromSync(source), steps(args, false).transforms);
}
async function* flushAsync(source) {
  yield* source;
  yield null;
}
async function* stepAsync(source, { fn, target, validated }, scope) {
  const input = flushAsync(source);
  const signal = scope.controller.signal;
  try {
    if (target) {
      const result = fn.call(target, input, new TransformOptions(signal));
      const iterable = typeof result?.then === 'function' ? await scope.wait(result) : result;
      const cursor = iterable[Symbol.asyncIterator]?.() ?? iterable[Symbol.iterator]();
      for await (const value of scope.read(cursor)) {
        if (value === null) continue;
        if (validated) yield value;
        else yield* collectAsync(value, scope, 'result');
      }
    } else {
      for await (const parts of input) {
        scope.check();
        const result = await scope.wait(fn(parts, new TransformOptions(signal)));
        if (result !== null) yield* collectAsync(result, scope, 'result');
      }
    }
  } finally { release(input); }
}
function pipelineAsync(source, transforms, signal, onReturn) {
  return asyncSeq(() => controlled(scope => {
    scope.controller = new AbortController();
    let reader = scope.read(source[Symbol.asyncIterator]());
    for (const transform of transforms) reader = stepAsync(reader, transform, scope);
    return reader;
  }, signal, onReturn));
}
function pull(source, ...args) {
  const { transforms, options } = steps(args, true);
  const signal = signalOf(options);
  return pipelineAsync(from(source), transforms, signal);
}
function tap(callback) {
  if (typeof callback !== 'function') throw invalid('callback', 'of type function', callback);
  return async function observe(chunks, options) {
    await callback(chunks, options);
    return chunks;
  };
}
function tapSync(callback) {
  if (typeof callback !== 'function') throw invalid('callback', 'of type function', callback);
  return function observe(chunks) { callback(chunks); return chunks; };
}

// Limits count encoded bytes. Decode incrementally to preserve a split UTF-8
// code point and to let dump() release consumed batches immediately.
function byteLimit(value) {
  if (value === undefined) return Number.MAX_SAFE_INTEGER;
  const limit = Math.trunc(+value);
  if (!Number.isFinite(limit)) throw typeError('ERR_INVALID_ARG_TYPE', 'limit in options is not a finite number.');
  if (limit < 0 || limit > Number.MAX_SAFE_INTEGER) {
    throw typeError('ERR_OUT_OF_RANGE', 'limit in options is outside the expected range of 0 to 9007199254740991.');
  }
  return limit;
}
function decoderFor(options) {
  const raw = options.encoding;
  const label = raw === undefined ? 'utf-8' : toStringValue(raw);
  try { return new TextDecoder(label, { fatal: true }); }
  catch {
    throw Object.assign(new RangeError("The property 'options.encoding' is invalid. Received '" + label + "'"),
      { code: 'ERR_INVALID_ARG_VALUE' });
  }
}
function collector(kind, options) {
  const decoder = kind === 'text' ? decoderFor(options) : null;
  const limit = byteLimit(options.limit);
  const add = core.limit(limit);
  const list = [], sizes = [];
  let total = 0;
  return {
    accept(chunks) {
      for (const chunk of chunks) {
        const size = chunk.byteLength;
        total = add(size);
        if (total < 0) {
          throw Object.assign(new RangeError('The value of "totalBytes" is out of range. ' +
            'It must be <= ' + limit + '. Received ' + (-total)), { code: 'ERR_OUT_OF_RANGE' });
        }
        if (decoder) list.push(decoder.decode(chunk, { stream: true }));
        else if (kind !== 'dump') { list.push(chunk); sizes.push(size); }
      }
    },
    finish() {
      if (kind === 'dump') return;
      if (decoder) return list.join('') + decoder.decode();
      for (let i = 0; i < list.length; ++i) {
        if (list[i].byteLength !== sizes[i]) throw changedView();
      }
      if (kind === 'array') return list;
      if (list.length === 1 && kind === 'bytes' && list[0].byteOffset === 0 &&
          list[0].buffer instanceof ArrayBuffer && list[0].buffer.byteLength === total) return list[0];
      const result = new Uint8Array(total);
      let offset = 0;
      for (const chunk of list) { result.set(chunk, offset); offset += chunk.byteLength; }
      return kind === 'arrayBuffer' ? result.buffer : result;
    },
  };
}
function consumeSync(kind, source, options) {
  const sink = collector(kind, dictionary(options));
  for (const parts of fromSync(source)) sink.accept(parts);
  return sink.finish();
}
async function consume(kind, source, options) {
  const opts = dictionary(options);
  const sink = collector(kind, opts);
  const signal = signalOf(opts);
  signal?.throwIfAborted();
  const input = from(source);
  const scope = new Iteration(signal);
  try {
    for await (const parts of scope.read(input[Symbol.asyncIterator]())) sink.accept(parts);
    return sink.finish();
  } finally { scope.cleanup(); }
}
function bytesSync(source, options = undefined) { return consumeSync('bytes', source, options); }
function textSync(source, options = undefined) { return consumeSync('text', source, options); }
function arrayBufferSync(source, options = undefined) { return consumeSync('arrayBuffer', source, options); }
function arraySync(source, options = undefined) { return consumeSync('array', source, options); }
function dumpSync(source, options = undefined) { return consumeSync('dump', source, options); }
function bytes(source, options = undefined) { return consume('bytes', source, options); }
function text(source, options = undefined) { return consume('text', source, options); }
function arrayBuffer(source, options = undefined) { return consume('arrayBuffer', source, options); }
function array(source, options = undefined) { return consume('array', source, options); }
function dump(source, options = undefined) { return consume('dump', source, options); }

// Both pipe variants count successfully handed-off bytes, not the return
// value of end(). Snapshot byte lengths before invoking arbitrary user code.
function pipeArgs(args, sync) {
  const key = sync ? 'writeSync' : 'write';
  let options = Object.create(null);
  if (args.length > 1 && typeof args[args.length - 1]?.[key] !== 'function') {
    options = dictionary(args.pop());
  }
  const writer = args.pop();
  if (typeof writer?.[key] !== 'function') throw invalid('writer', 'an object with ' + key + '()', writer);
  return { writer, options, transforms: steps(args, false).transforms };
}
function failWriter(writer, reason) {
  try { Promise.resolve(writer.fail?.(reason)).catch(noop); } catch {}
}
function mustWrite(accepted) {
  if (accepted === false) throw Object.assign(
    new RangeError('The synchronous writer has no remaining capacity'), { code: 'ERR_OUT_OF_RANGE' });
}
function pipeToSync(source, ...args) {
  const { writer, options, transforms } = pipeArgs(args, true);
  const { preventClose, preventFail, failOnIncompleteClose } = options;
  let total = 0, incomplete = false;
  try {
    for (const chunks of pipelineSync(fromSync(source), transforms)) {
      const entry = slot(chunks);
      if (chunks.length > 1 && typeof writer.writevSync === 'function') {
        mustWrite(writer.writevSync(chunks));
      } else {
        for (const chunk of chunks) {
          mustWrite(writer.writeSync(chunk));
        }
      }
      checked(entry);
      total += entry.size;
    }
    if (!preventClose && writer.endSync?.() === -1) {
      incomplete = true;
      throw badState('Writer could not close synchronously');
    }
    return total;
  } catch (error) {
    if (!preventFail && (!incomplete || failOnIncompleteClose)) failWriter(writer, error);
    throw error;
  }
}
async function pipeTo(source, ...args) {
  const { writer, options, transforms } = pipeArgs(args, false);
  const { preventClose, preventFail } = options;
  const signal = signalOf(options);
  const scope = new Iteration(signal);
  let total = 0;
  try {
    scope.check();
    const input = pipelineAsync(from(source), transforms, signal);
    for await (const chunks of scope.read(input[Symbol.asyncIterator]())) {
      const entry = slot(chunks);
      scope.check();
      let vector = false;
      if (chunks.length > 1) {
        if (typeof writer.writevSync === 'function') vector = writer.writevSync(chunks) !== false;
        if (!vector && typeof writer.writev === 'function') {
          await scope.wait(writer.writev(chunks));
          vector = true;
        }
      }
      if (!vector) {
        for (const chunk of chunks) {
          scope.check();
          if (typeof writer.writeSync !== 'function' || writer.writeSync(chunk) === false) {
            await scope.wait(writer.write(chunk));
          }
        }
      }
      checked(entry);
      total += entry.size;
    }
    scope.check();
    if (!preventClose && (typeof writer.endSync !== 'function' || writer.endSync() === -1)) {
      if (typeof writer.end === 'function') await scope.wait(writer.end());
    }
    return total;
  } catch (error) {
    if (!preventFail) failWriter(writer, error);
    throw error;
  } finally { scope.cleanup(); }
}

let enabled = false;
Object.defineProperty(Readable.prototype, toAsyncStreamable, {
  writable: true, configurable: true,
  value() {
    if (!enabled) throw typeError('ERR_STREAM_ITER_MISSING_FLAG',
      'The stream/iter API requires the --experimental-stream-iter flag');
    return readableCursor(this);
  },
});
R.enableStreamIter = () => {
  if (enabled) return;
  enabled = true;
  const protocols = {
    toStreamable, toAsyncStreamable, broadcastProtocol, shareProtocol, shareSyncProtocol, drainableProtocol,
  };
  const common = {
    push, duplex, from, fromSync, pull, pullSync, pipeTo, pipeToSync,
    bytes, text, arrayBuffer, array, dump, bytesSync, textSync, arrayBufferSync, arraySync, dumpSync,
    merge, broadcast,
  };
  const Stream = Object.freeze({ ...common, share, shareSync, tap, tapSync, ondrain, ...protocols });
  const api = {
    Stream, ...protocols, ...common, Broadcast, share, shareSync, Share, SyncShare, tap, tapSync, ondrain,
    fromReadable, fromWritable, toReadable, toReadableSync, toWritable,
  };
  let warned = false;
  Object.defineProperty(R.builtins, 'stream/iter', { enumerable: true, get() {
    if (!warned) {
      warned = true;
      process.emitWarning('stream/iter is an experimental feature and might change at any time', 'ExperimentalWarning');
    }
    return api;
  } });
  R.enableFsIter?.(api, { toChunk, vectorOf, writeSignal, parseSteps });
  R.enableZlibIter?.(api);
};

// Conversion precedes queue inspection: a getter, iterator or stringifier may
// re-enter the very writer that is currently converting its arguments.
function writeSignal(options) {
  return signalOf(dictionary(options));
}
function toChunk(value, index) {
  if (byteView(value)) return value;
  if (typeof value === 'symbol') {
    const name = index === undefined ? 'chunk' : 'chunks[' + index + ']';
    throw typeError('ERR_INVALID_ARG_TYPE', name + ' is a Symbol and cannot be converted to a string.');
  }
  return encoder.encode(String(value));
}
function vectorOf(values) {
  const iterate = object(values) && values[Symbol.iterator];
  if (typeof iterate !== 'function') {
    throw typeError('ERR_INVALID_ARG_TYPE', 'chunks cannot be converted to sequence.');
  }
  // Read the iterator method only once, including for accessor properties.
  return Array.from({ [Symbol.iterator]: () => Reflect.apply(iterate, values, []) }, toChunk);
}
function slot(chunks) {
  const sizes = chunks.map(chunk => chunk.byteLength);
  return { chunks, sizes, size:sizes.reduce((a, b) => a + b, 0) };
}
function checked(item) {
  for (let i = 0; i < item.chunks.length; i++) {
    if (item.chunks[i].byteLength !== item.sizes[i]) throw changedView();
  }
  return item.chunks;
}
function factoryOptions(opts, defaults = {}, sync = false) {
  const options = dictionary(opts);
  const rawPolicy = options.backpressure;
  const policy = rawPolicy === undefined ? defaults.policy ?? 'strict' : toStringValue(rawPolicy);
  if (!['strict', 'unbounded', 'drop-newest', 'drop-oldest'].includes(policy)) {
    throw typeError('ERR_INVALID_ARG_VALUE', "backpressure in options '" + policy +
      "' is not a valid enum value of type BackpressurePolicy.");
  }
  const rawBudget = options.budget;
  const budget = rawBudget === undefined ? defaults.budget ?? 16384 : Math.trunc(+rawBudget);
  if (!(budget >= 1 && budget <= Number.MAX_SAFE_INTEGER)) {
    const n = Number.isFinite(budget) ? Number(BigInt.asUintN(64, BigInt(budget))) : 0;
    const shown = n > 0xffffffff ? String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '_') : String(n);
    throw Object.assign(new RangeError('The value of "options.budget" is out of range. ' +
      'It must be >= 1 && <= 9007199254740991. Received ' + shown), { code:'ERR_OUT_OF_RANGE' });
  }
  return { budget, policy, signal:sync ? undefined : signalOf(options) };
}
function watchAbort(signal, cancel) {
  if (!signal) return noop;
  if (signal.aborted) { cancel(signal.reason); return noop; }
  const hook = R.builtins.events.addAbortListener(signal, () => cancel(signal.reason));
  return () => hook[Symbol.dispose]();
}
function operation(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  const result = Promise.withResolvers();
  const releaseListener = watchAbort(signal, result.reject);
  promise.then(value => { releaseListener(); result.resolve(value); },
               error => { releaseListener(); result.reject(error); });
  return result.promise;
}
function ondrain(writer) {
  const method = writer?.[drainableProtocol];
  return typeof method === 'function' ? method.call(writer) : null;
}
const writers = new WeakMap();
class PushWriter {
  constructor(state) { writers.set(this, state); }
  get canWrite() {
    const value = writers.get(this).capacity();
    return value < 0 ? null : value > 0;
  }
  write(chunk, options = undefined) {
    return writers.get(this).submit(slot([toChunk(chunk)]), false, writeSignal(options));
  }
  writev(chunks, options = undefined) {
    return writers.get(this).submit(slot(vectorOf(chunks)), false, writeSignal(options));
  }
  writeSync(chunk) { return writers.get(this).submit(slot([toChunk(chunk)]), true); }
  writevSync(chunks) { return writers.get(this).submit(slot(vectorOf(chunks)), true); }
  end(options = undefined) { return writers.get(this).end(false, writeSignal(options)); }
  endSync() { return writers.get(this).end(true); }
  fail(reason) { writers.get(this).fail(reason); }
  [drainableProtocol]() {
    if (this.canWrite === null) return null;
    if (this.canWrite) return Promise.resolve(true);
    return writers.get(this).drain();
  }
  [Symbol.dispose]() { this.fail(); }
  async [Symbol.asyncDispose]() {
    if (writers.get(this).closing) await this.end();
    else this.fail();
  }
}
class WriteQueue {
  constructor(config) {
    this.store = core.queue(config.budget, config.policy);
    this.cleanup = noop;
    this.pending = new Set();
    this.drains = new Set();
    this.closing = this.closed = this.failed = false;
  }
  connect(signal) { this.cleanup = watchAbort(signal, reason => this.fail(reason)); }
  capacity() { return this.store.capacity(); }
  drain() {
    const deferred = Promise.withResolvers();
    this.drains.add(deferred);
    return deferred.promise;
  }
  wakeDrains() {
    const capacity = this.capacity();
    if (capacity === 0) return;
    for (const waiter of this.drains) {
      if (this.failed && !this.disconnected) waiter.reject(this.reason);
      else waiter.resolve(capacity > 0);
    }
    this.drains.clear();
  }
  submit(item, sync, signal) {
    if (this.failed) return sync ? false : Promise.reject(this.reason);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const action = this.store.offer(item, item.size, this.pending.size, false);
    if (action === 'closed') return sync ? false : Promise.reject(badState('Writer is closed'));
    if (action === 'overflow') return sync ? false : Promise.reject(Object.assign(new RangeError(
      'Invalid state: Backpressure violation: too many pending writes. Await each write() call to respect backpressure.'),
      { code:'ERR_INVALID_STATE' }));
    if (action === 'wait') {
      if (sync) return false;
      const entry = { item, ...Promise.withResolvers() };
      this.pending.add(entry);
      entry.cleanup = watchAbort(signal, error => {
        this.pending.delete(entry);
        entry.reject(error);
      });
      return entry.promise;
    }
    if (action === 'accept') this.dispatch();
    return sync ? true : Promise.resolve();
  }
  promote() {
    for (const entry of this.pending) {
      if (!this.store.room()) break;
      this.pending.delete(entry);
      entry.cleanup();
      try {
        checked(entry.item);
        this.store.offer(entry.item, entry.item.size, 0, true);
        entry.resolve();
      } catch (error) { entry.reject(error); }
    }
    this.wakeDrains();
  }
  complete(acknowledged) {
    const total = this.store.finish(this.pending.size, acknowledged);
    if (total >= 0 && !this.closed) {
      this.closed = true;
      this.cleanup();
      this.ending?.resolve(total);
      this.wakeDrains();
    }
    return total;
  }
  end(sync, signal) {
    if (this.failed) return sync ? -1 : Promise.reject(this.reason);
    if (signal?.aborted) return Promise.reject(signal.reason);
    this.closing = true;
    let total = this.complete(false);
    this.dispatch();
    // A waiting broadcast consumer may acknowledge the last item during
    // dispatch, before end() has allocated its completion promise.
    if (total < 0 && this.closed) total = this.complete(true);
    if (sync) return total;
    if (this.failed) return Promise.reject(this.reason);
    if (total >= 0) return Promise.resolve(total);
    this.ending ??= Promise.withResolvers();
    return operation(this.ending.promise, signal);
  }
  fail(reason, disconnected = false) {
    if (!this.store.fail()) return;
    this.failed = true;
    this.reason = reason;
    this.disconnected = disconnected;
    this.cleanup();
    for (const entry of this.pending) {
      entry.cleanup();
      entry.reject(reason);
    }
    this.pending.clear();
    this.ending?.reject(reason);
    this.wakeDrains();
    this.dispatch();
  }
}
class PushQueue extends WriteQueue {
  constructor(config) {
    super(config);
    this.readers = new Set();
    this.connect(config.signal);
  }
  dispatch() {
    for (const pending of this.readers) {
      if (this.failed && !this.disconnected) {
        pending.reject(this.reason);
      } else if (this.store.count()) {
        const parts = [];
        try {
          while (this.store.count()) {
            for (const chunk of checked(this.store.take())) parts.push(chunk);
          }
        } catch (error) {
          this.readers.delete(pending);
          pending.reject(error);
          this.fail(error);
          return;
        }
        this.promote();
        pending.resolve(new IterResult(false, parts));
      } else if (this.closing || this.disconnected) {
        if (!this.failed) this.complete(true);
        pending.resolve(new IterResult(true));
      } else break;
      this.readers.delete(pending);
    }
  }
  disconnect() { this.fail(badState('Stream closed by consumer'), true); }
  iterator() {
    const queue = this;
    let finished = false;
    return {
      __proto__: null,
      [Symbol.asyncIterator]() { return this; },
      next() {
        if (finished) return Promise.resolve(new IterResult(true));
        const pending = Promise.withResolvers();
        queue.readers.add(pending);
        queue.dispatch();
        return pending.promise;
      },
      async return() {
        if (!finished) queue.disconnect();
        finished = true;
        return new IterResult(true);
      },
      async throw(error) {
        if (!finished) queue.fail(error);
        finished = true;
        throw error;
      },
    };
  }
}
function makePush(config, transforms = []) {
  const queue = new PushQueue(config);
  const writer = new PushWriter(queue);
  const source = asyncSeq(() => queue.iterator());
  const readable = transforms.length ?
    pipelineAsync(source, transforms, undefined, () => queue.disconnect()) : source;
  return { __proto__: null, writer, readable };
}
function push(...args) {
  const { transforms, options } = steps(args, true);
  return makePush(factoryOptions(options), transforms);
}
function duplex(options = undefined) {
  const opts = dictionary(options);
  const common = factoryOptions(opts);
  const a = makePush(factoryOptions(opts.a, common));
  const b = makePush(factoryOptions(opts.b, common));
  const cleanup = watchAbort(common.signal, error => { a.writer.fail(error); b.writer.fail(error); });
  function channel(outgoing, incoming) {
    let promise;
    const close = () => {
      if (promise) return promise;
      const state = writers.get(outgoing.writer);
      const end = state.disconnected ? Promise.resolve() : outgoing.writer.end();
      writers.get(incoming.writer).disconnect();
      promise = end.then(noop).finally(cleanup);
      return promise;
    };
    return { __proto__: null, writer:outgoing.writer, readable:incoming.readable,
      close, [Symbol.asyncDispose]:close };
  }
  return [channel(a, b), channel(b, a)];
}

// Merge keeps at most one read per source outstanding. A completed source can
// surface errors from its cleanup; a blocked source must not delay shutdown.
function merge(...inputs) {
  const last = inputs[inputs.length - 1];
  let signal;
  if (object(last) && !last[Symbol.asyncIterator] && !last[Symbol.iterator] &&
      !last[toStreamable] && !last[toAsyncStreamable] && !scalar(last)) {
    signal = signalOf(dictionary(inputs.pop()));
  }
  return asyncSeq(async function*() {
    const scope = new Iteration(signal);
    const active = new Set(), ready = [];
    let wake, failed = false;
    function start(slot) {
      slot.pending = true;
      function post(result) {
        slot.pending = false;
        if (!active.has(slot)) return;
        ready.push({ slot, result });
        wake?.resolve();
      }
      let pending;
      try { pending = slot.cursor.next(); }
      catch (error) { post({ error }); return; }
      Promise.resolve(pending).then(value => post({ value }), error => post({ error }));
    }
    try {
      scope.check();
      for (const input of inputs) {
        const direct = !input?.[toStreamable] && !input?.[toAsyncStreamable] &&
          typeof input?.[Symbol.asyncIterator] === 'function';
        const source = direct ? input : from(input);
        const slot = { cursor:source[Symbol.asyncIterator]() };
        active.add(slot);
        start(slot);
      }
      while (active.size) {
        scope.check();
        if (!ready.length) {
          wake = Promise.withResolvers();
          await scope.wait(wake.promise);
          wake = undefined;
        }
        const { slot, result } = ready.shift();
        if ('error' in result) throw result.error;
        if (result.value.done) { active.delete(slot); continue; }
        yield* collectAsync(result.value.value, scope);
        scope.check();
        start(slot);
      }
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      scope.cleanup();
      const cleanup = [];
      for (const slot of active) {
        if (failed || slot.pending) release(slot.cursor);
        else {
          try { cleanup.push(slot.cursor.return?.()); }
          catch (error) { cleanup.push(Promise.reject(error)); }
        }
      }
      active.clear();
      if (cleanup.length) await Promise.all(cleanup);
    }
  });
}

const readableAdapters = new WeakMap();
const required = (stream, methods) => methods.every(name => typeof stream?.[name] === 'function');
function fromReadable(stream) {
  if (readableAdapters.has(stream)) return readableAdapters.get(stream);
  const protocol = stream?.[toAsyncStreamable];
  let adapter;
  if (typeof protocol === 'function') adapter = protocol.call(stream);
  else {
    if (!required(stream, ['read', 'pipe', 'destroy', 'on', 'removeListener'])) {
      throw invalid('readable', 'an instance of Readable', stream);
    }
    adapter = readableCursor(stream);
  }
  readableAdapters.set(stream, adapter);
  return adapter;
}
function readableCursor(stream) {
  let started = false, done = false, ended = false, failed = false, reason;
  let waiting, pumping = false;
  const reads = new Set();
  const scope = new Iteration();
  const finishResult = value => ({ done:true, value });
  function wake() { waiting?.resolve(); }
  function end() { ended = true; wake(); }
  function fail(error) { failed = true; reason = error; wake(); }
  function close() {
    if (!ended && !failed && !stream.readableEnded) {
      fail(stream.errored ?? Object.assign(new Error('Premature close'), { code:'ERR_STREAM_PREMATURE_CLOSE' }));
    }
    wake();
  }
  function initialize() {
    started = true;
    stream.on('readable', wake);
    stream.on('end', end);
    stream.on('error', fail);
    stream.on('close', close);
    if (stream.errored && (!stream.destroyed || stream._readableState?.errorEmitted)) fail(stream.errored);
    if (stream.readableEnded) end();
    if (stream.closed) close();
  }
  function shutdown(destroy) {
    done = true;
    if (started) {
      stream.removeListener('readable', wake);
      stream.removeListener('end', end);
      stream.removeListener('error', fail);
      stream.removeListener('close', close);
    }
    if (destroy && !stream.destroyed && !ended) stream.destroy();
    for (const request of reads) request.resolve(finishResult());
    reads.clear();
    wake();
    scope.stop(stopError());
  }
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      if (!started) initialize();
      for (const request of reads) {
        const parts = [];
        while (!done && !failed && !ended) {
          waiting = Promise.withResolvers();
          const value = stream.read();
          if (value === null) {
            if (ended || failed || done || parts.length) break;
            await waiting.promise;
            continue;
          }
          const chunk = scalar(value);
          if (chunk) parts.push(chunk);
          else {
            for await (const group of collectAsync(value, scope)) {
              for (const item of group) parts.push(item);
            }
          }
          if (parts.length >= core.batchSize || !stream.readableLength) break;
        }
        waiting = undefined;
        if (parts.length && !done) request.resolve({ done:false, value:parts });
        else if (failed) throw reason;
        else { shutdown(false); return; }
        reads.delete(request);
      }
    } catch (error) {
      for (const request of reads) request.reject(error);
      shutdown(!failed);
    } finally { pumping = false; }
  }
  return {
    [Symbol.asyncIterator]() { return this; },
    [trusted]:true, stream,
    next() {
      if (done) return Promise.resolve(finishResult());
      const request = Promise.withResolvers();
      reads.add(request);
      void pump();
      return request.promise;
    },
    async return(value) {
      if (!done) shutdown(true);
      return finishResult(value);
    },
    async throw(error) {
      if (!done) shutdown(true);
      throw error;
    },
  };
}

// A subscriber registers when push()/pull() is called, before iteration.
// A shared entry is released only after all attached readers have advanced.
// Detached readers never retain pending callbacks in the hub.
class Subscribers {
  constructor(store, notify) {
    this.store = store;
    this.notify = notify;
    this.live = new Set();
  }
  add(signal) {
    const reader = { position:this.store.first(), pending:new Set(), cleanup:noop, done:false, failed:false };
    this.live.add(reader);
    reader.cleanup = watchAbort(signal, reason => {
      this.detach(reader, true, reason);
      this.notify();
    });
    return reader;
  }
  trim() {
    this.store.trim(Array.from(this.live, item => item.position));
  }
  detach(reader, failed, reason) {
    if (!this.live.delete(reader)) return;
    reader.cleanup();
    reader.done = true;
    reader.failed = failed;
    reader.reason = reason;
    for (const request of reader.pending) {
      if (failed) request.reject(reason);
      else request.resolve(new IterResult(true));
    }
    reader.pending.clear();
    this.trim();
  }
  stop(failed, reason) {
    for (const reader of this.live) this.detach(reader, failed, reason);
  }
  read(reader) {
    reader.position = Math.max(reader.position, this.store.first());
    const entry = this.store.lookup(reader.position);
    if (entry == null) return;
    const value = checked(entry);
    reader.position++;
    return new IterResult(false, value);
  }
  drain(ended, failed, reason) {
    let demand = false;
    for (const reader of this.live) {
      for (const request of reader.pending) {
        const result = this.read(reader);
        if (!result) {
          if (ended) this.detach(reader, failed, reason);
          else demand = true;
          break;
        }
        reader.pending.delete(request);
        request.resolve(result);
      }
    }
    this.trim();
    return demand;
  }
  subscribe(reader, transforms) {
    const close = () => {
      this.detach(reader, false);
      this.notify();
      return new IterResult(true);
    };
    const group = this;
    const source = asyncSeq(() => ({
      __proto__: null,
      [Symbol.asyncIterator]() { return this; },
      next() {
        if (reader.failed) return Promise.reject(reader.reason);
        if (reader.done) return Promise.resolve(new IterResult(true));
        const request = Promise.withResolvers();
        reader.pending.add(request);
        group.notify();
        return request.promise;
      },
      async return() { return close(); },
      async throw() { return close(); },
    }));
    return transforms.length ? pipelineAsync(source, transforms, undefined, close) : source;
  }
}
class BroadcastWriter extends PushWriter {}
class BroadcastQueue extends WriteQueue {
  constructor(config) {
    super(config);
    this.policy = config.policy;
    this.group = new Subscribers(this.store, () => this.dispatch());
    this.connect(config.signal);
  }
  complete() {
    const total = this.store.endBroadcast(this.pending.size, this.group.live.size);
    if (total >= 0 && !this.closed) {
      this.closed = true;
      this.cleanup();
      this.ending?.resolve(total);
      this.wakeDrains();
    }
    return total;
  }
  dispatch() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (true) {
        if (this.failed || this.cancelled) {
          this.group.stop(this.failed, this.reason);
          if (this.reader) release(this.reader);
          break;
        }
        const waiting = this.group.drain(this.closing && !this.pending.size, false);
        this.promote();
        if (this.closing && !this.group.live.size) this.complete();
        if (!waiting || !this.store.count() || this.pending.size && !this.store.room()) break;
        if (![...this.group.live].some(r => r.pending.size && r.position < this.store.first() + this.store.count())) break;
      }
    } catch (error) {
      this.fail(error);
      this.group.stop(true, error);
    } finally { this.pumping = false; }
  }
  cancel(errors) {
    if (errors.length) return this.fail(errors[0]);
    this.cancelled = true;
    this.closing = true;
    for (const entry of this.pending) {
      entry.cleanup();
      entry.reject(badState('Stream closed by consumer'));
    }
    this.pending.clear();
    this.dispatch();
    this.store.trim([this.store.first() + this.store.count()]);
    this.complete();
  }
}
const broadcasts = new WeakMap();
class BroadcastImpl {
  constructor(queue) { broadcasts.set(this, queue); }
  get backpressurePolicy() { return broadcasts.get(this).policy; }
  get consumerCount() { return broadcasts.get(this).group.live.size; }
  push(...args) {
    const queue = broadcasts.get(this);
    const { transforms, options } = steps(args, true);
    const reader = queue.group.add(signalOf(options));
    if (queue.failed || queue.cancelled) queue.group.detach(reader, queue.failed, queue.reason);
    return queue.group.subscribe(reader, transforms);
  }
  cancel(...reasons) { broadcasts.get(this).cancel(reasons); }
  [Symbol.dispose]() { this.cancel(); }
  [broadcastProtocol]() { return this; }
}
function broadcast(options = undefined) {
  const queue = new BroadcastQueue(factoryOptions(options, { budget:65536 }));
  return { __proto__: null, writer:new BroadcastWriter(queue), broadcast:new BroadcastImpl(queue) };
}
function protocolResult(protocol, output) {
  if (!object(output)) throw typeError('ERR_INVALID_RETURN_VALUE',
    'Expected an object to be returned from ' + String(protocol));
  return output;
}
const Broadcast = {
  from(input, options = undefined) {
    const convert = input?.[broadcastProtocol];
    if (typeof convert === 'function') return protocolResult(broadcastProtocol, convert.call(input, options));
    const source = from(input);
    const pair = broadcast(options);
    const { writer } = pair;
    const queue = writers.get(writer);
    if (queue.failed) return pair;
    const reader = queue.reader = source[Symbol.asyncIterator]();
    void (async () => {
      try {
        for (;;) {
          const result = await reader.next();
          if (queue.cancelled || queue.failed) return;
          if (result.done) { writer.endSync(); return; }
          if (!writer.writevSync(result.value)) await writer.writev(result.value);
        }
      } catch (error) { if (!queue.cancelled) writer.fail(error); }
      finally { queue.reader = undefined; }
    })();
    return pair;
  },
};

// Sharing is demand-driven. Keep one outstanding source read for all readers.
// Source failures follow buffered items. Explicit cancellation discards them.
function overflow() {
  return Object.assign(new RangeError('The shared stream has exhausted its byte budget'),
    { code:'ERR_OUT_OF_RANGE' });
}
class ShareQueue {
  constructor(source, config, sync) {
    this.sync = sync;
    this.source = source;
    this.store = core.queue(config.budget, config.policy);
    this.group = new Subscribers(this.store, () => this.dispatch());
    this.cleanup = noop;
    this.cleanup = watchAbort(config.signal, error => this.cancel([error]));
  }
  add(signal) {
    const reader = this.group.add(signal);
    if (this.cancelled) this.group.detach(reader, this.failed, this.reason);
    return reader;
  }
  cancel(errors) {
    if (this.cancelled) return;
    this.cancelled = true;
    this.ended = true;
    this.failed = errors.length !== 0;
    this.reason = errors[0];
    this.cleanup();
    this.group.stop(this.failed, this.reason);
    this.store.fail();
    this.buffered = undefined;
    if (this.iterator) release(this.iterator);
  }
  sourceError(reason) {
    this.ended = this.failed = true;
    this.reason = reason;
  }
  stage(result) {
    if (this.cancelled) return;
    if (result.done) { this.ended = true; return; }
    this.buffered = slot(result.value);
    this.offset = 0;
  }
  transfer() {
    const batch = this.buffered;
    const end = this.store.sourceBatchEnd(batch.sizes, this.offset);
    const item = this.offset === 0 && end === batch.chunks.length ? batch :
      slot(checked(batch).slice(this.offset, end));
    this.store.offer(item, item.size, 0, false);
    this.offset = end;
    if (end === batch.chunks.length) this.buffered = undefined;
  }
  readSync(reader) {
    if (reader.failed) throw reader.reason;
    if (reader.done) return new IterResult(true);
    if (this.reading) throw badState('Cannot read a shared source reentrantly');
    for (;;) {
      let result;
      try { result = this.group.read(reader); }
      catch (error) { this.cancel([error]); throw error; }
      if (result) { this.group.trim(); return result; }
      if (this.ended) {
        this.group.detach(reader, false);
        if (this.failed) throw this.reason;
        return new IterResult(true);
      }
      if (this.store.shareAction() === 'overflow') {
        this.group.detach(reader, false);
        throw overflow();
      }
      this.reading = true;
      try {
        if (!this.buffered) {
          this.iterator ??= this.source[Symbol.iterator]();
          this.stage(this.iterator.next());
        }
        if (this.buffered) this.transfer();
      } catch (error) {
        this.sourceError(error);
      } finally { this.reading = false; }
    }
  }
  wantRead() {
    const action = this.store.shareAction();
    if (action === 'read') return true;
    if (action === 'overflow') {
      for (const reader of this.group.live) {
        if (!reader.pending.size) continue;
        for (const request of reader.pending) request.reject(overflow());
        reader.pending.clear();
        this.group.detach(reader, false);
      }
    }
    return false;
  }
  async dispatch() {
    if (this.sync || this.pumping || this.cancelled) return;
    this.pumping = true;
    try {
      while (!this.cancelled) {
        const demand = this.group.drain(this.ended, this.failed, this.reason);
        if (this.ended && !this.group.live.size) this.cleanup();
        if (this.ended || !demand || !this.wantRead()) break;
        if (!this.buffered) {
          try {
            this.iterator ??= this.source[Symbol.asyncIterator]();
            this.stage(await this.iterator.next());
          } catch (error) { this.sourceError(error); }
        }
        if (this.buffered) this.transfer();
      }
    } catch (error) { this.cancel([error]); }
    finally { this.pumping = false; }
  }
}
const shares = new WeakMap();
class ShareImpl {
  constructor(queue) { shares.set(this, queue); }
  get consumerCount() { return shares.get(this).group.live.size; }
  pull(...args) {
    const queue = shares.get(this);
    const { transforms, options } = steps(args, true);
    return queue.group.subscribe(queue.add(signalOf(options)), transforms);
  }
  cancel(...reasons) { shares.get(this).cancel(reasons); }
  [Symbol.dispose]() { this.cancel(); }
  [shareProtocol]() { return this; }
}
class SyncShareImpl {
  constructor(queue) { shares.set(this, queue); }
  get consumerCount() { return shares.get(this).group.live.size; }
  pull(...args) {
    const queue = shares.get(this);
    const { transforms } = steps(args, false);
    const reader = queue.add();
    const close = () => {
      queue.group.detach(reader, false);
      return new IterResult(true);
    };
    const source = syncSeq(() => ({
      __proto__: null,
      [Symbol.iterator]() { return this; },
      next() { return queue.readSync(reader); },
      return:close, throw:close,
    }));
    return pipelineSync(source, transforms);
  }
  cancel(...reasons) { shares.get(this).cancel(reasons); }
  [Symbol.dispose]() { this.cancel(); }
  [shareSyncProtocol]() { return this; }
}
function share(source, options = undefined) {
  const config = factoryOptions(options, { budget:65536 });
  return new ShareImpl(new ShareQueue(from(source), config, false));
}
function shareSync(source, options = undefined) {
  const config = factoryOptions(options, { budget:65536 }, true);
  if (config.policy !== 'strict' && config.policy !== 'drop-oldest') {
    throw typeError('ERR_INVALID_ARG_VALUE', 'Synchronous consumers cannot wait for backpressure');
  }
  return new SyncShareImpl(new ShareQueue(fromSync(source), config, true));
}
const Share = {
  from(input, options = undefined) {
    const convert = input?.[shareProtocol];
    if (typeof convert === 'function') return protocolResult(shareProtocol, convert.call(input, options));
    return share(input, options);
  },
};
const SyncShare = {
  fromSync(input, options = undefined) {
    const convert = input?.[shareSyncProtocol];
    if (typeof convert === 'function') return protocolResult(shareSyncProtocol, convert.call(input, options));
    return shareSync(input, options);
  },
};

function streamOptions(options, sync) {
  const opts = dictionary(options);
  const size = opts.highWaterMark;
  if (size !== undefined) {
    if (typeof size !== 'number') throw invalid('options.highWaterMark', 'of type number', size);
    if (!Number.isSafeInteger(size) || size < 0) throw Object.assign(
      new RangeError('The value of "options.highWaterMark" is out of range.'), { code:'ERR_OUT_OF_RANGE' });
  }
  return { highWaterMark:size ?? 65536, signal:sync ? undefined : signalOf(opts, true) };
}
function classicError(reason) {
  try { if (reason instanceof Error) return reason; } catch {}
  if (!reason) return Object.assign(new Error('Promise was rejected with a falsy value'),
    { code:'ERR_FALSY_VALUE_REJECTION', reason });
  let message;
  try { message = String(reason); } catch { message = 'Operation failed'; }
  return Object.assign(new Error(message), { code:'ERR_OPERATION_FAILED', reason });
}
function classicReadable(source, options, sync) {
  const method = source?.[sync ? Symbol.iterator : Symbol.asyncIterator];
  if (typeof method !== 'function') throw invalid('source',
    sync ? 'an instance of Iterable' : 'an instance of AsyncIterable', source);
  const config = streamOptions(options, sync);
  const iterator = method.call(source);
  let active = false, ended = false, parts = [], offset = 0;
  function refill(stream, result) {
    if (result.done) {
      ended = true;
      stream.push(null);
      return false;
    }
    parts = result.value;
    offset = 0;
    if (!Array.isArray(parts)) throw invalid('batch', 'an instance of Array', parts);
    return true;
  }
  function forward(stream) {
    while (!stream.destroyed && offset < parts.length) {
      const part = parts[offset++];
      if (!byteView(part)) throw invalid('chunk', 'an instance of Uint8Array', part);
      if (!stream.push(part)) return false;
    }
    return !stream.destroyed;
  }
  function readSync() {
    if (active || ended) return;
    active = true;
    try {
      while (forward(this) && refill(this, iterator.next())) { /* demand remains */ }
    } catch (error) { this.destroy(classicError(error)); }
    finally { active = false; }
  }
  async function readAsync() {
    if (active || ended) return;
    active = true;
    try {
      while (forward(this)) {
        const result = await iterator.next();
        if (this.destroyed || !refill(this, result)) break;
      }
    } catch (error) { this.destroy(classicError(error)); }
    finally { active = false; }
  }
  return new Readable({
    ...config,
    read:sync ? readSync : readAsync,
    destroy(error, done) {
      parts = [];
      if (ended) return done(error);
      ended = true;
      const failed = reason => done(error ?? classicError(reason));
      try {
        const result = iterator.return?.();
        if (sync) done(error);
        else Promise.resolve(result).then(() => done(error), failed);
      } catch (reason) { failed(reason); }
    },
  });
}
function toReadable(source, options = undefined) { return classicReadable(source, options, false); }
function toReadableSync(source, options = undefined) { return classicReadable(source, options, true); }

// A classic stream callback cannot convey a falsy rejection. Keep the
// unwrapped reason local to this adapter, even if callbacks mutate its Error.
function toWritable(writer) {
  if (typeof writer?.write !== 'function') throw invalid('writer', 'an instance of Writer', writer);
  const wrappers = new WeakMap();
  let finished = false;
  function reject(callback, reason) {
    const error = classicError(reason);
    if (error !== reason) wrappers.set(error, reason);
    callback(error);
  }
  function invoke(callback, action) {
    let result;
    try { result = action(); }
    catch (reason) { result = Promise.reject(reason); }
    Promise.resolve(result).then(() => callback(), error => reject(callback, error));
  }
  const options = {
    write(chunk, encoding, callback) {
      invoke(callback, () => {
        if (typeof writer.writeSync === 'function' && writer.writeSync(chunk)) return;
        return writer.write(chunk);
      });
    },
    final(callback) {
      invoke(error => { finished = !error; callback(error); }, () => {
        if (typeof writer.endSync === 'function' && writer.endSync() >= 0) return;
        return writer.end?.();
      });
    },
    destroy(error, done) {
      if (finished) return done(error);
      invoke(failure => done(error ?? failure), () => {
        if (typeof writer.fail === 'function') {
          if (!error) return writer.fail();
          return writer.fail(wrappers.has(error) ? wrappers.get(error) : error);
        }
        if (typeof writer[Symbol.dispose] === 'function') return writer[Symbol.dispose]();
        return writer[Symbol.asyncDispose]?.();
      });
    },
  };
  if (typeof writer.writev === 'function' || typeof writer.writevSync === 'function') {
    options.writev = (records, callback) => {
      const chunks = records.map(record => record.chunk);
      invoke(callback, () => {
        if (typeof writer.writevSync === 'function' && writer.writevSync(chunks)) return;
        if (typeof writer.writev === 'function') return writer.writev(chunks);
        return chunks.reduce((p, chunk) => p.then(() => writer.write(chunk)), Promise.resolve());
      });
    };
  }
  return new Writable(options);
}

const writableAdapters = new WeakMap();
function fromWritable(stream, options = undefined) {
  if (!required(stream, ['write','end','destroy','on','removeListener'])) {
    throw invalid('writable', 'an instance of Writable', stream);
  }
  if (stream.writableObjectMode) throw Object.assign(
    new Error('Invalid state: Cannot create a stream/iter Writer from an object-mode Writable'),
    { code:'ERR_INVALID_STATE' });
  const raw = dictionary(options).backpressure;
  const policy = raw === undefined ? 'strict' : toStringValue(raw);
  if (!['strict','unbounded','drop-newest'].includes(policy)) {
    throw typeError('ERR_INVALID_ARG_VALUE', "The property 'options.backpressure' " +
      (policy === 'drop-oldest' ? 'drop-oldest is not supported for classic stream.Writable' :
        "must be one of: 'strict', 'unbounded', 'drop-oldest', 'drop-newest'") + ". Received '" + policy + "'");
  }
  let adapters = writableAdapters.get(stream);
  if (!adapters) writableAdapters.set(stream, adapters = new Map());
  if (!adapters.has(policy)) adapters.set(policy, adaptWritable(stream, policy));
  return adapters.get(policy);
}
function adaptWritable(stream, policy) {
  const writes = new Set(), drains = new Set();
  let failed = !!stream.errored, reason = stream.errored;
  let written = 0, ending, submittedEnd = false, flushing = false, blocked = false;
  let finished = !!stream.writableFinished;
  let closed = finished || !!stream.closed;
  const afterEnd = () => typeError('ERR_STREAM_WRITE_AFTER_END', 'write after end');
  function unwire() {
    stream.removeListener('drain', drain);
    stream.removeListener('finish', finish);
    stream.removeListener('close', close);
    stream.removeListener('error', onError);
  }
  function capacity() {
    if (failed || ending || closed || stream.destroyed || stream.writableEnded) return null;
    return !blocked && !writes.size && !stream.writableNeedDrain;
  }
  function wake() {
    const ready = capacity();
    if (ready === false) return;
    for (const deferred of drains) {
      if (failed) deferred.reject(reason);
      else deferred.resolve(ready === true);
    }
    drains.clear();
  }
  function rejectWrites(error) {
    for (const entry of writes) {
      entry.cleanup();
      entry.reject(error);
    }
    writes.clear();
  }
  function remember(error) {
    if (!failed) { failed = true; reason = error; }
    rejectWrites(reason);
    ending?.reject(reason);
    wake();
  }
  function onError(error) { remember(error); unwire(); }
  function finish() {
    closed = finished = true;
    rejectWrites(stopError());
    ending?.resolve(written);
    wake();
    unwire();
  }
  function close() {
    if (stream.writableFinished) return finish();
    closed = true;
    rejectWrites(stopError());
    ending?.reject(stopError());
    wake();
    unwire();
  }
  function fail(error) {
    if (failed || closed) return;
    remember(error);
    try { stream.destroy(classicError(error)); }
    catch (failure) { unwire(); throw failure; }
  }
  function waitForDrain() {
    if (!blocked) {
      blocked = true;
      stream.on('drain', drain);
    }
  }
  function drain() {
    blocked = false;
    stream.removeListener('drain', drain);
    flush();
  }
  function commit(entry) {
    const chunks = checked(entry.item);
    const cork = chunks.length > 1 && typeof stream.cork === 'function' && typeof stream.uncork === 'function';
    if (cork) stream.cork();
    try {
      for (const chunk of chunks) {
        const open = stream.write(chunk);
        if (failed) throw reason;
        if (open === false) waitForDrain();
      }
    } finally { if (cork) stream.uncork(); }
    if (failed) throw reason;
    written += entry.item.size;
  }
  function flush() {
    if (flushing || failed || closed) return;
    flushing = true;
    try {
      if (stream.writableNeedDrain) waitForDrain();
      for (const entry of writes) {
        if (blocked || failed || stream.destroyed || stream.writableEnded) break;
        writes.delete(entry);
        entry.cleanup();
        try { commit(entry); entry.resolve(); }
        catch (error) { entry.reject(error); }
      }
      if (ending && !writes.size && !submittedEnd && !failed && !stream.writableEnded) {
        submittedEnd = true;
        try { stream.end(); } catch (error) {
          try { fail(error); } catch {}
        }
      }
      wake();
    } finally { flushing = false; }
  }
  function submit(item, options) {
    const signal = writeSignal(options);
    if (!failed && stream.errored) remember(stream.errored);
    if (failed) return Promise.reject(reason);
    if (capacity() === null) return Promise.reject(afterEnd());
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!item.chunks.length) return Promise.resolve();
    if (!capacity()) {
      const action = core.pressure(policy, writes.size);
      if (action === 'drop') { written += item.size; return Promise.resolve(); }
      if (action === 'overflow') {
        return Promise.reject(badState('Backpressure violation: too many pending writes'));
      }
    }
    const entry = { item, ...Promise.withResolvers() };
    writes.add(entry);
    entry.cleanup = watchAbort(signal, error => {
      writes.delete(entry);
      entry.reject(error);
      flush();
    });
    flush();
    return entry.promise;
  }
  // The close state is set before the scheduled error and close events.
  if (!closed || (failed && stream._writableState?.errorEmitted === false)) {
    stream.on('finish', finish);
    stream.on('error', onError);
    stream.on('close', close);
    if (stream.writableNeedDrain && !failed) waitForDrain();
  }
  return {
    __proto__: null,
    get canWrite() { return capacity(); },
    writeSync(value) { toChunk(value); return false; },
    writevSync(values) { vectorOf(values); return false; },
    write(value, options = undefined) { return submit(slot([toChunk(value)]), options); },
    writev(values, options = undefined) { return submit(slot(vectorOf(values)), options); },
    endSync() { return -1; },
    end(options = undefined) {
      const signal = writeSignal(options);
      if (!failed && stream.errored) remember(stream.errored);
      if (failed) return Promise.reject(reason);
      if (finished) return Promise.resolve(written);
      if (closed) return Promise.reject(stopError());
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (!ending) {
        ending = Promise.withResolvers();
        flush();
      }
      return operation(ending.promise, signal);
    },
    fail,
    [drainableProtocol]() {
      const ready = capacity();
      if (ready === null) return null;
      if (ready) return Promise.resolve(true);
      const deferred = Promise.withResolvers();
      drains.add(deferred);
      return deferred.promise;
    },
    [Symbol.dispose]() { fail(); },
    async [Symbol.asyncDispose]() { if (ending) await ending.promise; else fail(); },
  };
}
