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
function signalOf(options) {
  const signal = options.signal;
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw invalid('options.signal', 'an instance of AbortSignal', signal);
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
  if (batch(value) && !value[toStreamable]) { yield* split(value); return; }
  let group = [];
  for (const chunk of flatten(value, name)) {
    group.push(chunk);
    if (group.length === core.batchEnd(0, 129)) { yield group; group = []; }
  }
  if (group.length) yield group;
}
function* normalizeSync(source) {
  let group = [];
  for (const value of source) {
    if (byteView(value)) {
      group.push(value);
      if (group.length === core.batchEnd(0, 129)) { yield group; group = []; }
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
    this.controller?.abort(reason);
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
  if (batch(value)) { yield* split(value); return; }
  if (typeof value?.[Symbol.iterator] !== 'function') throw sourceError(name, value, true);
  let group = [];
  for (const item of value) {
    if (byteView(item)) {
      group.push(item);
      if (group.length === core.batchEnd(0, 129)) { yield group; group = []; }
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
      if (group.length === core.batchEnd(0, 129)) { yield group; group = []; }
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
