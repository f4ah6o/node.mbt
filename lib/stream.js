// Dynamic stream interfaces. Queue accounting, pull sizes, backpressure,
// dispatch and lifecycle decisions are in src/stream.
const core = R.streamCore;
if (!Array.fromAsync) {
  Object.defineProperty(Array, 'fromAsync', {
    configurable: true, writable: true,
    value: async function fromAsync(source, map = undefined, thisArg = undefined) {
      if (source == null) throw new TypeError('Cannot convert undefined or null to object');
      if (map !== undefined && typeof map !== 'function') throw new TypeError('Invalid map function');
      const Ctor = typeof this === 'function' && this.prototype ? this : Array;
      const iterable = source[Symbol.asyncIterator] != null || source[Symbol.iterator] != null;
      const length = iterable ? 0 : Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(+source.length) || 0));
      const output = iterable ? new Ctor() : new Ctor(length);
      let index = 0;
      if (iterable) {
        for await (const item of source) {
          output[index] = map === undefined ? item : await map.call(thisArg, item, index);
          index++;
        }
      } else {
        for (; index < length; index++) {
          const item = await source[index];
          output[index] = map === undefined ? item : await map.call(thisArg, item, index);
        }
      }
      output.length = index;
      return output;
    },
  });
}
const EventEmitter = R.builtins.events;
const next = (fn, ...args) => process.nextTick(fn, ...args);
const noop = () => {};
const coded = (code, text, Kind = Error) => R.codedError(new Kind(text), code);
const invalid = (name, type) =>
  coded('ERR_INVALID_ARG_TYPE', 'The "' + name + '" argument must be ' + type, TypeError);
const invalidChunk = value =>
  R.invalidArgType('chunk', 'string or an instance of Buffer, TypedArray, or DataView', value);
const destroyedError = operation =>
  coded('ERR_STREAM_DESTROYED', 'Cannot call ' + operation + ' after a stream was destroyed');
const prematureClose = () => coded('ERR_STREAM_PREMATURE_CLOSE', 'Premature close');
const notImplemented = method =>
  coded('ERR_METHOD_NOT_IMPLEMENTED', 'The ' + method + '() method is not implemented');
const multipleCallback = () => coded('ERR_MULTIPLE_CALLBACK', 'Callback called multiple times');
const disposal = Symbol.dispose;
const asyncDispose = Symbol.asyncDispose;
const connection = Symbol('stream.connection');
const abortCleanup = Symbol('stream.abortCleanup');
const constructing = Symbol('stream.constructing');
const pendingDestroy = Symbol('stream.destroy');
const onDispose = Symbol('stream.dispose');
const onEndCallbacks = Symbol('stream.endCallbacks');
const cancellingWrites = Symbol('stream.cancellingWrites');
const writeTick = Symbol('stream.writeTick');
const drainTransform = Symbol('stream.drainTransform');
const byteView = view => Buffer.isBuffer(view)
  ? view : Buffer.from(view.buffer, view.byteOffset, view.byteLength);

let objectMark = 16, byteMark = 64 * 1024;
function getDefaultHighWaterMark(objectMode) { return objectMode ? objectMark : byteMark; }
function validateMark(mark, name) {
  if (!Number.isInteger(mark) || mark < 0) {
    throw coded('ERR_INVALID_ARG_VALUE', "The property 'options." + name +
      "' is invalid. Received " + R.builtins.util.inspect(mark), TypeError);
  }
  return mark;
}
function integerInRange(value, name, minimum) {
  if (typeof value !== 'number') throw R.invalidArgType(name, 'number', value);
  if (Number.isSafeInteger(value) && value >= minimum) return value;
  const range = Number.isInteger(value) ? '>= ' + minimum + ' && <= 9007199254740991' : 'an integer';
  const received = R.builtins.util.inspect(value, { numericSeparator:Math.abs(value) > 0xffffffff });
  throw coded('ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. It must be ' +
    range + '. Received ' + received, RangeError);
}
function setDefaultHighWaterMark(objectMode, mark) {
  integerInRange(mark, 'value', 0);
  if (objectMode) objectMark = mark;
  else byteMark = mark;
}

function inherit(ctor, base) {
  Object.setPrototypeOf(ctor, base);
  ctor.prototype = Object.create(base.prototype, {
    constructor: { value: ctor, writable: true, configurable: true },
  });
}
function getters(proto, properties) {
  for (const [name, get] of Object.entries(properties)) {
    Object.defineProperty(proto, name, { get, configurable: true });
  }
}
function Stream(options) {
  if (!(this instanceof Stream)) return new Stream(options);
  EventEmitter.call(this, options);
  if (this._eventsCount === 0) {
    // Node preallocates stream event slots. Their insertion order remains
    // visible through eventNames(), even when handlers attach out of order.
    const duplex = this instanceof Duplex;
    if (duplex || this instanceof Writable || this instanceof Readable) {
      const names = ['close', 'error'];
      if (duplex || this instanceof Writable) names.push('prefinish', 'finish', 'drain');
      if (this instanceof Readable) names.push('data', 'end', 'readable');
      for (const name of names) this._events[name] = undefined;
    }
  }
}
inherit(Stream, EventEmitter);
Stream.prototype[EventEmitter.captureRejectionSymbol] = function (error) {
  if (typeof this.destroy === 'function') this.destroy(error);
  else this.emit('error', error);
};

function checkedEncoding(value) {
  if (!Buffer.isEncoding(value)) {
    const label = typeof value === 'string' ? value : R.builtins.util.inspect(value);
    throw coded('ERR_UNKNOWN_ENCODING', 'Unknown encoding: ' + label, TypeError);
  }
  return value;
}
function initState(state, options, side, duplex) {
  state.objectMode = !!(options.objectMode || (duplex && options[side + 'ObjectMode']));
  const mark = options.highWaterMark ?? (duplex ? options[side + 'HighWaterMark'] : undefined);
  const high = mark == null ? getDefaultHighWaterMark(state.objectMode) :
    validateMark(mark, duplex ? side + 'HighWaterMark' : 'highWaterMark');
  state.constructed = true;
  state.emitClose = options.emitClose !== false;
  state.autoDestroy = options.autoDestroy !== false;
  state.destroyed = state.closed = state.closeEmitted = state.errorEmitted = false;
  state.errored = null;
  const encoding = options.defaultEncoding;
  state.defaultEncoding = encoding == null || encoding === 'utf-8' ? 'utf8' : checkedEncoding(encoding);
  state.sync = true;
  return high;
}

function eachSide(stream, fn) {
  if (stream._readableState) fn(stream._readableState);
  if (stream._writableState) fn(stream._writableState);
}

function setup(stream, options) {
  if (options.destroy) stream._destroy = options.destroy;
  if (options.construct) stream._construct = options.construct;
  if (typeof stream._construct === 'function' && !stream[constructing]) {
    stream[constructing] = true;
    eachSide(stream, state => { state.constructed = false; });
    next(() => {
      let called = false;
      function done(err) {
        if (called) return errorOrDestroy(stream, err || multipleCallback());
        called = true;
        next(() => {
          stream[constructing] = false;
          eachSide(stream, state => { state.constructed = true; });
          if (stream[pendingDestroy]) return stream[pendingDestroy](err);
          if (err) return errorOrDestroy(stream, err);
          const rs = stream._readableState;
          if (rs) {
            if (rs.flowing) flow(stream);
            else if (rs.needReadable || rs.readableListening) stream.read(0);
          }
          if (stream._writableState) {
            flushWrites(stream);
            finishMaybe(stream);
          }
        });
      }
      try { stream._construct(done); }
      catch (err) { done(err); }
    });
  }
  if (options.signal) addAbortSignal(options.signal, stream);
}

function markError(stream, err) {
  if (err) eachSide(stream, s => { if (!s.errored) s.errored = err; });
}
function emitError(stream, err) {
  if (!err || stream._readableState?.errorEmitted || stream._writableState?.errorEmitted) return;
  // The owning operation records its error before scheduling notification.
  // A socket can already have been reset with _undestroy() by this turn.
  eachSide(stream, state => { state.errorEmitted = true; });
  stream.emit('error', err);
}
function errorOrDestroy(stream, err, immediate = false) {
  if (stream._readableState?.destroyed || stream._writableState?.destroyed) return;
  if (stream._readableState?.autoDestroy || stream._writableState?.autoDestroy) {
    stream.destroy(err);
  } else {
    markError(stream, err);
    if (immediate) emitError(stream, err);
    else next(emitError, stream, err);
  }
}
R.streamErrorOrDestroy = errorOrDestroy;
function afterSideEnd(stream) {
  const rs = stream._readableState, ws = stream._writableState;
  if (core.shouldDestroy(rs, ws)) stream.destroy();
  else if ((!rs || rs.endEmitted) && (!ws || ws.finished)) stream[abortCleanup]?.();
}

function destroy(err, callback) {
  if (this._readableState?.destroyed || this._writableState?.destroyed) {
    if (callback) callback();
    return this;
  }
  markError(this, err);
  eachSide(this, state => { state.destroyed = true; });
  this[abortCleanup]?.();
  const ws = this._writableState;
  if (ws && !ws.writing && (ws.bufferedRequestCount || this[onEndCallbacks].length))
    next(failBufferedWrites, this);
  const run = constructError => {
    this[pendingDestroy] = undefined;
    let called = false;
    const done = error => {
      if (called) return;
      called = true;
      markError(this, error);
      eachSide(this, s => { s.closed = true; });
      if (callback) callback(error);
      next(() => {
        emitError(this, error);
        eachSide(this, s => { s.closeEmitted = true; });
        if (this._readableState?.emitClose || this._writableState?.emitClose) this.emit('close');
        else this[onDispose]?.();
      });
    };
    try { this._destroy(err || constructError || null, done); }
    catch (error) {
      if (called) throw error;
      done(error);
    }
  };
  if (this[constructing]) this[pendingDestroy] = run;
  else run();
  return this;
}
function undestroy() {
  eachSide(this, s => {
    s.destroyed = s.closed = s.closeEmitted = s.errorEmitted = s.ended = false;
    s.errored = null;
  });
  const rs = this._readableState, ws = this._writableState;
  if (rs) rs.reading = rs.endEmitted = false;
  if (ws) ws.ending = ws.finished = ws.finalCalled = ws.prefinished = ws.finishScheduled = false;
}

function attachLifecycle(proto) {
  proto.destroy = destroy;
  proto._undestroy = undestroy;
  proto._destroy = function (err, done) { done(err); };
  getters(proto, {
    closed() { return !!(this._readableState?.closed || this._writableState?.closed); },
    errored() { return this._readableState?.errored || this._writableState?.errored || null; },
  });
  Object.defineProperty(proto, 'destroyed', {
    get() { return !!(this._readableState?.destroyed || this._writableState?.destroyed); },
    set(value) { eachSide(this, s => { s.destroyed = value; }); },
    configurable: true,
  });
  proto[asyncDispose] = async function () {
    const rs = this._readableState, ws = this._writableState;
    const complete = (!rs || rs.endEmitted) && (!ws || ws.finished);
    const reason = complete ? null : aborted();
    await new Promise((resolve,reject) => {
      const cleanup = finished(this, {cleanup:true}, error => {
        if (this[onDispose] === settled) delete this[onDispose];
        if (error && error !== reason && error.code !== 'ABORT_ERR') reject(error);
        else resolve();
      });
      // emitClose:false suppresses the public notification. A custom _destroy
      // may also consume the AbortError, leaving no event to settle finished.
      const settled = () => { cleanup(); delete this[onDispose]; resolve(); };
      if (!rs?.emitClose && !ws?.emitClose) this[onDispose] = settled;
      if (!this.destroyed) this.destroy(reason);
    });
  };
}

const readFlags = Symbol('kState');
const hasDataListeners = 0x08000000;
class ReadableState {
  #queue;
  #links = [];
  #endScheduled = false;
  #inFlow = false;
  constructor(options, stream, duplex = stream instanceof Duplex) {
    options = options || {};
    this[readFlags] = 0;
    const high = initState(this, options, 'readable', duplex);
    this.#queue = core.readQueue(this, high);
    this.ended = this.endEmitted = options.readable === false;
    this.fastChunk = null;
    this.pipeOnData = null;
    this.pipePause = null;
    this.pipes = [];
    this.awaitDrainWriters = null;
  }
  get queue() { return this.#queue; }
  get [connection]() { return this.#links; }
  get endScheduled() { return this.#endScheduled; }
  set endScheduled(value) { this.#endScheduled = value; }
  get inFlow() { return this.#inFlow; }
  set inFlow(value) { this.#inFlow = value; }
}
// The flag word and own properties are visible to subclasses. Keep one
// representation shared by the JS accessors and the MoonBit state machine.
for (const [name, bit] of Object.entries({
  objectMode:0, errorEmitted:1, autoDestroy:2, emitClose:3, destroyed:4,
  closed:5, closeEmitted:6, constructed:8, ended:9, endEmitted:10,
  reading:11, sync:12, needReadable:13, emittedReadable:14,
  readableListening:15, resumeScheduled:16, multiAwaitDrain:17,
  readingMore:18, dataEmitted:19,
})) {
  const mask = 1 << bit;
  Object.defineProperty(ReadableState.prototype, name, {
    configurable:true,
    get() { return (this[readFlags] & mask) !== 0; },
    set(value) {
      if (value) this[readFlags] |= mask;
      else this[readFlags] &= ~mask;
    },
  });
}
for (const [name, bit] of [['errored',7], ['defaultEncoding',20], ['decoder',21], ['encoding',22]]) {
  const mask = 1 << bit;
  const key = Symbol('k' + name[0].toUpperCase() + name.slice(1) + 'Value');
  const utf8 = name === 'defaultEncoding';
  Object.defineProperty(ReadableState.prototype, name, {
    configurable:true,
    get() {
      const set = !!(this[readFlags] & mask);
      return utf8 ? (set ? 'utf8' : this[key]) : (set ? this[key] : null);
    },
    set(value) {
      const set = utf8 ? value === 'utf8' : !!value;
      if (set) this[readFlags] |= mask;
      else this[readFlags] &= ~mask;
      if (set !== utf8 || Object.hasOwn(this, key)) this[key] = value;
    },
  });
}
Object.defineProperties(ReadableState.prototype, {
  flowing: {
    configurable:true,
    get() { return this[readFlags] & 0x00800000 ? !!(this[readFlags] & 0x01000000) : null; },
    set(value) {
      this[readFlags] = (this[readFlags] & ~0x01800000) |
        (value == null ? 0 : value ? 0x01800000 : 0x00800000);
    },
  },
  paused: {
    configurable:true,
    get() { return !!(this[readFlags] & 0x04000000); },
    set(value) {
      this[readFlags] = (this[readFlags] & ~0x06000000) | (value ? 0x06000000 : 0x02000000);
    },
  },
});
getters(ReadableState.prototype, {
  pipesCount() { return this.pipes.length; },
});

function initReadable(stream, options, duplex) {
  stream._readableState = new ReadableState(options, stream, duplex);
  if (options.read) stream._read = options.read;
  if (options.encoding) stream.setEncoding(options.encoding);
}
function Readable(options) {
  if (!(this instanceof Readable)) return new Readable(options);
  options = options || {};
  Stream.call(this, options);
  initReadable(this, options, this instanceof Duplex);
  setup(this, options);
}
inherit(Readable, Stream);
attachLifecycle(Readable.prototype);
Readable.ReadableState = ReadableState;

function notifyReadable(stream) {
  const rs = stream._readableState;
  if (!rs.destroyed && !rs.errored && (rs.length || rs.ended)) {
    stream.emit('readable');
    rs.emittedReadable = false;
  }
  if (!rs.ended) rs.needReadable = !rs.flowing && rs.length <= rs.highWaterMark;
  if (rs.flowing) flow(stream);
}
function signalReadable(stream) {
  const rs = stream._readableState;
  rs.needReadable = false;
  if (rs.emittedReadable || rs.endEmitted || rs.destroyed) return;
  rs.emittedReadable = true;
  next(notifyReadable, stream);
}
function endReadable(stream) {
  const rs = stream._readableState;
  if (rs.endScheduled || rs.endEmitted || !rs.ended || rs.length) return;
  rs.endScheduled = true;
  next(() => {
    rs.endScheduled = false;
    if (!core.claimEnd(rs)) return;
    stream.emit('end');
    if (stream._writableState && !stream.allowHalfOpen && !stream._writableState.ended) {
      next(() => { if (!stream.destroyed) stream.end(); });
    }
    afterSideEnd(stream);
  });
}
function readMore(stream) {
  const rs = stream._readableState;
  if (rs.readingMore || rs.ended || rs.destroyed || rs.reading || !rs.constructed) return;
  rs.readingMore = true;
  next(() => {
    while (!rs.reading && !rs.ended && !rs.destroyed &&
           (rs.length < rs.highWaterMark || (rs.flowing && !rs.length))) {
      const before = rs.length;
      stream.read(0);
      if (rs.length === before) break;
    }
    rs.readingMore = false;
  });
}
function flow(stream) {
  const rs = stream._readableState;
  if (rs.inFlow) return;
  rs.inFlow = true;
  try {
    while (rs.flowing && stream.read() !== null) {
      // read() emits data; a listener may pause or destroy synchronously.
    }
  } finally { rs.inFlow = false; }
}

function append(stream, input, encoding, front) {
  const rs = stream._readableState;
  const action = core.pushAction(rs, front, input === null, !!(rs[readFlags] & hasDataListeners));
  switch (action) {
    case 'ignore': return false;
    case 'end': {
      if (rs.decoder) {
        const tail = rs.decoder.end();
        if (tail) rs.queue.put(tail, false);
      }
      if (rs.readableListening || rs.needReadable || rs.flowing) {
        if (rs.sync) signalReadable(stream);
        else {
          rs.needReadable = false;
          rs.emittedReadable = true;
          notifyReadable(stream);
        }
      }
      return false;
    }
    case 'ERR_STREAM_UNSHIFT_AFTER_END_EVENT':
    case 'ERR_STREAM_PUSH_AFTER_EOF':
      errorOrDestroy(stream, coded(action, front ? 'stream.unshift() after end event' : 'stream.push() after EOF'), true);
      return false;
  }
  let chunk = input;
  if (rs.objectMode) {
    if (!front && rs.decoder) chunk = rs.decoder.write(chunk);
  } else {
    if (chunk === undefined) return rs.length === 0 || rs.length < rs.highWaterMark;
    if (typeof chunk === 'string') {
      const enc = encoding || rs.defaultEncoding;
      if (!rs.decoder || enc !== rs.encoding) chunk = Buffer.from(chunk, enc);
    } else if (ArrayBuffer.isView(chunk)) {
      chunk = byteView(chunk);
    } else {
      errorOrDestroy(stream, invalidChunk(chunk), true);
      return false;
    }
    if (rs.decoder && typeof chunk !== 'string') {
      // Prepended bytes precede any partial sequence held by the decoder.
      chunk = front ? chunk.toString(rs.encoding) : rs.decoder.write(chunk);
    }
    if (chunk.length === 0) {
      readMore(stream);
      return rs.length === 0 || rs.length < rs.highWaterMark;
    }
  }
  if (action === 'data') {
    rs.dataEmitted = true;
    stream.emit('data', chunk);
  } else {
    rs.queue.put(chunk, front);
    if (rs.needReadable) signalReadable(stream);
  }
  readMore(stream);
  return !rs.ended && (rs.length < rs.highWaterMark || rs.length === 0);
}

Readable.prototype.push = function push(value, encoding) { return append(this, value, encoding, false); };
Readable.prototype.unshift = function unshift(value, encoding) { return append(this, value, encoding, true); };
Readable.prototype.setEncoding = function setEncoding(encoding) {
  const rs = this._readableState;
  const decoder = new R.builtins.string_decoder.StringDecoder(encoding);
  if (rs.length && !rs.objectMode) {
    const contents = rs.queue.take(-1, true, false);
    const decoded = typeof contents === 'string' ? contents :
      (rs.ended ? decoder.end(contents) : decoder.write(contents));
    if (decoded.length) rs.queue.put(decoded, false);
  }
  rs.decoder = decoder;
  rs.encoding = decoder.encoding;
  return this;
};
Readable.prototype._read = function _read() {
  throw notImplemented('_read');
};
Readable.prototype.read = function read(n) {
  const rs = this._readableState;
  if (!rs || rs.endEmitted) return null;
  const size = Number.parseInt(n, 10);
  if (size > 0x40000000) throw coded('ERR_OUT_OF_RANGE',
    'The value of "size" is out of range. It must be <= 1GiB. Received ' + size, RangeError);
  const want = Number.isNaN(size) ? -1 : Math.max(0, size);
  const wasEnded = rs.ended;
  if (want !== 0) rs.emittedReadable = false;
  // Byte streams retain their original chunk boundaries on read() in Node 26.
  // Decoded text, unless flowing, is returned as one string.
  const chunkwise = !rs.decoder || !!rs.flowing;
  const demand = rs.queue.pull(want, chunkwise);
  if (core.beginRead(rs, demand)) {
    rs.sync = true;
    try { this._read(rs.highWaterMark); }
    catch (err) {
      if (rs.errorEmitted) throw err;
      errorOrDestroy(this, err, true);
    }
    finally { rs.sync = false; }
  }
  const chunk = rs.queue.take(want, rs.ended, chunkwise);
  if (!wasEnded && rs.ended && chunk === null) rs.needReadable = true;
  const exact = want === 0 ? !wasEnded : chunk !== null && want === (rs.objectMode ? 1 : chunk.length);
  if (core.finishRead(rs, chunk === null, exact)) endReadable(this);
  if (chunk !== null) {
    rs.dataEmitted = true;
    this.emit('data', chunk);
  }
  return chunk;
};
Readable.prototype.isPaused = function isPaused() { return this._readableState.flowing === false; };
Readable.prototype.pause = function pause() {
  const rs = this._readableState;
  if (rs.flowing !== false) {
    rs.flowing = false;
    this.emit('pause');
  }
  rs.paused = true;
  return this;
};
Readable.prototype.resume = function resume() {
  const rs = this._readableState;
  rs.paused = false;
  if (!rs.flowing) {
    rs.flowing = !rs.readableListening;
    if (!rs.resumeScheduled) {
      rs.resumeScheduled = true;
      next(() => {
        // Queued data remains readable after destroy, but beginRead will
        // never ask an inactive resource for more input.
        if (!rs.reading) this.read(0);
        rs.resumeScheduled = false;
        this.emit('resume');
        flow(this);
        if (rs.flowing && !rs.reading) this.read(0);
      });
    }
  }
  return this;
};
Readable.prototype.addListener = Readable.prototype.on = function on(name, listener) {
  EventEmitter.prototype.on.call(this, name, listener);
  const rs = this._readableState;
  if (!rs) return this;
  if (name === 'data') {
    // Socket.connect() can reuse a closed Duplex. Record listeners attached
    // between close and _undestroy() for the next connection as well.
    rs[readFlags] |= hasDataListeners;
    if (this.listenerCount('readable')) rs.readableListening = true;
    if (rs.flowing !== false) this.resume();
  } else if (name === 'readable' && !rs.endEmitted && !rs.readableListening) {
    rs.readableListening = true;
    rs.needReadable = true;
    rs.flowing = false;
    if (rs.length || rs.ended) signalReadable(this);
    // An EOF pushed before the first listener still needs a terminal
    // read. Leave a buffered tail for the consumer to drain first.
    if (!rs.length) next(() => this.read(0));
  }
  return this;
};
function refreshListening(stream) {
  const rs = stream._readableState;
  if (!rs || !rs.readableListening || stream.listenerCount('readable')) return;
  rs.readableListening = false;
  if (!rs.paused) {
    if (rs.resumeScheduled) rs.flowing = true;
    else if (stream.listenerCount('data')) stream.resume();
    else rs.flowing = null;
  }
}
Readable.prototype.removeListener = Readable.prototype.off = function removeListener(name, fn) {
  EventEmitter.prototype.removeListener.call(this, name, fn);
  if (name === 'data' && this._readableState && !this.listenerCount(name))
    this._readableState[readFlags] &= ~hasDataListeners;
  if (name === 'readable') next(refreshListening, this);
  return this;
};
Readable.prototype.removeAllListeners = function removeAllListeners(...args) {
  EventEmitter.prototype.removeAllListeners.apply(this, args);
  if ((!args.length || args[0] === 'data') && this._readableState)
    this._readableState[readFlags] &= ~hasDataListeners;
  if (!args.length || args[0] === 'readable') next(refreshListening, this);
  return this;
};
getters(Readable.prototype, {
  readableDidRead() { return !!this._readableState?.dataEmitted; },
  readableAborted() { return !!(this.destroyed || this.errored) && !this.readableEnded; },
  readableHighWaterMark() { return this._readableState.highWaterMark; },
  readableBuffer() { return this._readableState.buffer; },
  readableLength() { return this._readableState.length; },
  readableObjectMode() { return this._readableState.objectMode; },
  readableEncoding() { return this._readableState.encoding; },
  readableEnded() { return !!this._readableState?.endEmitted; },
});
Object.defineProperties(Readable.prototype, {
  readable: {
    configurable: true,
    get() {
      const rs = this._readableState;
      return !!rs && rs.readable !== false && !rs.destroyed && !rs.errorEmitted && !rs.endEmitted;
    },
    set(value) { if (this._readableState) this._readableState.readable = value; },
  },
  readableFlowing: {
    configurable: true,
    get() { return this._readableState.flowing; },
    set(value) { this._readableState.flowing = value; },
  },
});

// Track a separate drain obligation for each destination. A slow reader must
// neither lose a chunk nor leave its siblings stalled after it disconnects.
function disconnect(source, link) {
  const state = source._readableState;
  const links = state[connection];
  if (!links.length) return;
  let removed;
  if (link) {
    const at = links.indexOf(link);
    if (at === -1) return;
    state.pipes.splice(at, 1);
    removed = links.splice(at, 1);
  } else {
    state.pipes.length = 0;
    removed = links.splice(0);
  }
  if (!links.length) source.pause();
  state.pipeOnData = state.pipePause = null;
  for (const entry of removed) {
    // One unpipe event releases one connection even when the destination
    // was piped twice. Observers can inspect hasUnpiped during dispatch.
    entry.destination.emit('unpipe', source, { hasUnpiped: false });
    entry.cleanup();
  }
}

function connect(source, destination, options, legacy) {
  const rs = legacy ? null : source._readableState;
  const end = options?.end !== false && destination !== process.stdout && destination !== process.stderr;
  const link = { destination, blocked: false, active: true, watchDrain:legacy, cleanup };
  if (rs) {
    rs.pipes.push(destination);
    rs[connection].push(link);
    rs.pipeOnData = rs.pipes.length === 1 ? ondata : null;
    rs.pipePause = rs.pipes.length === 1 ? pause : null;
    if (rs.pipes.length > 1 && !(rs.awaitDrainWriters instanceof Set)) {
      rs.multiAwaitDrain = true;
      const first = rs.awaitDrainWriters;
      rs.awaitDrainWriters = new Set();
      if (first) rs.awaitDrainWriters.add(first);
    }
  }
  function canResume() {
    return !rs || (EventEmitter.listenerCount(source, 'data') > 0 &&
      !rs[connection].some(other => other.blocked));
  }
  function pause() {
    if (!link.active) return;
    link.blocked = true;
    if (rs?.awaitDrainWriters instanceof Set) rs.awaitDrainWriters.add(destination);
    else if (rs) rs.awaitDrainWriters = destination;
    source.pause?.();
    if (link.active && !link.watchDrain) {
      destination.on('drain', drain);
      link.watchDrain = true;
    }
  }
  function ondata(chunk) {
    if (legacy && !destination.writable) return;
    let accepted;
    try { accepted = destination.write(chunk); }
    catch (error) {
      if (legacy || typeof destination.destroy !== 'function') throw error;
      destination.destroy(error);
      return;
    }
    if (accepted === false) pause();
  }
  function releaseBlocked() {
    link.blocked = false;
    if (!rs) return;
    if (rs.awaitDrainWriters instanceof Set) {
      if (!rs[connection].some(other => other.blocked && other.destination === destination)) {
        rs.awaitDrainWriters.delete(destination);
      }
    } else if (rs.awaitDrainWriters === destination) rs.awaitDrainWriters = null;
  }
  function drain() {
    if (!link.blocked) return;
    releaseBlocked();
    if (canResume()) source.resume?.();
  }
  function finishSource() {
    if (end) destination.end();
    else detach();
  }
  function closeSource() {
    if (legacy && end && link.active) destination.destroy?.();
    if (legacy) detach();
  }
  function unpipe(s, info) {
    if (s === source && !info?.hasUnpiped) {
      if (info) info.hasUnpiped = true;
      cleanup();
    }
  }
  function onerror(err) {
    detach();
    if (!EventEmitter.listenerCount(this, 'error')) {
      if (legacy || this._readableState?.errorEmitted || this._writableState?.errorEmitted) throw err;
      if (this._readableState?.autoDestroy || this._writableState?.autoDestroy) this.destroy(err);
      else if (this._readableState || this._writableState) {
        markError(this, err);
        emitError(this, err);
      }
      else throw err;
    }
  }
  function detach() {
    if (rs && link.active) source.unpipe(destination);
    else cleanup();
  }
  function cleanup() {
    if (!link.active) return;
    link.active = false;
    source.removeListener('data', ondata);
    source.removeListener('end', finishSource);
    source.removeListener('close', closeSource);
    if (legacy) {
      source.removeListener('error', onerror);
      source.removeListener('end', detach);
      source.removeListener('close', detach);
    }
    if (link.watchDrain) destination.removeListener('drain', drain);
    destination.removeListener('error', onerror);
    destination.removeListener('finish', detach);
    destination.removeListener('close', detach);
    destination.removeListener('unpipe', unpipe);
    if (rs) {
      const blocked = link.blocked;
      releaseBlocked();
      if (blocked && canResume()) source.resume();
    }
  }
  source.on('data', ondata);
  if (rs?.endEmitted) next(finishSource);
  else if (!legacy || end) source.once('end', finishSource);
  if (legacy) {
    if (end) source.once('close', closeSource);
    source.once('end', detach);
    source.once('close', detach);
    source.on('error', onerror);
  }
  if (link.watchDrain) destination.on('drain', drain);
  if (typeof destination.prependListener === 'function') destination.prependListener('error', onerror);
  else destination.on('error', onerror);
  destination.once('finish', detach);
  destination.once('close', detach);
  destination.on('unpipe', unpipe);
  destination.emit('pipe', source);
  if (rs && destination.writableNeedDrain) pause();
  else if (rs && !rs.flowing) source.resume();
  return destination;
}
Stream.prototype.pipe = function pipe(target, options) { return connect(this, target, options, true); };
Readable.prototype.pipe = function pipe(target, options) { return connect(this, target, options, false); };
Readable.prototype.unpipe = function unpipe(target) {
  const links = this._readableState[connection];
  if (!target) disconnect(this);
  else {
    const link = links.find(link => link.destination === target);
    if (link) disconnect(this, link);
  }
  return this;
};
Readable.prototype.wrap = function wrap(source) {
  let blocked = false;
  source.on('data', chunk => {
    if (!this.push(chunk)) {
      blocked = true;
      source.pause?.();
    }
  });
  source.on('end', () => this.push(null));
  source.on('error', err => errorOrDestroy(this, err, true));
  source.on('close', () => this.destroy());
  source.on('destroy', () => this.destroy());
  this._read = () => {
    if (blocked) {
      blocked = false;
      source.resume?.();
    }
  };
  for (const key of Object.keys(source)) {
    if (!(key in this) && typeof source[key] === 'function') this[key] = source[key].bind(source);
  }
  return this;
};
Readable.wrap = function wrap(source, options) {
  return new Readable({
    objectMode: source.readableObjectMode ?? true,
    destroy(error, done) {
      source.destroy?.(error);
      done(error);
    },
    ...options,
  }).wrap(source);
};

function WritableState(options, stream, duplex) {
  this.highWaterMark = initState(this, options, 'writable', duplex);
  this.queue = core.writeQueue();
  this.ending = this.ended = this.finished = options.writable === false;
  this.finalCalled = this.prefinished = this.finishScheduled = this.bufferProcessing = false;
  this.decodeStrings = options.decodeStrings !== false;
  this.corked = this.pendingcb = this.writelen = 0;
  this.bufferedIndex = 0;
  this.writecb = null;
}
getters(WritableState.prototype, {
  length() { return this.queue.length(); },
  writing() { return this.queue.writing(); },
  needDrain() { return this.queue.needDrain(); },
  buffered() { return this[cancellingWrites]?.slice() ?? this.queue.contents(); },
  bufferedRequestCount() { return this[cancellingWrites]?.length ?? this.queue.queued(); },
});
WritableState.prototype.getBuffer = function getBuffer() { return this.buffered; };

function initWritable(stream, options, duplex) {
  stream._writableState = new WritableState(options, stream, duplex);
  stream[onEndCallbacks] = [];
  if (options.write) stream._write = options.write;
  if (options.writev) stream._writev = options.writev;
  if (options.final) stream._final = options.final;
}
function Writable(options) {
  if (!(this instanceof Writable) && !(this instanceof Duplex)) return new Writable(options);
  options = options || {};
  Stream.call(this, options);
  initWritable(this, options, this instanceof Duplex);
  setup(this, options);
}
inherit(Writable, Stream);
attachLifecycle(Writable.prototype);
Writable.WritableState = WritableState;
Object.defineProperty(Writable, Symbol.hasInstance, {
  value(object) {
    return Function.prototype[Symbol.hasInstance].call(this, object) ||
      (this === Writable && object?._writableState instanceof WritableState);
  },
});
Writable.prototype._write = function _write(chunk, encoding, done) {
  if (typeof this._writev === 'function') this._writev([{ chunk, encoding }], done);
  else throw notImplemented('_write');
};
Writable.prototype._writev = null;
Writable.prototype.pipe = function pipe() {
  errorOrDestroy(this, coded('ERR_STREAM_CANNOT_PIPE', 'Cannot pipe, not readable'), true);
};
Writable.prototype.cork = function cork() { this._writableState.corked++; };
Writable.prototype.uncork = function uncork() {
  const ws = this._writableState;
  if (ws.corked > 0 && --ws.corked === 0) flushWrites(this);
};
Writable.prototype.setDefaultEncoding = function setDefaultEncoding(enc) {
  const encoding = checkedEncoding(enc).toLowerCase();
  this._writableState.defaultEncoding = encoding === 'utf-8' ? 'utf8' : encoding;
  return this;
};

function callEndCallbacks(stream, error = null) {
  const callbacks = stream[onEndCallbacks].splice(0);
  for (let i = 0; i < callbacks.length; i++) callbacks[i](error);
}
function failBufferedWrites(stream, error = stream._writableState.errored) {
  const ws = stream._writableState;
  // A pending _write owns its callback and must settle before any later request.
  // Destroying the stream cannot force a user implementation to call it.
  if (ws.writing || ws[cancellingWrites]) return;
  const count = ws.bufferedRequestCount;
  // The byte count falls before each callback. The buffered request list
  // remains observable until all write and end callbacks have returned.
  if (count) ws[cancellingWrites] = ws.queue.contents();
  try {
    for (let i = 0; i < count; i++) {
      const entry = ws.queue.cancel();
      if (!entry) break;
      const callback = entry.callback;
      callback(error || destroyedError('write'));
    }
    callEndCallbacks(stream, error || destroyedError('end'));
  } finally {
    if (count) ws[cancellingWrites] = null;
  }
}
function finishMaybe(stream) {
  const ws = stream._writableState;
  switch (core.beginFinish(ws)) {
    case 'final': {
      ws.hasFinal = typeof stream._final === 'function';
      let called = false;
      function complete(err) {
        if (called) return errorOrDestroy(stream, multipleCallback());
        called = true;
        if (err) {
          callEndCallbacks(stream, err);
          return errorOrDestroy(stream, err);
        }
        if (ws.destroyed) return;
        ws.prefinished = true;
        stream.emit('prefinish');
        finishMaybe(stream);
      }
      if (typeof stream._final !== 'function') complete();
      else {
        try { stream._final(complete); }
        catch (err) {
          if (called) throw err;
          complete(err);
        }
      }
      break;
    }
    case 'finish': {
      const finalized = typeof stream._final === 'function';
      next(() => {
        if (ws.finished || (!finalized && (ws.destroyed || ws.errored))) return;
        ws.finished = true;
        callEndCallbacks(stream);
        stream.emit('finish');
        afterSideEnd(stream);
      });
      break;
    }
  }
}

function afterWrite(stream, action, error = null, count = 1) {
  const ws = stream._writableState;
  if (!error && !ws.ending && !ws.destroyed && ws.queue.drain()) stream.emit('drain');
  if (Array.isArray(action)) {
    ws.pendingcb--;
    for (const request of action) request.callback(error);
  } else {
    while (count-- > 0) {
      ws.pendingcb--;
      action(error);
    }
  }
  if (error) {
    // A pending write can fail independently after destroy(reason). Later
    // writes and end() receive the stream's original error in that case.
    failBufferedWrites(stream);
    if (!ws.autoDestroy && !stream._readableState?.autoDestroy) emitError(stream, error);
    else errorOrDestroy(stream, error);
  } else if (ws.destroyed) {
    failBufferedWrites(stream);
  } else finishMaybe(stream);
}

function onWriteTick(stream, tick) {
  const state = stream._writableState;
  if (state[writeTick] === tick) state[writeTick] = undefined;
  afterWrite(stream, tick.callback, null, tick.count);
}
function scheduleWrite(stream, callback) {
  const ws = stream._writableState;
  // Repeated synchronous writes with an identical callback share one tick.
  // No chunk is retained after it has already been accepted by _write.
  if (ws[writeTick]?.callback === callback) {
    ws[writeTick].count++;
    return;
  }
  const tick = ws[writeTick] = { callback, count:1 };
  next(onWriteTick, stream, tick);
}

function flushWrites(stream) {
  const ws = stream._writableState;
  if (ws.bufferProcessing) return;
  ws.bufferProcessing = true;
  try {
    while (core.canWrite(ws)) {
      const vector = typeof stream._writev === 'function' && ws.bufferedRequestCount > 1;
      const requests = ws.queue.begin(vector);
      const first = requests[0];
      const action = vector ? requests : first.callback;
      if (vector) ws.pendingcb -= requests.length - 1;
      ws.sync = true;
      ws.writecb = first.callback;
      ws.writelen = requests.reduce((n, entry) => n + entry.length, 0);
      let called = false;
      function done(err) {
        if (called) return errorOrDestroy(stream, multipleCallback());
        called = true;
        ws.queue.complete();
        ws.writecb = null;
        ws.writelen = 0;
        if (err) markError(stream, err);
        else if (!ws.sync) flushWrites(stream);
        if (ws.sync && !err && !ws.destroyed && !ws.needDrain &&
            requests.every(request => request.callback === noop)) {
          // No user callback or drain event to defer. Keep a later
          // write-after-end callback ahead of cancellation of end().
          ws.pendingcb--;
          // _write can call end() before done(). With no write callback
          // outstanding, prefinish belongs to this synchronous turn.
          if (ws.ending) finishMaybe(stream);
        } else if (ws.sync && !err && !vector) scheduleWrite(stream, action);
        else if (ws.sync) {
          ws[writeTick] = undefined;
          next(afterWrite, stream, action, err);
        } else afterWrite(stream, action, err);
      }
      if (vector) {
        requests.allBuffers = requests.every(request => Buffer.isBuffer(request.chunk));
        stream._writev(requests, done);
      } else {
        stream._write(first.chunk, first.encoding, done);
      }
      ws.sync = false;
    }
  } finally { ws.bufferProcessing = false; }
}

Writable.prototype.write = function write(value, encoding, callback) {
  const ws = this._writableState;
  if (typeof encoding === 'function') { callback = encoding; encoding = undefined; }
  if (typeof callback !== 'function') callback = noop;
  if (value === null) throw coded('ERR_STREAM_NULL_VALUES', 'May not write null values to stream', TypeError);
  let chunk = value;
  if (!ws.objectMode) {
    encoding = encoding || ws.defaultEncoding;
    if (encoding !== ws.defaultEncoding && (encoding !== 'buffer' || typeof chunk === 'string')) {
      checkedEncoding(encoding);
    }
    if (typeof chunk === 'string') {
      if (ws.decodeStrings) {
        chunk = Buffer.from(chunk, encoding);
        encoding = 'buffer';
      }
    } else if (ArrayBuffer.isView(chunk)) {
      chunk = byteView(chunk);
      encoding = 'buffer';
    } else throw invalidChunk(chunk);
  }
  if (ws.ending || ws.destroyed) {
    const error = ws.ending ? coded('ERR_STREAM_WRITE_AFTER_END', 'write after end') :
      ws.destroyed ? destroyedError('write') : ws.errored;
    next(callback, error);
    errorOrDestroy(this, error);
    return false;
  }
  ws.pendingcb++;
  const entry = { chunk, encoding, callback };
  Object.defineProperty(entry, 'length', { value:ws.objectMode ? 1 : chunk.length });
  ws.queue.put(entry);
  flushWrites(this);
  // HTTP agents may change the limit when a socket is reused.
  return ws.queue.accept(ws.highWaterMark) && !ws.destroyed && !ws.errored;
};

Writable.prototype.end = function end(chunk, encoding, callback) {
  const ws = this._writableState;
  if (typeof chunk === 'function') { callback = chunk; chunk = undefined; }
  if (typeof encoding === 'function') { callback = encoding; encoding = undefined; }
  if (chunk !== null && chunk !== undefined) {
    if (ws.ending || ws.destroyed || ws.errored) {
      this.write(chunk, encoding, callback);
      return this;
    }
    this.write(chunk, encoding);
  }
  const destroyed = ws.destroyed;
  if (ws.corked) { ws.corked = 1; this.uncork(); }
  if (!ws.ending && !ws.errored) {
    ws.ending = ws.ended = true;
    finishMaybe(this);
  }
  // Submit _final before registering this end callback. A synchronous
  // failure already scheduled its error event and must not call user code
  // inside end(). Delayed completions settle the registered callbacks.
  if (typeof callback === 'function') {
    if (ws.finished) next(callback, coded('ERR_STREAM_ALREADY_FINISHED', 'Cannot call end after a stream was finished'));
    else if (destroyed && ws.errored) next(callback, destroyedError('end'));
    else if (ws.errored) next(callback, ws.errored);
    else this[onEndCallbacks].push(callback);
  }
  return this;
};

getters(Writable.prototype, {
  writableHighWaterMark() { return this._writableState.highWaterMark; },
  writableLength() { return this._writableState.length; },
  writableCorked() { return this._writableState.corked; },
  writableObjectMode() { return this._writableState.objectMode; },
  writableBuffer() { return this._writableState.getBuffer(); },
  writableNeedDrain() { return !this.destroyed && !this.writableEnded && this._writableState.needDrain; },
  writableFinished() { return !!this._writableState?.finished; },
  writableEnded() { return !!this._writableState?.ending; },
  writableAborted() { return !!(this.destroyed || this.errored) && !this.writableFinished; },
});
Object.defineProperty(Writable.prototype, 'writable', {
  configurable: true,
  get() {
    const ws = this._writableState;
    return !!ws && ws.writable !== false && !ws.destroyed && !ws.errored && !ws.ending && !ws.ended;
  },
  set(value) { if (this._writableState) this._writableState.writable = value; },
});

function Duplex(options) {
  if (!(this instanceof Duplex)) return new Duplex(options);
  options = options || {};
  Stream.call(this, options);
  this.allowHalfOpen = options.allowHalfOpen !== false;
  initReadable(this, options, true);
  initWritable(this, options, true);
  setup(this, options);
}
inherit(Duplex, Readable);
for (const name of Reflect.ownKeys(Writable.prototype)) {
  if (name in Duplex.prototype || name === 'writableAborted') continue;
  Object.defineProperty(Duplex.prototype, name, Object.getOwnPropertyDescriptor(Writable.prototype, name));
}

function Transform(options) {
  if (!(this instanceof Transform)) return new Transform(options);
  options = options || {};
  Duplex.call(this, options);
  this._readableState.sync = false;
  if (options.transform) this._transform = options.transform;
  if (options.flush) this._flush = options.flush;
  // A user-supplied final owns writable completion. Start the readable
  // flush on prefinish, before user prefinish listeners run.
  this.once('prefinish', function () {
    if (this._final !== Transform.prototype._final) {
      Transform.prototype._final.call(this, err => { if (err) this.destroy(err); });
    }
  });
}
inherit(Transform, Duplex);
Transform.prototype._transform = function _transform() { throw notImplemented('_transform'); };
Transform.prototype._write = function _write(chunk, encoding, done) {
  const before = this.readableLength;
  const rs = this._readableState;
  let called = false;
  this._transform(chunk, encoding, (err, result) => {
    if (called) return errorOrDestroy(this, multipleCallback());
    called = true;
    if (err) return done(err);
    if (result != null) this.push(result);
    if (rs.ended) next(done);
    else if (rs.length === before || rs.length < rs.highWaterMark) done();
    else this[drainTransform] = done;
  });
};
Transform.prototype._read = function _read() {
  const done = this[drainTransform];
  if (done) {
    this[drainTransform] = undefined;
    done();
  }
};
Transform.prototype._final = function _final(done) {
  const finish = (err, chunk) => {
    if (err) return done(err);
    if (chunk != null) this.push(chunk);
    this.push(null);
    done();
  };
  if (typeof this._flush === 'function') this._flush(finish);
  else finish();
};

function PassThrough(options) {
  if (!(this instanceof PassThrough)) return new PassThrough(options);
  Transform.call(this, options);
}
inherit(PassThrough, Transform);
PassThrough.prototype._transform = function _transform(chunk, encoding, done) { done(null, chunk); };

function addAbortSignal(signal, stream) {
  if (!signal || typeof signal.addEventListener !== 'function') throw invalid('signal', 'an AbortSignal');
  const state = webReads.get(stream) || webWrites.get(stream);
  if (!state && typeof stream?.destroy !== 'function') throw invalid('stream', 'a stream');
  return addAbortSignalNoValidate(signal, stream);
}
function addAbortSignalNoValidate(signal, stream) {
  if (!signal || typeof signal !== 'object' || !('aborted' in signal)) return stream;
  const state = webReads.get(stream) || webWrites.get(stream);
  const abort = () => {
    const error = aborted(signal);
    if (state) state.controller.error(error);
    else stream.destroy(error);
  };
  if (signal.aborted) abort();
  else {
    const listener = EventEmitter.addAbortListener(signal, abort);
    if (state) {
      webFinished(stream, state, undefined, () => listener[disposal]());
      return stream;
    }
    const previous = stream[abortCleanup];
    const off = () => {
      listener[disposal]();
      previous?.();
    };
    stream[abortCleanup] = off;
    if (typeof stream.once === 'function') stream.once('close', off);
  }
  return stream;
}

function isDestroyed(stream) { return typeof stream?.destroyed === 'boolean' ? stream.destroyed : null; }
function isErrored(stream) {
  return !!stream?.errored || webReads.get(stream)?.phase === 'errored' ||
    webWrites.get(stream)?.phase === 'errored';
}
function isDisturbed(stream) {
  return !!(stream?.readableDidRead || stream?.readableAborted || webReads.get(stream)?.disturbed);
}
function isReadable(stream) {
  if (webReads.has(stream)) return webReads.get(stream).phase === 'open';
  return typeof stream?.readable === 'boolean' && typeof stream?.pipe === 'function' ? stream.readable : null;
}
function isWritable(stream) {
  if (webWrites.has(stream)) return webWrites.get(stream).phase === 'open';
  return typeof stream?.writable === 'boolean' && typeof stream?.write === 'function' ? stream.writable : null;
}
function destroyStream(stream, err) {
  if (!stream || stream.destroyed) return;
  if (!err && (stream.readable || stream.writable)) err = aborted();
  // Client response ownership belongs to the request. Aborting a completed
  // exchange allows its transport to return to the keep-alive pool.
  const request = stream.req?.setHeader ? stream.req : stream;
  if (request.setHeader && typeof request.abort === 'function') request.abort();
  else if (typeof stream.destroy === 'function') {
    if (typeof stream._dumped === 'boolean' && typeof stream._consuming === 'boolean') {
      // The server owns the connection, not an iterator over a single request.
      stream.socket = null;
    }
    stream.destroy(err);
  } else if (typeof stream.close === 'function') stream.close();
  else if (typeof stream.emit === 'function') {
    if (err) next(() => stream.emit('error',err));
    next(() => stream.emit('close'));
  }
}
Object.assign(Stream, {
  Stream, Readable, Writable, Duplex, Transform, PassThrough,
  isDestroyed, isErrored, isDisturbed, isReadable, isWritable,
  getDefaultHighWaterMark, setDefaultHighWaterMark, addAbortSignal,
  destroy: destroyStream,
  _isArrayBufferView: ArrayBuffer.isView,
  _isUint8Array: value => value instanceof Uint8Array,
  _uint8ArrayToBuffer: byteView,
});
Object.assign(R.builtins, {
  stream: Stream, _stream_readable: Readable, _stream_writable: Writable,
  _stream_duplex: Duplex, _stream_transform: Transform, _stream_passthrough: PassThrough,
});

Readable.from = function from(iterable, options) {
  return fromIterable(Readable, iterable, options);
};
function fromIterable(Constructor, iterable, options, cancel) {
  if (typeof iterable === 'string' || Buffer.isBuffer(iterable)) {
    let sent = false;
    return new Constructor({
      objectMode: true, ...options,
      read() {
        if (!sent) {
          sent = true;
          this.push(iterable);
          this.push(null);
        }
      },
    });
  }
  const asynchronous = !!iterable?.[Symbol.asyncIterator];
  if (!asynchronous && !iterable?.[Symbol.iterator]) {
    throw R.invalidArgType('iterable', 'Iterable', iterable);
  }
  const iterator = asynchronous ? iterable[Symbol.asyncIterator]() : iterable[Symbol.iterator]();
  const stream = new Constructor({ objectMode:true, highWaterMark:1, ...options });
  let pumping = false;
  const destroy = stream._destroy;
  stream._destroy = function (error, done) {
    cancel?.(error);
    destroy.call(this, error, reason => {
      const original = reason || error;
      close(original).then(() => next(done, original), failure => {
        // Preserve a failed cleanup and the original stream error.
        if (failure && original && failure !== original) {
          if (Array.isArray(failure.errors)) failure.errors.push(original);
          else {
            const aggregate = new AggregateError([failure, original], failure.message);
            aggregate.code = failure.code;
            failure = aggregate;
          }
        }
        next(done, failure || original);
      });
    });
  };
  async function close(error) {
    if (error != null && typeof iterator.throw === 'function') {
      const { value, done } = await iterator.throw(error);
      await value;
      if (done) return;
    }
    if (typeof iterator.return === 'function') {
      const { value } = await iterator.return();
      await value;
    }
  }
  function send(value) {
    if (value === null) throw coded('ERR_STREAM_NULL_VALUES', 'May not write null values to stream', TypeError);
    if (stream.destroyed || !stream.push(value)) {
      pumping = false;
      return false;
    }
    return true;
  }
  // A synchronous iterator may yield thenables. An asynchronous
  // iterator's result is already awaited, and its value passes through.
  async function pumpAsync() {
    try {
      while (!stream.destroyed) {
        const { value, done } = await iterator.next();
        if (done) { stream.push(null); return; }
        if (!send(value)) return;
      }
    } catch (error) { stream.destroy(error); }
  }
  async function resumeWith(value) {
    try {
      if (send(await value)) pumpSync();
    } catch (error) { stream.destroy(error); }
  }
  function pumpSync() {
    try {
      while (!stream.destroyed) {
        const { value, done } = iterator.next();
        if (done) { stream.push(null); return; }
        if (typeof value?.then === 'function') { resumeWith(value); return; }
        if (!send(value)) return;
      }
    } catch (error) { stream.destroy(error); }
  }
  stream._read = function () {
    if (pumping) return;
    pumping = true;
    if (asynchronous) pumpAsync();
    else pumpSync();
  };
  return stream;
}

// The iterator serializes next/return/throw. A queued return must wait for
// an outstanding read, while a return before the first read touches nothing.
Readable.prototype.iterator = function iterator(options = {}) {
  if (options === null || typeof options !== 'object') throw invalid('options','an object');
  if (options.destroyOnReturn !== undefined && typeof options.destroyOnReturn !== 'boolean') {
    throw invalid('options.destroyOnReturn','a boolean');
  }
  const stream = this;
  const requests = core.webQueue(Infinity);
  let pending, started = false, done = false, reading = false, paused = false;
  let ended = false, failure, scheduled = false;
  function wake() {
    if (!scheduled && pending) {
      scheduled = true;
      queueMicrotask(() => { scheduled = false; pump(); });
    }
  }
  function onend() { ended = true; wake(); }
  function onerror(error) { failure = error; wake(); }
  function onclose() {
    if (!ended && !failure) failure = stream.errored || prematureClose();
    wake();
  }
  function start() {
    started = true;
    ended = !!stream.readableEnded;
    // destroy(error) stores the error immediately, while its notification may
    // still be waiting for an asynchronous _destroy callback or the next tick.
    // Consuming it now would remove our error listener before delivery.
    const state = stream._readableState;
    if (state.errorEmitted) failure = stream.errored;
    stream.on('readable',wake);
    stream.on('end',onend);
    stream.on('error',onerror);
    stream.on('close',onclose);
    if (state.closeEmitted || (stream.closed && !state.emitClose && !stream.errored)) onclose();
  }
  function finish(error) {
    done = true;
    if (!started) return;
    stream.removeListener('readable',wake);
    stream.removeListener('end',onend);
    stream.removeListener('error',onerror);
    stream.removeListener('close',onclose);
    const destroy = error || options.destroyOnReturn !== false;
    if (!stream.destroyed && destroy && (!ended || stream._readableState.autoDestroy)) {
      // Destruction delivers an error asynchronously. Keep a listener until
      // close even if the consumer has already left its for-await loop.
      stream.once('error',onerror);
      stream.once('close',() => stream.removeListener('error',onerror));
      destroyStream(stream);
    }
  }
  function fulfill(value) {
    const request = pending;
    pending = null;
    paused = false;
    request.resolve({value,done:false});
    pump();
  }
  function reject(error) {
    const request = pending;
    pending = null;
    paused = false;
    finish(error);
    request.reject(error);
    pump();
  }
  function pump() {
    if (reading || paused) return;
    reading = true;
    try {
      while (pending || requests.count()) {
        const request = pending ?? (pending = requests.take(0));
        if (done || request.method !== 'next') {
          pending = null;
          if (!done) finish(request.method === 'throw' ? request.value : undefined);
          if (request.method === 'throw') request.reject(request.value);
          else request.resolve({value:request.value,done:true});
          continue;
        }
        if (!started) start();
        if (failure) { reject(failure); continue; }
        if (ended) {
          pending = null;
          finish();
          request.resolve({value:undefined,done:true});
          continue;
        }
        const chunk = stream.destroyed ? null : stream.read();
        if (chunk === null) {
          if (ended || failure) continue;
          break;
        }
        const then = chunk?.then;
        if (typeof then === 'function') {
          paused = true;
          new Promise((resolve,reject) => Reflect.apply(then,chunk,[resolve,reject]))
            .then(fulfill,reject);
          break;
        }
        fulfill(chunk);
      }
    } catch (error) {
      if (pending) reject(error);
      else throw error;
    } finally { reading = false; }
  }
  function enqueue(method,value) {
    return new Promise((resolve,reject) => {
      requests.put({method,value,resolve,reject},1);
      pump();
    });
  }
  return {
    stream,
    [Symbol.asyncIterator]() { return this; },
    next() { return enqueue('next'); },
    return(value) { return enqueue('return',value); },
    throw(error) { return enqueue('throw',error); },
    async [asyncDispose]() { await this.return(); },
  };
};
Readable.prototype[Symbol.asyncIterator] = function () { return this.iterator(); };

function finished(stream, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  options = options || {};
  if (typeof callback !== 'function') throw invalid('callback', 'a function');
  if (!stream || typeof stream.on !== 'function') {
    const state = webReads.get(stream) || webWrites.get(stream);
    if (state) return webFinished(stream, state, options.signal, R.bindStreamEnd(callback));
    throw invalid('stream', 'a stream');
  }
  callback = R.bindStreamEnd(callback);
  const rs = stream._readableState, ws = stream._writableState;
  let wantRead = options.readable ?? !!(rs || stream.readable);
  let wantWrite = options.writable ?? !!(ws || stream.writable);
  let completed = false;
  // HTTP responses are legacy streams with a separate close after finish.
  const waitForClose = (!rs && !ws && R.httpInternals?.isServerResponse(stream)) ||
    !!((rs?.autoDestroy && rs.emitClose || ws?.autoDestroy && ws.emitClose) &&
      (!rs || wantRead || rs.endEmitted) && (!ws || wantWrite || ws.finished));
  let abortListener;
  function cleanup() {
    stream.removeListener('end', onend);
    stream.removeListener('finish', onfinish);
    stream.removeListener('error', onerror);
    stream.removeListener('close', onclose);
    abortListener?.[disposal]();
  }
  function done(err) {
    if (completed) return;
    completed = true;
    if (options.cleanup) cleanup();
    callback.call(stream, err);
  }
  function check() {
    if (stream.readableEnded) wantRead = false;
    if (stream.writableFinished) wantWrite = false;
    if (!wantRead && !wantWrite && (!waitForClose || stream.closed)) done();
  }
  function onend() { wantRead = false; check(); }
  function onfinish() { wantWrite = false; check(); }
  function onerror(err) { done(err); }
  function onclose() {
    if (options.error !== false && stream.errored) return done(stream.errored);
    if (wantRead && !stream.readableEnded || wantWrite && !stream.writableFinished) done(prematureClose());
    else done();
  }
  stream.on('end', onend);
  stream.on('finish', onfinish);
  if (options.error !== false) stream.on('error', onerror);
  stream.on('close', onclose);
  if (options.signal) {
    abortListener = EventEmitter.addAbortListener(options.signal, () => {
      cleanup();
      done(aborted(options.signal));
    });
  }
  if (stream.closed) next(onclose);
  else if (stream.errored && options.error !== false) next(onerror, stream.errored);
  else next(check);
  return cleanup;
}

function aborted(signal) {
  return new R.AbortError(undefined, signal ? { cause: signal.reason } : undefined);
}
function asReadable(value, webObjectMode = false) {
  if (typeof value?.pipe === 'function') return value;
  if (typeof value?.getReader === 'function') return Readable.fromWeb(value, { objectMode:webObjectMode });
  if (value?.readable?.getReader && value?.writable?.getWriter) {
    return Duplex.fromWeb(value, { objectMode:webObjectMode });
  }
  if (value?.readable && value?.writable) return Duplex.from(value);
  return Readable.from(value);
}

function runPipeline(stages, options, callback) {
  if (stages.length === 1 && Array.isArray(stages[0])) stages = stages[0];
  if (stages.length < 2) throw coded('ERR_MISSING_ARGS', 'At least two streams are required', TypeError);
  const controller = new AbortController();
  const context = { signal: controller.signal };
  const owned = [], releaseOutput = [], closed = new WeakSet();
  let stopped = false, pending = 0, result, abortListener, fallback;
  function finish(err) {
    if (stopped) return;
    if (!err && --pending !== 0) return;
    stopped = true;
    if (fallback) clearImmediate(fallback);
    abortListener?.[disposal]();
    controller.abort(err);
    const closing = new Set();
    let sent = false;
    function notify() {
      if (sent || closing.size) return;
      sent = true;
      next(callback, err, result);
    }
    function settled() {
      if (closing.delete(this)) notify();
    }
    if (err) {
      const teardown = [];
      for (const stream of owned) {
        if (closed.has(stream) || stream.destroyed || typeof stream.destroy !== 'function') continue;
        teardown.push(stream);
        // Closing an iterator can itself be asynchronous. The pipeline
        // callback must run after the associated error and close events.
        if (stream._readableState?.emitClose || stream._writableState?.emitClose) {
          if (!closing.has(stream)) stream.once('close', settled);
          closing.add(stream);
        }
      }
      for (const stream of teardown) stream.destroy(err);
    } else {
      // A readable tail is returned to its caller. Future errors belong to
      // that caller, even if the writable side already finished successfully.
      for (const cleanup of releaseOutput) cleanup();
    }
    owned.length = releaseOutput.length = 0;
    notify();
  }
  function onError(error) {
    // A stage can report a real failure after an iterator returned early.
    // Let its own completion callback distinguish cancellation from failure.
    if (error?.code !== 'ABORT_ERR' && error?.code !== 'ERR_STREAM_PREMATURE_CLOSE') finish(error);
  }
  function watch(stream, readable, writable, tail = false) {
    owned.push(stream);
    pending++;
    function onClose() { closed.add(stream); }
    stream.on('close', onClose);
    const unwatch = finished(stream, { readable, writable }, err => {
      // A throwing generator returns its source iterator before its own
      // rejection is delivered. Preserve that rejection over teardown noise.
      if (err && !tail && pending > 1 && (err.code === 'ABORT_ERR' || err.code === 'ERR_STREAM_PREMATURE_CLOSE')) {
        if (!stopped && !fallback) fallback = setImmediate(finish, err);
      } else finish(err);
    });
    stream.on('error', onError);
    if (tail) releaseOutput.push(() => {
      unwatch();
      stream.removeListener('close', onClose);
      stream.removeListener('error', onError);
    });
  }
  function pipe(source, destination, end, tail) {
    // Observe each direction independently of the lifetime of its host
    // stream. A duplex may finish writing before its readable side closes,
    // and a downstream close must never leave its upstream blocked on drain.
    let ended = !end;
    function onClose() {
      if (!ended && !source.readableEnded && !destination.errored) finish(prematureClose());
    }
    function endDestination() {
      if (ended || stopped) return;
      ended = true;
      destination.end();
    }
    destination.on('close', onClose);
    source.pipe(destination, { end:false });
    if (end) {
      if (source.readableEnded) next(endDestination);
      else source.once('end', endDestination);
    }
    finished(source, { readable:true, writable:false }, error => {
      if (error) onError(error);
      else endDestination();
    });
    const unwatch = finished(destination, { readable:false, writable:end }, error => {
      if (error) onError(error);
      else if (end && !ended && !source.readableEnded) finish(prematureClose());
    });
    if (tail) releaseOutput.push(() => {
      unwatch();
      destination.removeListener('close', onClose);
    });
  }
  const first = stages[0];
  let previous = asReadable(typeof first === 'function' ? first(context) : first, true);
  watch(previous, true, false);
  for (let i = 1; i < stages.length; i++) {
    const stage = stages[i], last = i === stages.length - 1;
    if (typeof stage === 'function') {
      const output = stage(previous, context);
      if (last) {
        // An async generator runs only when pulled. Pump it into a readable
        // result even when the caller only awaits pipeline completion.
        const final = new PassThrough({ objectMode:true });
        owned.push(final);
        final.on('error',finish);
        releaseOutput.push(() => final.removeListener('error',finish));
        pending++;
        const pump = async () => {
          if (output?.then) {
            result = await output;
            if (result != null) final.write(result);
          } else {
            const iterable = output?.getReader ? Readable.fromWeb(output) : output;
            if (!iterable?.[Symbol.asyncIterator] && !iterable?.[Symbol.iterator]) {
              throw coded('ERR_INVALID_RETURN_VALUE','Expected an iterable or Promise from destination',TypeError);
            }
            for await (const chunk of iterable) {
              if (stopped) return;
              if (!final.write(chunk)) await EventEmitter.once(final,'drain');
            }
          }
          if (!stopped && options.end !== false) {
            await new Promise((resolve,reject) => final.end(err => err ? reject(err) : resolve()));
          }
        };
        pump().then(() => finish(),finish);
        previous = final;
      } else {
        previous = asReadable(output, true);
        watch(previous,true,false);
      }
      continue;
    }
    let destination = stage;
    if (typeof stage?.getWriter === 'function') destination = Writable.fromWeb(stage, { objectMode:true });
    else if (stage?.writable?.getWriter && stage?.readable?.getReader) {
      destination = Duplex.fromWeb(stage, { objectMode:true });
    }
    else if (typeof stage?.write !== 'function') destination = Duplex.from(stage);
    const end = !last || options.end !== false;
    const tail = last && !!destination.readable;
    if (end) watch(destination, !last, true, tail);
    else {
      owned.push(destination);
      destination.on('error', finish);
      if (tail) releaseOutput.push(() => destination.removeListener('error', finish));
    }
    pipe(previous, destination, end, tail);
    previous = destination;
  }
  if (options.signal) abortListener = EventEmitter.addAbortListener(options.signal, () => finish(aborted(options.signal)));
  return previous;
}

function pipeline(...stages) {
  const callback = stages.pop();
  if (typeof callback !== 'function') throw invalid('callback', 'a function');
  return runPipeline(stages, {}, callback);
}
const promises = {
  finished(stream, options) {
    if (options?.cleanup !== undefined && typeof options.cleanup !== 'boolean') {
      throw R.invalidArgType('options.cleanup', 'boolean', options.cleanup);
    }
    return new Promise((resolve, reject) => finished(stream, options, err => err ? reject(err) : resolve()));
  },
  pipeline(...stages) {
    const last = stages[stages.length - 1];
    const options = last && typeof last === 'object' && !Array.isArray(last) &&
      !last.write && !last.getWriter && !last.readable && !last.writable ? stages.pop() : {};
    return new Promise((resolve, reject) => {
      runPipeline(stages, options, (err, result) => err ? reject(err) : resolve(result));
    });
  },
};
finished[Symbol.for('nodejs.util.promisify.custom')] = promises.finished;
pipeline[Symbol.for('nodejs.util.promisify.custom')] = promises.pipeline;
Object.assign(Stream, { finished, pipeline, promises });
R.builtins['stream/promises'] = promises;

// Keep Web stream ownership distinct from the classic stream's flowing state.
const webReads = new WeakMap(), webWrites = new WeakMap();
const webReader = new WeakMap(), webWriter = new WeakMap(), webControllers = new WeakMap();
const webToken = Symbol('stream.web');
const invalidState = text => coded('ERR_INVALID_STATE', 'Invalid state: ' + text, TypeError);

// Observing completion does not acquire the lock. A reader/writer may be
// released and replaced while the same stream still has work in flight.
function webFinished(stream, state, signal, callback) {
  let active = true, abortListener;
  function cleanup() {
    active = false;
    state.watchers?.delete(done);
    abortListener?.[disposal]();
  }
  function done(err) {
    if (!active) return;
    cleanup();
    callback.call(stream, err);
  }
  if (signal) abortListener = EventEmitter.addAbortListener(signal, () => done(aborted(signal)));
  if (state.phase === 'closed' || state.phase === 'errored' && !state.aborting) {
    queueMicrotask(() => done(state.error));
  } else {
    (state.watchers ??= new Set()).add(done);
  }
  return cleanup;
}
function webFinishedNotify(state) {
  if (!state.watchers) return;
  for (const done of state.watchers) queueMicrotask(() => done(state.error));
  state.watchers.clear();
}

function deferred(observed = false) {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  if (observed) promise.catch(noop);
  return { promise, resolve, reject };
}
function webHigh(strategy, fallback) {
  const high = strategy?.highWaterMark === undefined ? fallback : Number(strategy.highWaterMark);
  if (!(high >= 0)) throw coded('ERR_INVALID_ARG_VALUE', 'Invalid highWaterMark', RangeError);
  return high;
}
function costOf(strategy, chunk) {
  const cost = strategy?.size ? Number(strategy.size(chunk)) : 1;
  if (!(cost >= 0) || !Number.isFinite(cost)) {
    throw coded('ERR_INVALID_ARG_VALUE', 'Invalid chunk size', RangeError);
  }
  return cost;
}
function illegalConstructor(token) {
  if (token !== webToken) throw coded('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor', TypeError);
}
function moveBytes(value) {
  const { buffer, byteOffset, byteLength } = value;
  const moved = typeof buffer.transfer === 'function' ? buffer.transfer() :
    structuredClone(buffer, { transfer: [buffer] });
  return new Uint8Array(moved, byteOffset, byteLength);
}
function webPull(rs) {
  if (!rs.started || rs.phase !== 'open' || rs.closing ||
      (!rs.reads.length && rs.queue.desired() <= 0) || typeof rs.source.pull !== 'function') return;
  if (rs.pulling) { rs.again = true; return; }
  rs.pulling = true;
  let result;
  try { result = rs.source.pull(rs.controller); }
  catch (err) { webReadError(rs, err); return; }
  Promise.resolve(result).then(() => {
    rs.pulling = false;
    if (rs.again) {
      rs.again = false;
      webPull(rs);
    }
  }, err => webReadError(rs, err));
}
function webReadError(rs, reason) {
  if (rs.phase !== 'open') return;
  rs.phase = 'errored';
  rs.error = reason;
  rs.queue.clear();
  rs.request = null;
  for (const item of rs.reads.splice(0)) item.reject(reason);
  rs.reader?.closed.reject(reason);
  webFinishedNotify(rs);
}
function byteResult(item) {
  if (item.ctor === DataView) return new DataView(item.view.buffer, item.view.byteOffset, item.filled);
  return new item.ctor(item.view.buffer, item.view.byteOffset, item.filled / item.unit);
}
function webReadDrain(rs) {
  while (rs.reads.length && rs.queue.count()) {
    const item = rs.reads[0];
    if (item.view && rs.request) {
      // A source that enqueues rather than respond() must lose its old view
      // before that buffer is populated with the enqueued bytes.
      item.view = moveBytes(item.view);
      rs.request = null;
    }
    if (item.view && !item.auto) {
      let remaining = rs.queue.byteCount(item.view.length, item.filled, item.min, item.unit);
      while (remaining) {
        const chunk = rs.queue.take(remaining);
        item.view.set(chunk, item.filled);
        item.filled += chunk.length;
        remaining -= chunk.length;
      }
      if (item.filled < item.min) {
        if (rs.closing) webReadError(rs, invalidState('ReadableStream closed'));
        break;
      }
      item.resolve({ value: byteResult(item), done: false });
    } else item.resolve({ value: rs.queue.take(0), done: false });
    rs.reads.shift();
    rs.request = null;
  }
  if (rs.closing && !rs.queue.count() && rs.phase === 'open') {
    rs.phase = 'closed';
    // The producer still owns outstanding byte views until it responds with
    // zero. Default-reader and cancellation requests need no returned view.
    if (rs.canceling || !rs.reads[0]?.view) {
      rs.request = null;
      for (const pending of rs.reads.splice(0)) pending.resolve({ value:undefined, done:true });
    } else if (rs.reads[0].auto) {
      for (const pending of rs.reads) pending.resolve({ value:undefined, done:true });
    }
    rs.reader?.closed.resolve();
    webFinishedNotify(rs);
  }
  webPull(rs);
}
function webReadClose(rs) {
  if (rs.phase !== 'open' || rs.closing) throw invalidState('Controller is already closed');
  const first = rs.reads[0];
  if (first?.view && first.filled % first.unit) {
    const err = invalidState('Partial read');
    webReadError(rs, err);
    throw err;
  }
  rs.closing = true;
  webReadDrain(rs);
}
function webEnqueue(rs, chunk) {
  if (rs.phase !== 'open' || rs.closing) throw invalidState('Controller is already closed');
  if (rs.bytes) {
    if (!ArrayBuffer.isView(chunk)) throw invalid('chunk', 'an ArrayBufferView');
    if (!chunk.byteLength) throw invalidState('Chunk must be nonempty');
    chunk = moveBytes(chunk);
  }
  try {
    const cost = rs.bytes ? chunk.byteLength : rs.reads.length ? 0 : costOf(rs.strategy, chunk);
    rs.queue.put(chunk, cost);
  } catch (err) { webReadError(rs, err); throw err; }
  webReadDrain(rs);
}
async function webReadCancel(rs, reason) {
  rs.disturbed = true;
  if (rs.phase === 'closed') return;
  if (rs.phase === 'errored') throw rs.error;
  rs.queue.clear();
  rs.canceling = true;
  rs.closing = true;
  webReadDrain(rs);
  await rs.source.cancel?.(reason);
}

class ReadableStreamDefaultController {
  constructor(key, state) { illegalConstructor(key); webControllers.set(this, state); }
  get desiredSize() {
    const rs = webControllers.get(this);
    return rs.phase === 'errored' ? null : rs.phase === 'closed' ? 0 : rs.queue.desired();
  }
  close() { webReadClose(webControllers.get(this)); }
  enqueue(chunk) { webEnqueue(webControllers.get(this), chunk); }
  error(reason) { webReadError(webControllers.get(this), reason); }
}
class ReadableByteStreamController extends ReadableStreamDefaultController {
  get byobRequest() {
    const rs = webControllers.get(this);
    if (!rs.reads[0]?.view) return null;
    return rs.request ?? (rs.request = new ReadableStreamBYOBRequest(webToken, rs));
  }
}
class ReadableStreamBYOBRequest {
  constructor(key, state) { illegalConstructor(key); webControllers.set(this, state); }
  get view() {
    const rs = webControllers.get(this);
    if (rs.request !== this) return null;
    const item = rs.reads[0];
    return item.view.subarray(item.filled);
  }
  respond(n) {
    const rs = webControllers.get(this);
    if (rs.request !== this) throw invalidState('BYOB request no longer active');
    const item = rs.reads[0];
    if (!Number.isInteger(n) || n < 0 || n > item.view.length - item.filled) {
      throw coded('ERR_INVALID_ARG_VALUE', 'Invalid bytesWritten', RangeError);
    }
    if ((n === 0) !== (rs.phase === 'closed')) {
      throw coded('ERR_INVALID_ARG_VALUE', "The argument 'bytesWritten' is invalid. Received " + n, TypeError);
    }
    item.view = moveBytes(item.view);
    item.filled += n;
    rs.request = null;
    if (rs.phase === 'closed') {
      for (const pending of rs.reads.splice(0)) {
        pending.resolve({ value:pending.auto ? undefined : byteResult(pending), done:true });
      }
      return;
    }
    if (item.filled >= item.min) {
      item.filled = rs.queue.returnTail(item.view, item.filled, item.unit);
      rs.reads.shift();
      item.resolve({ value: byteResult(item), done: false });
    }
    webReadDrain(rs);
  }
  respondWithNewView(view) {
    const dest = this.view;
    if (!dest) throw invalidState('BYOB request no longer active');
    if (!ArrayBuffer.isView(view)) throw invalid('view', 'an ArrayBufferView');
    const rs = webControllers.get(this);
    if (!view.byteLength && rs.phase !== 'closed') throw invalidState('View is zero-length');
    if (view.byteLength > dest.byteLength || view.byteOffset !== dest.byteOffset ||
        view.buffer.byteLength !== dest.buffer.byteLength) {
      throw coded('ERR_INVALID_ARG_VALUE', "The argument 'view' is invalid", RangeError);
    }
    const item = rs.reads[0];
    item.view = new Uint8Array(view.buffer, item.view.byteOffset, item.view.length);
    this.respond(view.byteLength);
  }
}

function attachReader(reader, stream, byob) {
  const rs = webReads.get(stream);
  if (!rs) throw invalid('stream', 'a ReadableStream');
  if (rs.reader) throw invalidState('ReadableStream is locked');
  if (byob && !rs.bytes) throw coded('ERR_INVALID_ARG_VALUE', 'The stream must be a byte stream', TypeError);
  const state = { rs, byob, closed:deferred(true) };
  rs.reader = state;
  webReader.set(reader, state);
  if (rs.phase === 'closed') state.closed.resolve();
  if (rs.phase === 'errored') state.closed.reject(rs.error);
}
function webRead(reader, view, options) {
  const handle = webReader.get(reader);
  const rs = handle?.rs;
  if (!rs) return Promise.reject(invalidState('The reader has been released'));
  rs.disturbed = true;
  if (rs.phase === 'errored') return Promise.reject(rs.error);
  const item = deferred();
  if (handle.byob) {
    if (!ArrayBuffer.isView(view)) return Promise.reject(invalid('view', 'an ArrayBufferView'));
    if (!view.byteLength) return Promise.reject(invalidState('View or Viewed ArrayBuffer is zero-length or detached'));
    const unit = view.BYTES_PER_ELEMENT || 1;
    const min = options?.min ?? 1;
    if (typeof min !== 'number') return Promise.reject(invalid('options.min', 'of type number'));
    if (!Number.isInteger(min) || min < 1) {
      return Promise.reject(coded('ERR_INVALID_ARG_VALUE', 'Invalid options.min', TypeError));
    }
    if (min * unit > view.byteLength) {
      return Promise.reject(coded('ERR_OUT_OF_RANGE', 'Invalid min', RangeError));
    }
    const ctor = view.constructor;
    try { Object.assign(item, { view: moveBytes(view), ctor, unit, filled:0, min: min * unit }); }
    catch (err) { return Promise.reject(err); }
  } else if (rs.auto && rs.phase === 'open' && !rs.queue.count()) {
    let buffer;
    try { buffer = new Uint8Array(rs.auto); }
    catch (err) { return Promise.reject(err); }
    Object.assign(item, { view:buffer, ctor:Uint8Array, unit:1, filled:0, min:1, auto:true });
  }
  if (rs.phase === 'closed') return Promise.resolve({ value:item.view ? byteResult(item) : undefined, done:true });
  rs.reads.push(item);
  webReadDrain(rs);
  return item.promise;
}
class ReadableStreamDefaultReader {
  constructor(stream) { attachReader(this, stream, new.target === ReadableStreamBYOBReader); }
  get closed() { return webReader.get(this).closed.promise; }
  read() { return webRead(this); }
  cancel(reason) {
    const rs = webReader.get(this).rs;
    return rs ? webReadCancel(rs, reason) : Promise.reject(invalidState('Reader released'));
  }
  releaseLock() {
    const state = webReader.get(this);
    if (!state.rs) return;
    const rs = state.rs;
    const err = invalidState('Reader released');
    rs.reader = null;
    rs.request = null;
    state.rs = null;
    for (const item of rs.reads.splice(0)) item.reject(err);
    if (rs.phase !== 'open') state.closed = deferred(true);
    state.closed.reject(err);
  }
}
class ReadableStreamBYOBReader extends ReadableStreamDefaultReader {
  read(view, options) { return webRead(this, view, options); }
}

function webTee(stream, cloneForBranch2 = false) {
  if (!webReads.has(stream)) throw invalid('stream', 'a ReadableStream');
  if (typeof cloneForBranch2 !== 'boolean') throw invalid('cloneForBranch2', 'of type boolean');
  const reader = stream.getReader();
  const controllers = [], reasons = [], canceled = [false, false];
  const bytes = webReads.get(stream).bytes;
  const bothDone = deferred(true);
  let reading = null, ended = false;
  async function pump() {
    try {
      const { value, done } = await reader.read();
      if (done) {
        ended = true;
        controllers.forEach((c,i) => { if (!canceled[i]) c.close(); });
        bothDone.resolve();
      } else {
        const second = bytes ? value.slice() :
          cloneForBranch2 && !canceled[1] ? structuredClone(value) : value;
        if (!canceled[0]) controllers[0].enqueue(value);
        if (!canceled[1]) controllers[1].enqueue(second);
      }
    } catch (err) {
      ended = true;
      controllers.forEach((c,i) => { if (!canceled[i]) c.error(err); });
      if (cloneForBranch2) bothDone.resolve(reader.cancel(err));
      else bothDone.resolve();
    } finally { reading = null; }
  }
  return [0,1].map(i => new ReadableStream({
    type: bytes ? 'bytes' : undefined,
    start(controller) { controllers[i] = controller; },
    pull() { if (!ended) return reading || (reading = pump()); },
    cancel(reason) {
      canceled[i] = true;
      reasons[i] = reason;
      if (canceled[0] && canceled[1]) {
        ended = true;
        bothDone.resolve(reader.cancel(reasons));
      }
      return bothDone.promise;
    },
  }));
}
async function pipeWeb(source, destination, options = {}) {
  if (source.locked || destination.locked) throw invalidState('Stream is locked');
  if (typeof destination.getWriter !== 'function') throw invalid('destination', 'a WritableStream');
  const { signal, preventAbort, preventCancel, preventClose } = options;
  const reader = source.getReader(), writer = destination.getWriter();
  const result = deferred();
  let stopping = false, reading = false, idle, listener;
  // The writer can accept multiple chunks up to its high-water mark.
  // Track all accepted writes so shutdown waits even with preventAbort.
  const writes = {
    pending:0,
    failed:false,
    resolve() {
      if (--this.pending === 0) idle?.resolve();
    },
    reject(error) {
      if (!this.failed) { this.failed = true; this.failure = error; }
      this.resolve();
      stop('destination', error);
    },
  };
  async function shutdown(origin, reason) {
    if (writes.pending) idle = deferred();
    // The initial start() reactions precede cancellation of a pipe with
    // an already aborted signal, even when no writes were ever queued.
    await idle?.promise;
    if (origin === 'end') {
      if (writes.failed) throw writes.failure;
      if (!preventClose) await writer.close();
      return;
    }
    const actions = [];
    if (origin !== 'destination' && !preventAbort) actions.push(writer.abort(reason));
    if (origin !== 'source' && !preventCancel) actions.push(reader.cancel(reason));
    await Promise.all(actions);
    throw reason;
  }
  function stop(origin, reason) {
    if (stopping) return;
    stopping = true;
    shutdown(origin, reason).then(result.resolve, result.reject);
  }
  function onAbort() {
    const reason = signal.reason;
    stop('signal', reason instanceof R.AbortError ? new DOMException(reason.message, 'AbortError') : reason);
  }
  async function transfer() {
    while (!stopping) {
      if (writer.desiredSize <= 0) {
        try { await writer.ready; }
        catch (error) { stop('destination', error); return; }
        if (stopping) return;
      }
      reading = true;
      const item = await reader.read();
      reading = false;
      // A read already fulfilled before shutdown owns its chunk. Forward
      // it only while we still hold the destination writer.
      if (!webWriter.get(writer).ws) return;
      if (item.done) return stop('end');
      webWriteChunk(writer, item.value, writes);
      if (writes.failed) return stop('destination', writes.failure);
    }
  }
  try {
    if (signal?.aborted) onAbort();
    else if (signal) listener = EventEmitter.addAbortListener(signal, onAbort);
    // Either side can finish while the other side is blocked. Observe
    // both once, without retaining one abort reaction for each chunk.
    reader.closed.then(() => { if (!reading) stop('end'); }, error => stop('source', error));
    writer.closed.then(() => stop('destination', invalidState('Destination WritableStream is closed')),
      error => stop('destination', error));
    transfer().catch(error => stop('source', error));
    return await result.promise;
  } finally {
    listener?.[disposal]();
    reader.releaseLock();
    writer.releaseLock();
  }
}

class ReadableStream {
  constructor(source = {}, strategy = {}) {
    const bytes = source.type === 'bytes';
    const auto = bytes ? source.autoAllocateChunkSize : undefined;
    if (auto !== undefined && (!Number.isInteger(auto) || auto < 1)) {
      throw coded('ERR_INVALID_ARG_VALUE', "The property 'source.autoAllocateChunkSize' is invalid", TypeError);
    }
    if (source.type !== undefined && !bytes) throw coded('ERR_INVALID_ARG_VALUE', 'Invalid stream type', RangeError);
    if (bytes && strategy.size != null) throw coded('ERR_INVALID_ARG_VALUE', 'Unexpected size for byte stream', RangeError);
    const rs = {
      source, strategy, bytes, auto, phase:'open', reads:[], disturbed:false, reader:null,
      queue: core.webQueue(webHigh(strategy, bytes ? 0 : 1)),
    };
    webReads.set(this, rs);
    const Controller = bytes ? ReadableByteStreamController : ReadableStreamDefaultController;
    rs.controller = new Controller(webToken, rs);
    const start = source.start?.(rs.controller);
    Promise.resolve(start).then(() => { rs.started = true; webPull(rs); }, err => webReadError(rs, err));
  }
  static from(iterable) {
    const method = iterable[Symbol.asyncIterator] ?? iterable[Symbol.iterator];
    if (typeof method !== 'function') {
      throw coded('ERR_ARG_NOT_ITERABLE', R.builtins.util.format('%s must be iterable', iterable), TypeError);
    }
    const iterator = Reflect.apply(method, iterable, []);
    if (iterator === null || (typeof iterator !== 'object' && typeof iterator !== 'function')) {
      throw invalidState('The iterator method must return an object');
    }
    // GetIteratorDirect captures next once. The return method is looked
    // up at cancellation time and receives the caller's reason.
    const advance = iterator.next;
    function checkResult(item, name) {
      if (item === null || typeof item !== 'object') {
        throw invalidState('The promise returned by the iterator.' + name + '() method must fulfill with an object');
      }
    }
    return new ReadableStream({
      async pull(controller) {
        const item = await Reflect.apply(advance, iterator, []);
        checkResult(item, 'next');
        if (item.done) controller.close();
        else {
          const value = item.value;
          if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
            controller.enqueue(await value);
          } else controller.enqueue(value);
        }
      },
      async cancel(reason) {
        const close = iterator.return;
        if (close !== undefined) checkResult(await Reflect.apply(close, iterator, [reason]), 'return');
      },
    }, { highWaterMark:0 });
  }
  get locked() { return !!webReads.get(this).reader; }
  getReader(options) {
    if (options?.mode === 'byob') return new ReadableStreamBYOBReader(this);
    if (options?.mode !== undefined) throw coded('ERR_INVALID_ARG_VALUE', 'Invalid reader mode', TypeError);
    return new ReadableStreamDefaultReader(this);
  }
  cancel(reason) {
    if (this.locked) return Promise.reject(invalidState('ReadableStream is locked'));
    return webReadCancel(webReads.get(this), reason);
  }
  pipeTo(destination, options) { return pipeWeb(this, destination, options); }
  pipeThrough(transform, options) {
    if (this.locked || transform.writable.locked) throw invalidState('Stream is locked');
    this.pipeTo(transform.writable, options).catch(noop);
    return transform.readable;
  }
  tee() { return webTee(this); }
  values(options) {
    const reader = this.getReader();
    let ended = false;
    return {
      [Symbol.asyncIterator]() { return this; },
      async next() {
        if (ended) return { done:true, value:undefined };
        try {
          const item = await reader.read();
          if (item.done) { ended = true; reader.releaseLock(); }
          return item;
        } catch (err) { ended = true; reader.releaseLock(); throw err; }
      },
      async return(value) {
        if (!ended) {
          ended = true;
          try { if (!options?.preventCancel) await reader.cancel(value); }
          finally { reader.releaseLock(); }
        }
        return { done:true, value };
      },
    };
  }
}
ReadableStream.prototype[Symbol.asyncIterator] = ReadableStream.prototype.values;

function webWriteError(ws, reason) {
  if (ws.phase === 'closed' || ws.phase === 'errored') return;
  ws.phase = 'errored';
  ws.error = reason;
  if (ws.writer) {
    if (!ws.aborting) ws.writer.closed.reject(reason);
    if (!ws.writer.blocked) ws.writer.ready = deferred(true);
    ws.writer.ready.reject(reason);
  }
  if (!ws.aborting) webFinishedNotify(ws);
}
function webPressure(ws) {
  const writer = ws.writer;
  if (!writer) return;
  if (ws.phase === 'open' && ws.high <= ws.queued) {
    if (!writer.blocked) writer.ready = deferred(true);
    writer.blocked = true;
  } else if (ws.phase !== 'errored') {
    writer.ready.resolve();
    writer.blocked = false;
  }
}
function webOperate(ws, operation) {
  // Run the sink immediately once it has started and is idle. Publish
  // the pending operation before entering a sink that may call abort().
  const before = ws.previous;
  const current = deferred();
  const settled = current.promise.then(clear, clear);
  ws.previous = settled;
  function clear() {
    if (ws.previous === settled) ws.previous = null;
  }
  async function run() {
    if (ws.phase === 'errored') return current.reject(ws.error);
    try { await operation(); current.resolve(); }
    catch (err) { webWriteError(ws, err); current.reject(err); }
  }
  if (before) before.then(run);
  else run();
  return current.promise;
}
function webWriteClose(ws) {
  if (ws.phase === 'errored') return Promise.reject(ws.error);
  if (ws.phase !== 'open') return Promise.reject(invalidState('WritableStream is closed'));
  ws.phase = 'closing';
  webPressure(ws);
  return webOperate(ws, async () => {
    await ws.sink.close?.();
    ws.phase = 'closed';
    ws.writer?.closed.resolve();
    webFinishedNotify(ws);
  });
}
async function webAbort(ws, reason) {
  if (ws.aborting) return ws.aborting.promise;
  if (ws.phase === 'closed' || ws.phase === 'errored') return;
  const pending = ws.aborting = deferred(true);
  ws.abort.abort(reason);
  webWriteError(ws, reason);
  try {
    if (ws.previous) await ws.previous;
    await ws.sink.abort?.(reason);
    pending.resolve();
  } catch (err) {
    pending.reject(err);
    throw err;
  } finally {
    ws.aborting = null;
    ws.writer?.closed.reject(reason);
    webFinishedNotify(ws);
  }
}
class WritableStreamDefaultController {
  constructor(key, state) { illegalConstructor(key); webControllers.set(this, state); }
  get signal() { return webControllers.get(this).abort.signal; }
  error(reason) { webWriteError(webControllers.get(this), reason); }
}
// Both public writes and internal pipe requests go through the same
// strategy, lock and backpressure checks. The latter report a failure
// before queueing directly on the request, and count only queued writes.
function webWriteChunk(writer, chunk, request) {
  function failed(reason) {
    if (!request) return Promise.reject(reason);
    request.failed = true;
    request.failure = reason;
  }
  const handle = webWriter.get(writer);
  const ws = handle?.ws;
  if (!ws) return failed(invalidState('Writer released'));
  let size;
  try { size = costOf(ws.strategy, chunk); }
  catch (err) { webWriteError(ws, err); return failed(err); }
  // A user-supplied size algorithm may release the writer or close the
  // stream. Check the state again before changing any queue accounting.
  if (handle.ws !== ws) return failed(invalidState('Mismatched WritableStreams'));
  if (ws.phase === 'errored') return failed(ws.error);
  if (ws.phase !== 'open') return failed(invalidState('WritableStream is closed'));
  ws.queued += size;
  webPressure(ws);
  // A sink may synchronously abort the pipe inside its write() callback.
  if (request) request.pending++;
  const result = webOperate(ws, async () => {
    await ws.sink.write?.(chunk, ws.controller);
    ws.queued = Math.max(0, ws.queued - size);
    webPressure(ws);
  });
  if (!request) return result;
  result.then(() => request.resolve(), error => request.reject(error));
}
class WritableStreamDefaultWriter {
  constructor(stream) {
    const ws = webWrites.get(stream);
    if (!ws) throw invalid('stream', 'a WritableStream');
    if (ws.writer) throw invalidState('WritableStream is locked');
    const handle = { ws, ready:deferred(true), closed:deferred(true), blocked:false };
    ws.writer = handle;
    webWriter.set(this, handle);
    if (ws.phase === 'closed') handle.closed.resolve();
    if (ws.phase === 'errored') {
      if (!ws.aborting) handle.closed.reject(ws.error);
      handle.ready.reject(ws.error);
    } else webPressure(ws);
  }
  get closed() { return webWriter.get(this).closed.promise; }
  get ready() { return webWriter.get(this).ready.promise; }
  get desiredSize() {
    const ws = webWriter.get(this).ws;
    if (!ws) throw invalidState('Writer released');
    return ws.phase === 'errored' ? null : ws.phase === 'closed' ? 0 : ws.high - ws.queued;
  }
  write(chunk) {
    return webWriteChunk(this, chunk);
  }
  close() {
    const ws = webWriter.get(this).ws;
    return ws ? webWriteClose(ws) : Promise.reject(invalidState('Writer released'));
  }
  abort(reason) {
    const ws = webWriter.get(this).ws;
    return ws ? webAbort(ws, reason) : Promise.reject(invalidState('Writer released'));
  }
  releaseLock() {
    const handle = webWriter.get(this);
    const ws = handle.ws;
    if (!ws) return;
    ws.writer = null;
    handle.ws = null;
    const error = invalidState('Writer released');
    if (!handle.blocked) handle.ready = deferred(true);
    if (ws.phase === 'closed' || ws.phase === 'errored') handle.closed = deferred(true);
    handle.ready.reject(error);
    handle.closed.reject(error);
  }
}
class WritableStream {
  constructor(sink = {}, strategy = {}) {
    if (sink.type !== undefined) throw coded('ERR_INVALID_ARG_VALUE', 'Invalid stream type', RangeError);
    const ws = {
      sink, strategy, high:webHigh(strategy,1), queued:0, abort:new AbortController(),
      phase:'open', writer:null,
    };
    webWrites.set(this, ws);
    ws.controller = new WritableStreamDefaultController(webToken, ws);
    const start = sink.start?.(ws.controller);
    const started = Promise.resolve(start).then(() => {
      if (ws.previous === started) ws.previous = null;
    }, err => webWriteError(ws, err));
    ws.previous = started;
  }
  get locked() { return !!webWrites.get(this).writer; }
  getWriter() { return new WritableStreamDefaultWriter(this); }
  close() {
    if (this.locked) return Promise.reject(invalidState('WritableStream is locked'));
    return webWriteClose(webWrites.get(this));
  }
  abort(reason) {
    if (this.locked) return Promise.reject(invalidState('WritableStream is locked'));
    return webAbort(webWrites.get(this), reason);
  }
}

class TransformStreamDefaultController {
  constructor(key, state) { illegalConstructor(key); webControllers.set(this, state); }
  get desiredSize() { return webControllers.get(this).read.desiredSize; }
  enqueue(chunk) { webControllers.get(this).read.enqueue(chunk); }
  error(reason) {
    const state = webControllers.get(this);
    state.read.error(reason);
    state.write.error(reason);
    state.ready.reject(reason);
  }
  terminate() {
    const state = webControllers.get(this);
    state.read.close();
    const err = invalidState('TransformStream has been terminated');
    state.write.error(err);
    state.ready.reject(err);
  }
}
const transformPairs = new WeakMap();
class TransformStream {
  constructor(transformer = {}, writableStrategy, readableStrategy) {
    if (transformer.readableType !== undefined || transformer.writableType !== undefined) {
      throw coded('ERR_INVALID_ARG_VALUE', 'Unexpected transformer type', RangeError);
    }
    const state = { ready:deferred(true) };
    const controller = new TransformStreamDefaultController(webToken, state);
    const readable = new ReadableStream({
      start(read) { state.read = read; },
      pull() { state.ready.resolve(); },
      async cancel(reason) {
        state.ready.reject(reason);
        state.write.error(reason);
        await transformer.cancel?.(reason);
      },
    }, { highWaterMark:0, ...readableStrategy });
    const writable = new WritableStream({
      start(write) {
        state.write = write;
        return Promise.resolve(transformer.start?.(controller)).catch(err => { controller.error(err); throw err; });
      },
      async write(chunk) {
        try {
          if (state.read.desiredSize <= 0) await state.ready.promise;
          state.ready = deferred(true);
          if (transformer.transform) await transformer.transform(chunk, controller);
          else controller.enqueue(chunk);
        } catch (err) { controller.error(err); throw err; }
      },
      async close() {
        try {
          await transformer.flush?.(controller);
          state.read.close();
        } catch (err) { controller.error(err); throw err; }
      },
      async abort(reason) {
        state.read.error(reason);
        state.ready.reject(reason);
        await transformer.cancel?.(reason);
      },
    }, writableStrategy);
    transformPairs.set(this, { readable, writable });
  }
}
class ByteLengthQueuingStrategy {
  constructor(options) {
    if (options?.highWaterMark === undefined) throw invalid('init', 'a queuing strategy');
    this.highWaterMark = Number(options.highWaterMark);
  }
  size(chunk) { return chunk.byteLength; }
}
class CountQueuingStrategy extends ByteLengthQueuingStrategy {
  size() { return 1; }
}
class TextEncoderStream {
  constructor() {
    const encoder = new TextEncoder();
    let remainder = '';
    transformPairs.set(this, new TransformStream({
      transform(chunk, controller) {
        let text = remainder + String(chunk);
        remainder = /[\ud800-\udbff]$/.test(text) ? text.slice(-1) : '';
        if (remainder) text = text.slice(0,-1);
        if (text) controller.enqueue(encoder.encode(text));
      },
      flush(controller) { if (remainder) controller.enqueue(encoder.encode(remainder)); },
    }));
  }
  get encoding() { return 'utf-8'; }
}
const textDecoders = new WeakMap();
class TextDecoderStream {
  constructor(label = 'utf-8', options) {
    const decoder = new TextDecoder(label, options);
    textDecoders.set(this, decoder);
    transformPairs.set(this, new TransformStream({
      transform(chunk, controller) {
        const text = decoder.decode(chunk,{stream:true});
        if (text) controller.enqueue(text);
      },
      flush(controller) {
        const text = decoder.decode();
        if (text) controller.enqueue(text);
      },
    }));
  }
  get encoding() { return textDecoders.get(this).encoding; }
  get fatal() { return textDecoders.get(this).fatal; }
  get ignoreBOM() { return textDecoders.get(this).ignoreBOM; }
}

const codecNames = new Map([
  ['gzip', ['Gzip', 'Gunzip']],
  ['deflate', ['Deflate', 'Inflate']],
  ['deflate-raw', ['DeflateRaw', 'InflateRaw']],
  ['brotli', ['BrotliCompress', 'BrotliDecompress']],
]);
function compressionPair(format, decoding) {
  const name = decoding ? 'DecompressionStream' : 'CompressionStream';
  const prefix = "Failed to construct '" + name + "': 1st argument ";
  if (typeof format === 'symbol') {
    throw coded('ERR_INVALID_ARG_TYPE', prefix + 'is a Symbol and cannot be converted to a string.', TypeError);
  }
  format = String(format);
  const codecs = codecNames.get(format);
  if (!codecs) throw coded('ERR_INVALID_ARG_VALUE', prefix + "'" + format +
    "' is not a valid enum value of type CompressionFormat.", TypeError);
  const codec = R.builtins.zlib['create' + codecs[decoding ? 1 : 0]]({ rejectGarbageAfterEnd:decoding });
  // Both halves report the same error. Preserve the underlying library's code
  // and cause when converting a decompression failure to the Web TypeError.
  let failure;
  function convert(reason) {
    if (!decoding || !(reason instanceof Error) || reason instanceof TypeError) return reason;
    return failure ??= Object.assign(new TypeError('', { cause:reason }), { code:reason.code });
  }
  return {
    readable:toWebReadable(codec, {}, convert),
    writable:toWebWritable(codec, convert, true),
  };
}
class CompressionStream {
  constructor(format) { transformPairs.set(this, compressionPair(format, false)); }
}
class DecompressionStream {
  constructor(format) { transformPairs.set(this, compressionPair(format, true)); }
}
for (const ctor of [TransformStream, TextEncoderStream, TextDecoderStream, CompressionStream, DecompressionStream]) {
  const proto = ctor.prototype;
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key !== 'constructor') Object.defineProperty(proto, key, { enumerable:true });
  }
  for (const key of ['readable', 'writable']) {
    Object.defineProperty(proto, key, {
      enumerable:true, configurable:true,
      get() {
        if (!(this instanceof ctor) || !transformPairs.has(this)) throw invalid('this', 'a ' + ctor.name);
        return transformPairs.get(this)[key];
      },
    });
  }
}

const webAPI = {
  ReadableStream, ReadableStreamDefaultController, ReadableStreamDefaultReader,
  ReadableByteStreamController, ReadableStreamBYOBRequest, ReadableStreamBYOBReader,
  WritableStream, WritableStreamDefaultController, WritableStreamDefaultWriter,
  TransformStream, TransformStreamDefaultController, ByteLengthQueuingStrategy,
  CountQueuingStrategy, TextDecoderStream, TextEncoderStream, CompressionStream, DecompressionStream,
};
for (const [name, ctor] of Object.entries(webAPI)) {
  Object.defineProperty(ctor.prototype, Symbol.toStringTag, { value:name, configurable:true });
  if (!globalThis[name]) Object.defineProperty(globalThis, name, {
    writable:true, configurable:true, value:ctor,
  });
  else webAPI[name] = globalThis[name];
}
webAPI.ReadableStreamTee = function ReadableStreamTee(stream, cloneForBranch2 = false) {
  return webTee(stream, cloneForBranch2);
};
R.builtins['stream/web'] = webAPI;

// The two sides of a transferred stream exchange one chunk per pull. This
// bounds queued data across threads without copying a guest source or sink
// into the receiving realm. TransformStream uses one port per direction.
function transferChannel(port, kind) {
  const state = core.webTransfer(kind);
  const handlers = {};
  const update = () => port[state.action()]();
  function receive([read, operation, value]) {
    if (state.active(read)) handlers[read](operation, value);
  }
  function disconnected(reason) {
    for (const read of [true, false]) receive([read, 'error', reason]);
  }
  port.on('message', receive);
  port.on('messageerror', disconnected);
  port.once('close', () => disconnected(aborted()));
  update();
  return {
    active: state.active,
    on(read, handler) { handlers[read] = handler; },
    waiting(read, waiting) { state.waiting(read, waiting); update(); },
    send(read, operation, value) {
      if (state.active(read)) port.postMessage([read, operation, value]);
    },
    finish(read, operation, value) {
      if (!state.active(read)) return;
      try {
        if (operation) port.postMessage([read, operation, value]);
      } catch (err) {
        // Even an uncloneable cancellation reason must wake the peer.
        port.postMessage([read, 'error', new DOMException(err.message, 'DataCloneError')]);
      } finally {
        state.finish(read);
        delete handlers[read];
        update();
      }
    },
  };
}

async function transferReadable(link, reader) {
  let demand = deferred(true);
  function cancel(reason, notify) {
    if (!link.active(true)) return;
    link.finish(true, notify ? 'error' : undefined, reason);
    demand.reject(reason);
    reader.cancel(reason).catch(noop);
    reader.releaseLock();
  }
  link.on(true, (event, reason) => {
    if (event === 'pull') demand.resolve();
    else cancel(reason, false);
  });
  reader.closed.catch(reason => cancel(reason, true));
  try {
    while (link.active(true)) {
      const item = await reader.read();
      if (!link.active(true)) return;
      if (item.done) {
        link.finish(true, 'close');
        reader.releaseLock();
        return;
      }
      await demand.promise;
      demand = deferred(true);
      link.send(true, 'chunk', item.value);
    }
  } catch (err) { cancel(err, true); }
}

function transferWritable(link, writer) {
  const fail = reason => {
    if (!link.active(false)) return;
    link.finish(false, 'error', reason);
    writer.releaseLock();
  };
  // The bridge can buffer one chunk in addition to the destination's
  // high-water mark. Issue only one outstanding request per slot.
  let requested = false;
  const request = () => {
    if (!requested && link.active(false) && writer.desiredSize >= 0) {
      requested = true;
      link.send(false, 'pull');
    }
  };
  writer.closed.catch(fail);
  link.on(false, (event, value) => {
    if (event === 'chunk') {
      requested = false;
      writer.write(value).then(request, fail);
      request();
    }
    else {
      link.finish(false);
      const result = event === 'close' ? writer.close() : writer.abort(value);
      result.catch(noop).then(() => writer.releaseLock());
    }
  });
  request();
}

function receiveReadable(link) {
  let pending;
  return new ReadableStream({
    start(controller) {
      link.on(true, (event, value) => {
        if (event === 'chunk') {
          link.waiting(true, false);
          controller.enqueue(value);
        } else {
          link.finish(true);
          if (event === 'close') controller.close();
          else controller.error(value);
        }
        pending?.resolve();
      });
    },
    pull() {
      pending = deferred();
      link.waiting(true, true);
      link.send(true, 'pull');
      return pending.promise;
    },
    cancel(reason) {
      link.finish(true, 'error', reason);
      pending?.resolve();
    },
  }, { highWaterMark:0 });
}

function receiveWritable(link) {
  let demand = deferred(true);
  return new WritableStream({
    start(controller) {
      link.on(false, (event, reason) => {
        if (event === 'pull') demand.resolve();
        else {
          link.finish(false);
          demand.reject(reason);
          controller.error(reason);
        }
      });
    },
    async write(chunk) {
      link.waiting(false, true);
      await demand.promise;
      demand = deferred(true);
      try { link.send(false, 'chunk', chunk); }
      catch (err) { link.finish(false, 'error', err); throw err; }
      link.waiting(false, false);
    },
    close() { link.finish(false, 'close'); },
    abort(reason) { link.finish(false, 'error', reason); },
  });
}

R.isTransferableStream = value => webReads.has(value) || webWrites.has(value) ||
  (transformPairs.has(value) && value instanceof TransformStream);
R.prepareStream = stream => {
  const pair = transformPairs.get(stream);
  // The two endpoints are nested transferables. Each has its own port and
  // can occur separately elsewhere in the same object graph.
  if (pair) return { kind: 'transform', readable: pair.readable, writable: pair.writable };
  const kind = webReads.has(stream) ? 'readable' : 'writable';
  const { port1, port2 } = new R.builtins.worker_threads.MessageChannel();
  port1.unref();
  port2.unref();
  let reader, writer;
  return {
    kind, port:port2,
    // A getter visited by the serializer can acquire or release the lock.
    reserve() {
      if (kind === 'readable') {
        if (webReads.get(stream).reader)
          throw new DOMException('Cannot transfer a locked ReadableStream', 'DataCloneError');
        reader = new ReadableStreamDefaultReader(stream);
      } else {
        if (webWrites.get(stream).writer)
          throw new DOMException('Cannot transfer a locked WritableStream', 'DataCloneError');
        writer = new WritableStreamDefaultWriter(stream);
      }
    },
    commit() {
      const link = transferChannel(port1, kind);
      if (reader) transferReadable(link, reader);
      if (writer) transferWritable(link, writer);
    },
    rollback() {
      reader?.releaseLock();
      writer?.releaseLock();
      port1.close();
      port2.close();
    },
  };
};
R.receiveStream = ({ port, kind, readable, writable }) => {
  if (kind === 'readable') return receiveReadable(transferChannel(port, kind));
  if (kind === 'writable') return receiveWritable(transferChannel(port, kind));
  const transform = Object.create(TransformStream.prototype);
  transformPairs.set(transform, { readable, writable });
  return transform;
};


Readable.toWeb = function toWeb(stream, options = {}) {
  return toWebReadable(stream, options);
};
function toWebReadable(stream, options, convert = error => error) {
  if (typeof stream?.on !== 'function') throw invalid('streamReadable', 'a Readable');
  const objectMode = stream.readableObjectMode;
  if (options.type !== undefined && options.type !== 'bytes') {
    throw coded('ERR_INVALID_ARG_VALUE', 'Invalid options.type', TypeError);
  }
  const bytes = options.type === 'bytes';
  const strategy = bytes ? { highWaterMark:options.strategy?.highWaterMark } : options.strategy ?? {
    highWaterMark:stream.readableHighWaterMark ?? getDefaultHighWaterMark(objectMode),
    size:objectMode ? () => 1 : value => value.byteLength ?? value.length ?? 1,
  };
  let controller, ended = false;
  function cleanup() {
    ended = true;
    stream.removeListener('error', fail);
    stream.removeListener('end', finish);
    stream.removeListener('data', send);
    stream.removeListener('close', close);
  }
  function finish() {
    if (!ended) {
      cleanup();
      controller.close();
      controller.byobRequest?.respond(0);
    }
  }
  function fail(err) { if (!ended) { cleanup(); controller.error(convert(err)); } }
  function close() {
    if (stream.readableEnded) finish();
    else fail(stream.errored || prematureClose());
  }
  function send(chunk) {
    if (ended) return;
    controller.enqueue(!objectMode && Buffer.isBuffer(chunk) ? new Uint8Array(chunk) : chunk);
    if (controller.desiredSize <= 0) stream.pause();
  }
  return new webAPI.ReadableStream({
    type:options.type,
    start(c) {
      controller = c;
      if (stream.errored) return fail(stream.errored);
      if (stream.readableEnded || stream.destroyed) return finish();
      stream.pause();
      stream.on('data', send);
      stream.on('error', fail);
      stream.on('end', finish);
      stream.on('close', close);
    },
    pull() { if (!ended) stream.resume(); },
    cancel() {
      if (!ended) {
        cleanup();
        stream.destroy();
      }
    },
  }, strategy);
}
Readable.fromWeb = function fromWeb(stream, options) {
  if (typeof stream?.getReader !== 'function') throw invalid('readableStream', 'a ReadableStream');
  const reader = stream.getReader();
  let ended = false;
  const readable = new Readable({
    ...options,
    read() {
      reader.read().then(({value, done}) => {
        if (this.destroyed) return;
        if (done) {
          ended = true;
          this.push(null);
        } else this.push(value);
      }).catch(err => this.destroy(err));
    },
    destroy(err, done) {
      if (ended) return done(err);
      reader.cancel(err).then(() => done(err), reason => done(reason || err));
    },
  });
  reader.closed.catch(err => readable.destroy(err));
  return readable;
};
Writable.toWeb = function toWeb(stream) {
  return toWebWritable(stream);
};
function toWebWritable(stream, convert = error => error, codec = false) {
  if (typeof stream?.write !== 'function') throw invalid('streamWritable', 'a Writable');
  let controller, pending, closing;
  function drain() {
    pending?.resolve();
    pending = null;
  }
  function fail(reason) {
    const err = convert(reason);
    pending?.reject(err);
    closing?.reject(err);
    pending = null;
    controller.error(err);
  }
  function closed() {
    if (!stream.writableFinished) fail(stream.errored || aborted());
    else drain();
    stream.removeListener('drain', drain);
    stream.removeListener('error', fail);
    stream.removeListener('close', closed);
  }
  return new webAPI.WritableStream({
    start(c) {
      controller = c;
      if (stream.errored) return fail(stream.errored);
      if (stream.destroyed) return closed();
      stream.on('drain', drain);
      stream.on('error', fail);
      stream.on('close', closed);
    },
    write(chunk) {
      try {
        if (!stream.writableObjectMode) {
          const view = ArrayBuffer.isView(chunk);
          const kind = H.objectKind(view ? chunk.buffer : chunk);
          if (codec && kind === 'SharedArrayBuffer') {
            throw invalid('chunk', 'an instance of ArrayBuffer, Buffer, TypedArray, or DataView. Received ' +
              R.received(chunk));
          }
          if (!view && (kind === 'ArrayBuffer' || kind === 'SharedArrayBuffer')) chunk = Buffer.from(chunk);
        }
        // Accept immediately while the native writable is below its high
        // water mark. A false return suspends the next write until drain.
        if (!stream.write(chunk)) {
          if (stream.errored) throw stream.errored;
          pending = deferred();
          return pending.promise;
        }
      } catch (err) {
        if (codec) stream.destroy(err);
        throw convert(err);
      }
    },
    close() {
      // A Transform can fail during a pending flush after its writable
      // finish event. Observe the entire underlying stream, including an
      // asynchronous close where end's callback is never invoked.
      closing = deferred();
      const cleanup = finished(stream, { cleanup:true }, err => {
        if (err) closing.reject(convert(err.code === 'ERR_STREAM_PREMATURE_CLOSE' ? aborted() : err));
        else closing.resolve();
      });
      try { stream.end(); }
      catch (err) { cleanup(); throw convert(err); }
      return closing.promise;
    },
    abort(reason) { stream.destroy(reason); },
  });
}
Writable.fromWeb = function fromWeb(stream, options) {
  if (typeof stream?.getWriter !== 'function') throw invalid('writableStream', 'a WritableStream');
  const writer = stream.getWriter();
  let finished = false;
  const writable = new Writable({
    ...options,
    write(chunk, encoding, done) { writer.write(chunk).then(() => done(), done); },
    final(done) { writer.close().then(() => { finished = true; done(); }, done); },
    destroy(err, done) {
      if (finished) return done(err);
      writer.abort(err).then(() => done(err), reason => done(reason || err));
    },
  });
  writer.closed.catch(err => writable.destroy(err));
  return writable;
};

// Binary consumers use the Blob part conversion rules. Text consumers
// decode incrementally so incomplete UTF-8 spans survive chunk boundaries.
async function consumeBlob(source) {
  const parts = [];
  for await (const part of source) parts.push(part);
  return new Blob(parts);
}
async function consumeArrayBuffer(source) {
  return (await consumeBlob(source)).arrayBuffer();
}
async function consumeText(source) {
  const decoder = new TextDecoder();
  let text = '';
  for await (const part of source) {
    text += typeof part === 'string' ? part : decoder.decode(part, { stream: true });
  }
  return text + decoder.decode();
}
const consumers = {
  blob: consumeBlob,
  arrayBuffer: consumeArrayBuffer,
  async buffer(source) { return Buffer.from(await consumeArrayBuffer(source)); },
  async bytes(source) { return new Uint8Array(await consumeArrayBuffer(source)); },
  text: consumeText,
  async json(source) { return JSON.parse(await consumeText(source)); },
};
R.builtins['stream/consumers'] = consumers;

// Duplex adapters preserve the two directions separately. Only a read request
// may release a write callback blocked on its peer's high water mark.
function duplexPair(options) {
  const halves = [], blocked = [null, null];
  for (let i = 0; i < 2; i++) {
    const peer = i ^ 1;
    halves.push(new Duplex({
      ...options,
      read() {
        const done = blocked[i];
        if (done) { blocked[i] = null; done(); }
      },
      write(chunk, encoding, done) {
        if (halves[peer].destroyed) return done(prematureClose());
        if (halves[peer].push(chunk)) done();
        else blocked[peer] = done;
      },
      final(done) { halves[peer].push(null); done(); },
      destroy(err, done) {
        if (blocked[i]) {
          const finish = blocked[i];
          blocked[i] = null;
          finish(err || prematureClose());
        }
        if (halves[peer] && !halves[peer].destroyed && !this.writableFinished) halves[peer].push(null);
        done(err);
      },
    }));
  }
  return halves;
}
function combineSides(readable, writable, options = {}, coordinated = false, prefetch = false) {
  const output = new Duplex({
    readable: !!readable, writable: !!writable,
    readableObjectMode: !!readable?.readableObjectMode,
    writableObjectMode: !!writable?.writableObjectMode,
    ...options,
    read() { readable?.resume(); },
    write(chunk, encoding, done) { writable.write(chunk, encoding, done); },
    final(done) { writable.end(done); },
    destroy(err, done) {
      if (readable && !readable.destroyed) readable.destroy(err);
      if (writable && !writable.destroyed && writable !== readable) writable.destroy(err);
      done(err);
    },
  });
  function fail(err) { output.destroy(err); }
  if (readable) {
    readable.pause();
    readable.on('data', chunk => { if (!output.push(chunk)) readable.pause(); });
    readable.once('end', () => output.push(null));
    if (!coordinated) readable.on('error', fail);
    if (readable.readableEnded) output.push(null);
    else if (prefetch) readable.resume();
  }
  if (!coordinated && writable && writable !== readable) writable.on('error', fail);
  return output;
}
Duplex.fromWeb = function fromWeb(pair, options) {
  return combineSides(Readable.fromWeb(pair.readable, options), Writable.fromWeb(pair.writable, options), options);
};
let warnedDuplexType = false;
Duplex.toWeb = function toWeb(stream, options = {}) {
  if (options.type !== undefined && !warnedDuplexType) {
    warnedDuplexType = true;
    process.emitWarning("Passing 'options.type' to Duplex.toWeb() is deprecated. " +
      "To specify the ReadableStream type, use 'options.readableType'.",
      'DeprecationWarning', 'DEP0201');
  }
  const type = options.readableType === undefined ? options.type : options.readableType;
  return {
    readable:Readable.toWeb(stream, { type, strategy:options.strategy }),
    writable:Writable.toWeb(stream),
  };
};
R.exposeWebStreams = () => {
  R.builtins['internal/streams/add-abort-signal'] ??= { addAbortSignal, addAbortSignalNoValidate };
  R.builtins['internal/webstreams/adapters'] ??= {
    newReadableStreamFromStreamReadable:Readable.toWeb,
    newWritableStreamFromStreamWritable:Writable.toWeb,
    newReadableWritablePairFromDuplex:Duplex.toWeb,
    newStreamReadableFromReadableStream:Readable.fromWeb,
    newStreamWritableFromWritableStream:Writable.fromWeb,
    newStreamDuplexFromReadableWritablePair:Duplex.fromWeb,
  };
  R.builtins['internal/webstreams/writablestream'] ??= {
    WritableStream, WritableStreamDefaultController, WritableStreamDefaultWriter,
    writableStreamDefaultWriterWriteWithRequest:webWriteChunk,
  };
};
// A callback supplied to Duplex.from receives an async generator. Keep one
// write pending until that generator pulls it, including the EOF notification.
// A buffering PassThrough here would acknowledge untouched data and let the
// pipeline finish before an async reporter can return or throw.
function functionDuplex(body) {
  const controller = new AbortController();
  let slot = deferred(), consumed = false;
  function cancel(error) {
    controller.abort(error);
    slot.resolve({ done:true });
  }
  async function* source() {
    while (true) {
      const item = await slot.promise;
      if (controller.signal.aborted) throw aborted(controller.signal);
      slot = deferred();
      next(item.callback);
      if (item.done) {
        consumed = true;
        return;
      }
      yield item.chunk;
    }
  }
  const result = body(source(), { signal:controller.signal });
  // A factory may provide both sides itself. Wiring only its iterator here
  // would leave the actual writable side detached from the upstream source.
  if (result instanceof Duplex) return result;
  const options = {
    objectMode:true,
    write(chunk, encoding, callback) { slot.resolve({ chunk, callback }); },
    final(callback) { slot.resolve({ done:true, callback }); },
  };
  if (typeof result?.then !== 'function') {
    if (!result?.[Symbol.asyncIterator] && !result?.[Symbol.iterator]) {
      throw coded('ERR_INVALID_RETURN_VALUE', 'Expected Iterable, AsyncIterable or AsyncFunction ' +
        'to be returned from the "body" function but got ' + R.received(result) + '.', TypeError);
    }
    return fromIterable(Duplex, result, options, cancel);
  }
  const finished = Promise.resolve(result).then(value => {
    if (value != null) {
      throw coded('ERR_INVALID_RETURN_VALUE', 'Expected an async sink to return undefined', TypeError);
    }
  });
  const output = new Duplex({
    ...options,
    readable:false,
    final(done) {
      slot.resolve({ done:true, callback:() => finished.then(() => done(), done) });
    },
    destroy(error, done) {
      cancel(error);
      done(error);
    },
  });
  finished.then(() => { if (!consumed) output.destroy(aborted()); }, error => output.destroy(error));
  return output;
}
Duplex.from = function from(body) {
  if (body instanceof Duplex) return body;
  if (typeof body === 'function') return functionDuplex(body);
  if (body instanceof Readable) {
    const duplex = combineSides(body, null);
    // Classic Duplex.from starts monitoring its source immediately. A
    // read(0) requests data without forwarding a chunk before user demand.
    next(() => { if (!body.destroyed) body.read(0); });
    return duplex;
  }
  if (body instanceof Writable) return combineSides(null, body);
  if (typeof body?.getReader === 'function') return combineSides(Readable.fromWeb(body), null);
  if (typeof body?.getWriter === 'function') return combineSides(null, Writable.fromWeb(body));
  if (body?.readable || body?.writable) {
    const input = body.readable ? asReadable(body.readable) : null;
    const output = body.writable?.getWriter ? Writable.fromWeb(body.writable) : body.writable;
    return combineSides(input, output);
  }
  if (typeof body?.arrayBuffer === 'function') return Duplex.from(body.arrayBuffer());
  if (typeof body?.then === 'function') {
    const result = new Duplex({ writable:false, objectMode:true, read:noop });
    Promise.resolve(body).then(value => {
      if (value != null) result.push(value);
      result.push(null);
    }, err => result.destroy(err));
    return result;
  }
  return combineSides(Readable.from(body), null, {objectMode:true});
};
function compose(...streams) {
  if (!streams.length) throw coded('ERR_MISSING_ARGS', 'A stream is required', TypeError);
  if (streams.length === 1) return Duplex.from(streams[0]);
  for (let i = 0; i < streams.length; i++) {
    const stream = streams[i];
    const classic = stream?._readableState || stream?._writableState;
    const web = stream?.getReader || stream?.getWriter || stream?.readable?.getReader;
    if (!classic && !web) continue;
    const read = classic ? stream.readable : stream.getReader || stream.readable?.getReader;
    const write = classic ? stream.writable : stream.getWriter || stream.writable?.getWriter;
    if ((i && !write) || (i + 1 < streams.length && !read)) {
      throw coded('ERR_INVALID_ARG_VALUE', 'The argument \'streams[' + i + ']\' must be ' +
        (i && !write ? 'writable' : 'readable'), TypeError);
    }
  }
  const head = streams[0];
  const first = typeof head === 'function' ? Duplex.from(head) : asReadable(head, true);
  const last = streams[streams.length - 1];
  if (typeof last === 'function') streams[streams.length - 1] = Duplex.from(last);
  streams[0] = first;
  const webHead = !!(head?.getReader || head?.readable?.getReader);
  const webTail = !!(last?.getWriter || last?.writable?.getWriter);
  let output, onFinal, onDestroy, complete = false;
  const tail = pipeline(...streams, err => {
    complete = true;
    if (onDestroy) onDestroy(err);
    else if (err) output.destroy(err);
    // A source composed directly into a sink exposes neither stream side.
    // The pipeline callback is its only successful completion notification.
    else if (!readable && !writable) output.destroy();
    else onFinal?.();
  });
  const readable = tail.readable ? tail : null, writable = first.writable ? first : null;
  output = combineSides(readable, writable, {
    readableObjectMode:!webTail && !!readable?.readableObjectMode,
    writableObjectMode:!webHead && !!writable?.writableObjectMode,
  }, true, !webTail);
  if (readable) {
    // Once the writable side has settled, late errors on the readable side
    // still belong to this composite until all output has been consumed.
    function fail(error) { if (complete) output.destroy(error); }
    readable.on('error', fail);
    readable.once('close', () => readable.removeListener('error', fail));
  }
  // A composed writable completes only when the entire chain has flushed.
  // A Web reader/writer belongs to the pipeline until its operation settles.
  const destroy = output._destroy;
  output._destroy = function (err, done) {
    if (!complete) {
      const reason = err || (!tail.writableEnded && !tail.writableFinished ? aborted() : null);
      onDestroy = failure => destroy.call(this, failure || reason, done);
      // A Web tail holds an exclusive reader and writer until the pipeline
      // completes. Stop requesting output without aborting its locks through
      // the intermediate classic adapter.
      if (webTail) readable?.pause();
      else if (reason && !tail.destroyed) tail.destroy(reason);
    } else destroy.call(this, err, done);
  };
  if (writable) output._final = done => {
    if (complete) return done();
    onFinal = done;
    writable.end();
  };
  return output;
}
Object.assign(Stream, {duplexPair, compose});
Readable.prototype.compose = function composeWith(stream, options = {}) {
  const result = compose(this, stream);
  if (options.signal) addAbortSignal(options.signal, result);
  return result;
};

function checkOptions(options) {
  if (options == null || typeof options !== 'object') throw invalid('options', 'an object');
  if (options.signal !== undefined && typeof options.signal?.addEventListener !== 'function') {
    throw invalid('options.signal', 'an AbortSignal');
  }
}
function validateMapper(fn, options) {
  if (typeof fn !== 'function') throw R.invalidArgType('fn', 'function', fn);
  checkOptions(options);
  const concurrency = integerInRange(Math.floor(options.concurrency ?? 1), 'options.concurrency', 1);
  const high = integerInRange(Math.floor(options.highWaterMark ?? concurrency - 1), 'options.highWaterMark', 0);
  return { concurrency, high, signal:options.signal };
}
const omitItem = Symbol('stream.omit');

function destroyAborted(source, error) {
  if (!source.destroyed) {
    source.once('error', noop);
    source.destroy(error);
  }
  return error;
}

// Settled work may be blocked behind an earlier, slower item. Keep that
// result ordered while returning its concurrency slot to the producer.
async function* mapped(source, fn, config) {
  const stop = new AbortController();
  const signal = stop.signal;
  const queue = core.mapQueue(config.concurrency, config.high);
  let available, capacity, consuming, done = false, failed = false, failure, stopped = false;
  function wake() { available?.resolve(); available = undefined; }
  function resume() { capacity?.resolve(); capacity = undefined; }
  function fail(err) {
    if (failed) return;
    failed = true;
    failure = err;
    stopped = true;
    consuming?.reject(err);
    wake();
    resume();
  }
  const cancel = config.signal && !config.signal.aborted && EventEmitter.addAbortListener(config.signal, () => {
    stop.abort(config.signal.reason);
    const reason = aborted();
    fail(reason);
    destroyAborted(source, reason);
  });
  function settled() { if (queue.settle()) resume(); }
  async function pump() {
    try {
      for await (const item of source) {
        if (stopped) break;
        if (config.signal?.aborted) throw aborted();
        const task = Promise.resolve(fn(item, { signal }));
        queue.start(task);
        task.then(settled, () => {
          // Leave the rejected result in order behind preceding work.
          stopped = true;
          settled();
          resume();
        });
        wake();
        if (!stopped && !queue.ready()) {
          capacity = deferred();
          await capacity.promise;
        }
        if (stopped) break;
      }
    } catch (err) { fail(err); }
    finally { done = true; wake(); }
  }
  pump();
  try {
    while (!done || queue.count()) {
      if (failed) throw failure;
      if (!queue.count()) {
        available = deferred();
        await available.promise;
        continue;
      }
      consuming = deferred();
      queue.front().then(consuming.resolve, consuming.reject);
      const value = await consuming.promise;
      consuming = undefined;
      if (failed) throw failure;
      if (value !== omitItem) yield value;
      if (queue.consume()) resume();
    }
    if (failed) throw failure;
  } finally {
    if (cancel) cancel[disposal]();
    stopped = true;
    queue.stop();
    resume();
    if (!done && !source.destroyed) destroyAborted(source, aborted());
  }
}
function mappedStream(source, fn, options) {
  return Readable.from(mapped(source, fn, validateMapper(fn, options)));
}
function takeDrop(source, number, options, take) {
  checkOptions(options);
  let count = Math.trunc(+number) || 0;
  if (count < 0) throw coded('ERR_OUT_OF_RANGE', 'number must be >= 0', RangeError);
  return Readable.from((async function* () {
    if (options.signal?.aborted) throw aborted();
    if (take && count === 0) return;
    for await (const value of source) {
      if (options.signal?.aborted) throw aborted();
      if (!take && count > 0) { count--; continue; }
      yield value;
      if (take && --count === 0) break;
    }
  })());
}
Object.assign(Readable.prototype, {
  map(fn, options = {}) { return mappedStream(this, fn, options); },
  filter(fn, options = {}) {
    const config = validateMapper(fn, options);
    const filter = async (value, context) => await fn(value, context) ? value : omitItem;
    return Readable.from(mapped(this, filter, config));
  },
  flatMap(fn, options = {}) {
    const output = mappedStream(this, fn, options);
    return Readable.from((async function* () {
      for await (const values of output) yield* values;
    })());
  },
  drop(n, options = {}) { return takeDrop(this, n, options, false); },
  take(n, options = {}) { return takeDrop(this, n, options, true); },
  async some(fn, options = {}) {
    for await (const value of mapped(this, fn, validateMapper(fn, options))) if (value) return true;
    return false;
  },
  async every(fn, options = {}) {
    for await (const value of mapped(this, fn, validateMapper(fn, options))) if (!value) return false;
    return true;
  },
  async find(fn, options = {}) {
    const filter = async (value, context) => await fn(value, context) ? value : omitItem;
    for await (const value of mapped(this, filter, validateMapper(fn, options))) return value;
  },
  async forEach(fn, options = {}) {
    const config = validateMapper(fn, options);
    const apply = async (value, context) => { await fn(value, context); return omitItem; };
    for await (const _ of mapped(this, apply, config)) {}
  },
  async reduce(fn, initial, options = {}) {
    if (typeof fn !== 'function') throw R.invalidArgType('fn', 'function', fn);
    checkOptions(options);
    let set = arguments.length > 1;
    let state = initial;
    if (options.signal?.aborted) {
      const error = aborted(options.signal);
      await new Promise(resolve => {
        finished(this, { cleanup:true }, resolve);
        this.destroy(error);
      });
      throw error;
    }
    const stop = new AbortController();
    const signal = stop.signal;
    const cancel = options.signal && EventEmitter.addAbortListener(options.signal, () => stop.abort());
    try {
      for await (const value of this) {
        if (signal.aborted) throw aborted();
        state = set ? await fn(state, value, { signal }) : value;
        set = true;
      }
    } finally {
      cancel?.[disposal]();
      stop.abort();
    }
    if (!set) throw coded('ERR_MISSING_ARGS', 'Reduce of an empty stream requires an initial value', TypeError);
    return state;
  },
  async toArray(options = {}) {
    checkOptions(options);
    const items = [];
    for await (const value of this) {
      if (options.signal?.aborted) throw aborted(options.signal);
      items.push(value);
    }
    return items;
  },
});
