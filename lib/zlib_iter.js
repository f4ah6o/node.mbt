// Iterable transforms are enabled together with stream/iter. Each consumption
// owns one codec. Sync and async paths use the same sequence of bounded calls.
const Z = R.zlibCore;
const B = R.zlibBatches;
const empty = Buffer.alloc(0);

function* operations(engine, batch, parts) {
  const finish = parts === null;
  if (!B.begin(batch, finish)) return;
  const flush = finish ? Z.finish(engine.mode) : 0;
  let output = [];
  for (let input of finish ? [empty] : parts) {
    const pump = Z.pump(engine.mode, flush, Infinity, false);
    for (;;) {
      const result = yield { input, flush, width: B.available(batch) };
      const action = R.zlibIterResult(engine, pump, result);
      const bytes = result.bytes;
      if (bytes.length) {
        output.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        if (B.accept(batch, bytes.length)) {
          B.drain(batch);
          yield output;
          output = [];
        }
      }
      if (action !== 'again') break;
      input = null;
    }
  }
  if (output.length) {
    B.drain(batch);
    yield output;
  }
}

function* transformSync(name, opts, source) {
  const engine = R.zlibIterOpen(name, opts);
  try {
    const batch = B.create(engine.width);
    for (const parts of source) {
      const plan = operations(engine, batch, parts);
      let result;
      for (;;) {
        const { done, value } = plan.next(result);
        if (done) break;
        if (Array.isArray(value)) {
          yield value;
          result = undefined;
        } else {
          result = H.zlibStep(engine.handle, value.input, value.flush, value.width);
        }
      }
    }
  } catch (err) {
    if (err?.errno !== undefined && R.zlibSyncError) {
      throw R.zlibSyncError(engine.handle, () => err);
    }
    throw err;
  } finally { H.zlibClose(engine.handle); }
}

function step(handle, op) {
  return new Promise((resolve, reject) => {
    H.zlibStep(handle, op.input, op.flush, op.width,
      (error, result) => error ? reject(error) : resolve(result));
  });
}

// Keep at most one source read in flight. A rejected read is observed even
// when the consumer returns before its result is needed.
function prefetch(reader) {
  let next;
  try { next = Promise.resolve(reader.next()); }
  catch (error) { next = Promise.reject(error); }
  next.catch(() => {});
  return next;
}
async function* transformAsync(name, opts, source, signal) {
  signal?.throwIfAborted();
  const engine = R.zlibIterOpen(name, opts);
  let reader;
  try {
    const batch = B.create(engine.width);
    reader = source[Symbol.asyncIterator]?.() ?? source[Symbol.iterator]();
    let next = prefetch(reader);
    for (;;) {
      const part = await next;
      signal?.throwIfAborted();
      if (!part.done) next = prefetch(reader);
      const plan = operations(engine, batch, part.done ? null : part.value);
      let result;
      for (;;) {
        signal?.throwIfAborted();
        const { done, value } = plan.next(result);
        if (done) break;
        if (Array.isArray(value)) {
          yield value;
          result = undefined;
        } else {
          result = await step(engine.handle, value);
        }
      }
      if (part.done) break;
    }
  } finally {
    H.zlibClose(engine.handle);
    // A generator queues return() behind its outstanding next(), which may
    // never settle. Close the codec immediately and observe cleanup separately.
    try { Promise.resolve(reader?.return?.()).catch(() => {}); } catch {}
  }
}

R.enableZlibIter = function enableZlibIter() {
  if (Object.hasOwn(R.builtins, 'zlib/iter')) return;
  const api = {};
  const formats = {
    Gzip: ['Gzip', 'Gunzip'],
    Deflate: ['Deflate', 'Inflate'],
    Brotli: ['BrotliCompress', 'BrotliDecompress'],
    Zstd: ['ZstdCompress', 'ZstdDecompress'],
  };
  for (const decompress of [false, true]) {
    for (const sync of [false, true]) {
      for (const [format, pair] of Object.entries(formats)) {
        const mode = pair[decompress ? 1 : 0];
        const key = (decompress ? 'decompress' : 'compress') + format + (sync ? 'Sync' : '');
        api[key] = { [key](options = {}) {
          if (!options || typeof options !== 'object' || Array.isArray(options)) {
            throw R.invalidArgType('options', 'object', options);
          }
          const op = Object.create(null);
          if (sync) {
            op.transform = function* transform(source) {
              yield* transformSync(mode, options, source);
            };
          } else {
            if (R.streamIterValidated) op[R.streamIterValidated] = true;
            op.transform = async function* transform(source, config) {
              yield* transformAsync(mode, options, source, config?.signal);
            };
          }
          return op;
        } }[key];
      }
    }
  }
  let warned = false;
  Object.defineProperty(R.builtins, 'zlib/iter', { enumerable: true, get() {
    if (!warned) {
      warned = true;
      process.emitWarning('zlib/iter is an experimental feature and might change at any time',
        'ExperimentalWarning');
    }
    return api;
  } });
};
