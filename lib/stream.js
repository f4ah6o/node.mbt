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
      const cleanup = finishedOnce(this, error => {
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
Readable.prototype.pause = function () {
  const rs = this._readableState;
  if (rs.destroyed) return this;
  if (rs.flowing !== false) {
    rs.flowing = false;
    this.emit('pause');
  }
  rs.paused = true;
  return this;
};
Readable.prototype.resume = function () {
  const rs = this._readableState;
  if (rs.destroyed) return this;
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
    objectMode: source.readableObjectMode ?? source.objectMode ?? true,
    ...options,
    destroy(error, done) {
      destroyStream(source, error);
      done(error);
    },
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

// Legacy streams may implement close() without a destroyed property.
const legacyDestroyed = new WeakSet();
function isDestroyed(stream) {
  const state = stream?._writableState || stream?._readableState;
  if (!state && !(typeof stream?.on === 'function' &&
      (typeof stream.pipe === 'function' || typeof stream.write === 'function'))) return null;
  return !!(stream.destroyed || state?.destroyed || legacyDestroyed.has(stream));
}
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
  if (!stream) return;
  const destroyed = isDestroyed(stream);
  if (destroyed) return;
  if (!err && (destroyed === null || isReadable(stream) || isWritable(stream))) err = aborted();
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
  if (destroyed === false && !stream.destroyed) legacyDestroyed.add(stream);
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
Readable.prototype.iterator = function (options) {
  if (options !== undefined) checkStreamObject(options, 'options');
  return readableIterator(this, options);
};
Readable.prototype[Symbol.asyncIterator] = function () { return readableIterator(this); };
function readableIterator(source, options) {
  const stream = typeof source.read === 'function' ? source : Readable.wrap(source, { objectMode:true });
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
    // On destruction the iterator still owns the termination listeners.
    // A reusable source, on the other hand, needs all of them detached.
    if ((error || options?.destroyOnReturn !== false) &&
        ((!failure && !ended && !error) || stream._readableState.autoDestroy)) {
      destroyStream(stream);
    } else {
      stream.removeListener('readable',wake);
      stream.removeListener('end',onend);
      stream.removeListener('error',onerror);
      stream.removeListener('close',onclose);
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
    __proto__:asyncIteratorProto,
    next() { return enqueue('next'); },
    return(value) { return enqueue('return',value); },
    throw(error) { return enqueue('throw',error); },
    stream,
  };
}

const kEosNodeSynchronousCallback = Symbol('kEosNodeSynchronousCallback');
function finished(stream, options, callback) {
  if (arguments.length === 2) { callback = options; options = undefined; }
  if (options == null) options = noWebOptions;
  else checkStreamObject(options, 'options');
  if (typeof callback !== 'function') throw R.invalidArgType('callback', 'function', callback);
  const signal = options.signal;
  validateStreamSignal(signal);
  const state = webReads.get(stream) || webWrites.get(stream);
  if (state) return webFinished(stream, state, signal, R.bindStreamEnd(callback));
  const rs = stream?._readableState, ws = stream?._writableState;
  const events = typeof stream?.on === 'function';
  const canRead = events && typeof stream.pipe === 'function' && (!ws || !!rs && rs.readable !== false);
  const canWrite = events && typeof stream.write === 'function' && (!rs || ws?.writable !== false);
  if (!rs && !ws && !canRead && !canWrite) {
    throw coded('ERR_INVALID_ARG_TYPE',
      'The "stream" argument must be an instance of ReadableStream, WritableStream, or Stream. Received ' +
      R.received(stream), TypeError);
  }
  const read = options.readable ?? canRead;
  const write = options.writable ?? canWrite;
  const watchErrors = options.error !== false;
  const side = ws || rs;
  const request = !!stream.setHeader && typeof stream.abort === 'function';
  let waitClose = (side ? side.autoDestroy && side.emitClose && !side.closed :
    R.httpInternals?.isServerResponse(stream)) && read === canRead && write === canWrite;
  const readComplete = () => canRead && !rs?.errored &&
    (rs?.endEmitted || rs?.ended && rs.length === 0);
  const writeComplete = () => canWrite && (stream.writableFinished === true ||
    ws && !ws.errored && (ws.finished || ws.ended && ws.length === 0));
  let ended = readComplete(), flushed = writeComplete();
  function storedError() {
    const err = ws?.errored || rs?.errored;
    return typeof err === 'boolean' ? null : err;
  }
  function closeError() {
    const error = storedError();
    if (error) return error;
    // Legacy streams without pause/resume do not guarantee an end event.
    if (read && !ended && canRead && typeof stream.pause === 'function' &&
        typeof stream.resume === 'function' && !readComplete()) return prematureClose();
    if (write && !flushed && !writeComplete()) return prematureClose();
  }

  // A completed stream wins over an already aborted signal. Keep an error
  // listener until cleanup: destroy(err) can publish the error on a later tick.
  const closed = stream.closed ?? (ws?.closed || rs?.closed || stream._closed);
  const errorEmitted = ws?.errorEmitted || rs?.errorEmitted;
  const settled = closed || (errorEmitted ? !waitClose :
    (!read && (!waitClose || isReadable(stream)) && (flushed || isWritable(stream) === false) &&
      !ws?.pendingcb) ||
    (!write && (!waitClose || isWritable(stream)) && (ended || isReadable(stream) === false)) ||
    (rs && stream.req && stream.aborted));
  if (settled || signal?.aborted) {
    const error = !settled ? aborted(signal) : closed ? closeError() : storedError();
    if (settled && watchErrors) stream.on('error', noop);
    function invoke() {
      if (error) callback.call(stream, error);
      else callback.call(stream);
    }
    if (options[kEosNodeSynchronousCallback]) invoke();
    else {
      callback = R.bindStreamEnd(callback);
      next(invoke);
    }
    return () => {
      callback = noop;
      if (settled && watchErrors) stream.removeListener('error', noop);
    };
  }

  callback = R.bindStreamEnd(callback);
  let abortListener, attachedRequest;
  const legacyWrite = !request && write && !ws;
  const watchAborted = !waitClose && typeof stream.aborted === 'boolean';
  function done(...args) {
    const fn = callback;
    callback = noop;
    abortListener?.[disposal]();
    Reflect.apply(fn, stream, args);
  }
  function onend() {
    ended = true;
    if (stream.destroyed) waitClose = false;
    if ((!waitClose || (stream.writable && !write)) && (!write || flushed)) done();
  }
  function onfinish() {
    flushed = true;
    if (stream.destroyed) waitClose = false;
    if ((!waitClose || (stream.readable && !read)) && (!read || ended)) done();
  }
  function onlegacy() { if (!stream.writable) onfinish(); }
  function onclose() {
    const error = closeError();
    if (error) done(error);
    else done();
  }
  function onerror(error) { done(error); }
  function onrequest() {
    attachedRequest = stream.req;
    attachedRequest?.on('finish', onfinish);
  }
  function detach() {
    abortListener?.[disposal]();
    if (request) {
      stream.removeListener('complete', onfinish);
      stream.removeListener('abort', onclose);
      stream.removeListener('request', onrequest);
      attachedRequest?.removeListener('finish', onfinish);
    }
    if (legacyWrite) {
      stream.removeListener('end', onlegacy);
      stream.removeListener('close', onlegacy);
    }
    if (watchAborted) stream.removeListener('aborted', onclose);
    stream.removeListener('end', onend);
    stream.removeListener('finish', onfinish);
    if (watchErrors) stream.removeListener('error', onerror);
    stream.removeListener('close', onclose);
  }
  if (request) {
    stream.on('complete', onfinish);
    if (!waitClose) stream.on('abort', onclose);
    if (stream.req) onrequest();
    else stream.on('request', onrequest);
  } else if (legacyWrite) {
    stream.on('end', onlegacy);
    stream.on('close', onlegacy);
  }
  if (watchAborted) stream.on('aborted', onclose);
  stream.on('end', onend);
  stream.on('finish', onfinish);
  if (watchErrors) stream.on('error', onerror);
  stream.on('close', onclose);
  if (signal) {
    abortListener = EventEmitter.addAbortListener(signal, () => {
      detach();
      done(aborted(signal));
    });
  }
  return () => { callback = noop; detach(); };
}

function finishedOnce(stream, callback) {
  const cleanup = finished(stream, error => { cleanup(); callback(error); });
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
    const clean = options?.cleanup;
    if (clean && typeof clean !== 'boolean') throw R.invalidArgType('cleanup', 'boolean', clean);
    return new Promise((resolve, reject) => {
      const cleanup = finished(stream, options, error => {
        if (clean) cleanup();
        if (error) reject(error);
        else resolve();
      });
    });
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
const noWebOptions = Object.freeze(Object.create(null));
const webToken = Symbol('stream.web');
const webState = Symbol('kState');
function streamPhase(s, active) {
  return s.phase === 'open' || s.phase === 'closing' ? active : s.phase;
}
function publishWebState(stream, data, active) {
  if (!R.exposeInternals) return;
  // Keep the counters and promises in the private queue. Expose live
  // observations through the same state symbol used by internal consumers.
  stream[webState] = {
    get state() { return streamPhase(data, active); },
    get disturbed() { return data.disturbed; },
    get reader() { return data.reader?.reader; },
    get controller() { return data.controller; },
    get storedError() { return data.error; },
  };
}
const invalidState = text => coded('ERR_INVALID_STATE', 'Invalid state: ' + text, TypeError);

const webInspect = Symbol.for('nodejs.util.inspect.custom');
function inspectWeb(depth, options, name, data) {
  if (depth < 0) return undefined;
  const remaining = options.depth == null ? null : options.depth - 1;
  return name + ' ' + R.builtins.util.inspect(data, { ...options, depth: remaining });
}
function webReceiverError(name) {
  return coded('ERR_INVALID_THIS', 'Value of "this" must be of type ' + name, TypeError);
}
function wrongWebReceiver(name) { throw webReceiverError(name); }
function inspectState(receiver, map, field) {
  const state = map.get(receiver);
  if (!state) {
    const object = receiver == null ? receiver : undefined;
    const key = receiver == null ? 'Symbol(kType)' : field;
    throw new TypeError("Cannot read properties of " + object + " (reading '" + key + "')");
  }
  return state;
}

// Observing completion does not acquire the lock. A reader/writer may be
// released and replaced while the same stream still has work in flight.
function webFinished(stream, state, signal, callback) {
  // The close promise settles in a microtask and its observer posts a tick.
  // An abort can still win in between, even after a successful close.
  let listener, complete = false;
  function done(error) {
    if (complete) return;
    complete = true;
    state.watchers?.delete(notify);
    listener?.[disposal]();
    callback.call(stream, error);
  }
  function notify(error) { next(done, error); }
  if (signal?.aborted) {
    next(done, aborted(signal));
    return noop;
  }
  if (signal) listener = EventEmitter.addAbortListener(signal, () => done(aborted(signal)));
  if (state.phase === 'closed' || state.phase === 'errored' && !state.aborting) {
    queueMicrotask(() => notify(state.error));
  } else {
    (state.watchers ??= new Set()).add(notify);
  }
  // Web streams expose no removable event listeners to the caller.
  return noop;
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
function webObject(value, key, nullable = false) {
  if (value == null ? !nullable : typeof value !== 'object' && typeof value !== 'function')
    throw R.invalidArgType(key, 'object', value);
}
function webNumber(value) {
  if (typeof value === 'bigint') throw new TypeError('Cannot convert a BigInt value to a number');
  return +value;
}
function webStrategy(highWaterMark, size, fallback) {
  const high = highWaterMark === undefined ? fallback : webNumber(highWaterMark);
  if (!(high >= 0)) throw invalidWebValue('strategy.highWaterMark', highWaterMark, 'is invalid', RangeError);
  if (size !== undefined && typeof size !== 'function')
    throw R.invalidArgType('strategy.size', 'function', size);
  return { highWaterMark: high, size };
}
function costOf({ size }, chunk) {
  if (size === undefined) return 1;
  const value = size(chunk);
  const cost = webNumber(value);
  if (!(cost >= 0) || !Number.isFinite(cost)) throw invalidWebValue('size', value, 'is invalid', RangeError);
  return cost;
}
// Getters are evaluated by the constructors in the order defined by the
// corresponding source, sink or transformer. Do not look them up on use.
function webMethod(object, name, fn) {
  if (!fn) return undefined;
  if (typeof fn !== 'function') throw R.invalidArgType(name, 'function', fn);
  return (...args) => Reflect.apply(fn, object, args);
}
function webStart(object, start) {
  if (!start) return undefined;
  if (typeof start !== 'function') throw new TypeError('Bind must be called on a function');
  return Function.prototype.bind.call(start, object);
}
function illegalConstructor(token) {
  if (token !== webToken) throw coded('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor', TypeError);
}
function webOptions(options) {
  webObject(options, 'options', true);
}
function invalidWebValue(name, value, reason = 'is invalid', Type = TypeError) {
  const text = R.builtins.util.inspect(value);
  const subject = name.includes('.') ? 'property' : 'argument';
  return coded('ERR_INVALID_ARG_VALUE', "The " + subject + " '" + name + "' " + reason +
    '. Received ' + (text.length > 128 ? text.slice(0, 128) + '...' : text), Type);
}
function sharedByteView(name, value) {
  return invalidWebValue(name, value, 'must not be backed by a SharedArrayBuffer');
}
function validateByteView(value, name = 'view') {
  if (!ArrayBuffer.isView(value)) throw coded('ERR_INVALID_ARG_TYPE',
    'The "' + name + '" argument must be an instance of Buffer, TypedArray, or DataView. Received ' +
      R.received(value), TypeError);
}
function moveBytes(value) {
  const buffer = R.viewStore(value);
  const [byteOffset, byteLength] = R.viewRange(value);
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
// Read requests hold promises, distinct from the MoonBit queue of weighted
// chunks. A ring keeps both single and paired records in FIFO order.
class Queue {
  constructor(capacity = 8) {
    this.list = new Array(capacity);
    this.capacityMask = capacity - 1;
    this.dequeuedSize = 0;
    this.rewind();
  }
  rewind() { this.head = this.tail = this.length = 0; }
  grow() {
    const old = this.list;
    const expanded = new Array(Math.max(2, old.length * 2));
    for (let i = 0; i < old.length; i++) expanded[i] = old[(this.head + i) & this.capacityMask];
    this.list = expanded;
    this.head = 0;
    this.tail = old.length;
    this.capacityMask = expanded.length - 1;
  }
  push(value) {
    if (this.length === this.list.length) this.grow();
    this.list[this.tail] = value;
    this.tail = (this.tail + 1) & this.capacityMask;
    this.length++;
  }
  peek() { return this.list[this.head]; }
  shift() {
    if (!this.length) return;
    const first = this.peek();
    this.list[this.head] = undefined;
    this.head = (this.head + 1) & this.capacityMask;
    if (!--this.length) this.rewind();
    return first;
  }
  pushPair(value, cost) {
    if (2 * this.length === this.list.length) this.grow();
    this.list[this.tail] = value;
    this.list[this.tail + 1] = cost;
    this.tail = (this.tail + 2) & this.capacityMask;
    this.length++;
  }
  peekPairValue() { return this.peek(); }
  shiftPair() {
    if (!this.length) return;
    const first = this.peek();
    this.dequeuedSize = this.list[this.head + 1];
    this.list[this.head] = this.list[this.head + 1] = undefined;
    this.head = (this.head + 2) & this.capacityMask;
    if (!--this.length) this.rewind();
    return first;
  }
}
function takeReadRequests(rs) {
  const pending = [];
  while (rs.reads.length) pending.push(rs.reads.shift());
  return pending;
}
function clearReadAlgorithms(rs) {
  rs.source.pull = rs.source.cancel = rs.strategy.size = undefined;
}
function exposeReadController(rs) {
  if (!R.exposeInternals) return;
  const state = rs.controller[webState] = {
    get stream() { return rs.stream; },
    get closeRequested() { return !!rs.closing && !rs.canceling; },
    get started() { return !!rs.started; },
    get pulling() { return !!rs.pulling; },
    get pullAgain() { return !!rs.again; },
    get highWaterMark() { return rs.strategy.highWaterMark; },
    get pullAlgorithm() { return rs.phase === 'open' ? rs.source.pull ?? noop : undefined; },
    get cancelAlgorithm() { return rs.phase === 'open' ? rs.source.cancel ?? noop : undefined; },
    get sizeAlgorithm() { return !rs.bytes && rs.phase === 'open' ? rs.strategy.size ?? unitSize : undefined; },
  };
  if (!rs.bytes) return;
  Object.defineProperty(state, 'pendingPullIntos', {
    enumerable:true, configurable:true,
    get() {
      const queue = new Queue();
      function add(item) {
        if (!item?.view) return;
        const { view, ctor, filled, unit } = item;
        queue.push({ buffer:view.buffer, byteOffset:view.byteOffset, byteLength:view.byteLength,
          bytesFilled:filled, elementSize:unit, ctor });
      }
      add(rs.retained);
      for (let i = 0; i < rs.reads.length; i++) {
        const reads = rs.reads;
        add(reads.list[(reads.head + i) & reads.capacityMask]);
      }
      for (const item of rs.closedViews || []) add(item);
      return queue;
    },
  });
}
function unitSize() { return 1; }
function defaultController(value) {
  // The default controller methods look up the stream in the receiver's
  // state. Unlike the byte methods they can also operate on a byte source.
  const rs = webControllers.get(value);
  if (rs && typeof rs.bytes === 'boolean' && rs.controller === value) return rs;
  if (value == null || rs || webReads.has(value) || webWrites.has(value))
    throw new TypeError("Cannot read properties of " + (value == null ? value : undefined) +
      " (reading 'Symbol(kState)')");
  throw new TypeError("Cannot destructure property 'stream' of 'controller[kState]' as it is undefined.");
}
function enqueueDefault(rs, chunk) {
  if (!rs.bytes) return webEnqueue(rs, chunk);
  if (rs.phase !== 'open' || rs.closing) throw invalidState('Controller is already closed');
  // Borrowing enqueue() satisfies a pending default read directly. Without
  // one it needs a size algorithm, which a byte stream does not supply.
  if (rs.reader && !rs.reader.byob && rs.reads.length) {
    rs.reads.shift().resolve({ value:chunk, done:false });
    webPull(rs);
  } else {
    const err = nonCallableError(undefined);
    webReadError(rs, err);
    throw err;
  }
}
function canEnqueue(controller) {
  const rs = webControllers.get(controller);
  return rs?.phase === 'open' && !rs.closing;
}
function internalEnqueue(controller, chunk) {
  if (canEnqueue(controller)) webEnqueue(webControllers.get(controller), chunk);
}
function internalClose(controller) {
  if (canEnqueue(controller)) webReadClose(webControllers.get(controller));
}
function internalRespond(controller, count) {
  const rs = webControllers.get(controller);
  if (rs.phase === 'closed' ? count !== 0 : !count) throw invalidWebValue('bytesWritten', count);
  const request = controller.byobRequest;
  if (!request) throw invalidState('No pending BYOB request');
  request.respond(count);
}
function convertPullInto(desc) {
  const { buffer, byteOffset, byteLength, elementSize, bytesFilled, ctor } = desc;
  if (bytesFilled > byteLength)
    throw coded('ERR_INVALID_STATE', 'Invalid state: The buffer size is invalid', RangeError);
  const length = bytesFilled / elementSize;
  return ctor === Buffer ? Buffer.from(buffer, byteOffset, length) : new ctor(buffer, byteOffset, length);
}
function webReadError(rs, reason) {
  if (rs.phase !== 'open') return;
  rs.phase = 'errored';
  rs.error = reason;
  clearReadAlgorithms(rs);
  rs.queue.clear();
  rs.request = rs.retained = null;
  rs.reader?.closed.reject(reason);
  for (const item of takeReadRequests(rs)) item.reject(reason);
  webFinishedNotify(rs);
}
function byteResult(item) {
  if (item.ctor === Buffer) return Buffer.from(item.view.buffer, item.view.byteOffset, item.filled);
  if (item.ctor === DataView) return new DataView(item.view.buffer, item.view.byteOffset, item.filled);
  return new item.ctor(item.view.buffer, item.view.byteOffset, item.filled / item.unit);
}
function readDescriptor({ view, filled, unit }) { return { view, filled, unit }; }
function webReadDrain(rs) {
  while (rs.reads.length && rs.queue.count()) {
    const item = rs.reads.peek();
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
    clearReadAlgorithms(rs);
    rs.reader?.closed.resolve();
    // The producer still owns outstanding byte views until it responds with
    // zero. Default-reader and cancellation requests need no returned view.
    if (rs.canceling || !rs.reads.peek()?.view) {
      if (rs.canceling) rs.retained = null;
      if (!rs.retained) rs.request = null;
      for (const pending of takeReadRequests(rs)) pending.resolve({ value:undefined, done:true });
    } else if (rs.reads.peek().auto) {
      // Keep outstanding auto-allocated buffers available to respond(0)
      // independently of the default reader's already completed reads.
      const pending = takeReadRequests(rs);
      rs.closedViews = pending.map(readDescriptor);
      rs.retained ??= rs.closedViews.shift();
      for (const item of pending) item.resolve({ value:undefined, done:true });
    }
    webFinishedNotify(rs);
  }
  webPull(rs);
}
function webReadClose(rs) {
  if (rs.phase !== 'open' || rs.closing) throw invalidState('Controller is already closed');
  if (rs.queue.count()) { rs.closing = true; return; }
  const first = rs.retained || rs.reads.peek();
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
    validateByteView(chunk, 'chunk');
    if (R.sharedStore(R.viewStore(chunk))) throw sharedByteView('chunk', chunk);
    if (!R.viewRange(chunk)[1]) throw invalidState('Chunk must be nonempty');
    chunk = moveBytes(chunk);
    const dest = rs.retained || rs.reads.peek();
    if (dest?.view?.buffer.detached) throw invalidState('Destination ArrayBuffer is detached');
    if (rs.retained) {
      if (rs.request) rs.retained.view = moveBytes(rs.retained.view);
      enqueueRetainedBytes(rs);
    }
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
  const cancel = rs.source.cancel;
  rs.canceling = true;
  rs.closing = true;
  webReadDrain(rs);
  await cancel?.(reason);
}

function readDesiredSize(rs) {
  return rs.phase === 'errored' ? null : rs.phase === 'closed' ? 0 : rs.queue.desired();
}
class ReadableStreamDefaultController {
  [webInspect](depth, options) {
    return inspectWeb(depth, options, 'ReadableStreamDefaultController', {});
  }
  constructor(key = undefined, state) { illegalConstructor(key); webControllers.set(this, state); }
  get desiredSize() { return readDesiredSize(defaultController(this)); }
  close() { webReadClose(defaultController(this)); }
  enqueue(chunk = undefined) { enqueueDefault(defaultController(this), chunk); }
  error(reason = undefined) { webReadError(defaultController(this), reason); }
}
function byteController(controller) {
  const rs = webControllers.get(controller);
  if (!rs?.bytes || rs.controller !== controller) wrongWebReceiver('ReadableByteStreamController');
  return rs;
}
class ReadableByteStreamController {
  [webInspect](depth, options) {
    return inspectWeb(depth, options, 'ReadableByteStreamController', {});
  }
  constructor(key = undefined, state) { illegalConstructor(key); webControllers.set(this, state); }
  get byobRequest() {
    const rs = byteController(this);
    if (!rs.retained && !rs.reads.peek()?.view) return null;
    return rs.request ?? (rs.request = new ReadableStreamBYOBRequest(webToken, rs));
  }
  get desiredSize() { return readDesiredSize(byteController(this)); }
  close() { webReadClose(byteController(this)); }
  enqueue(chunk) { webEnqueue(byteController(this), chunk); }
  error(reason = undefined) { webReadError(byteController(this), reason); }
}
const requests = new WeakMap();
class ReadableStreamBYOBRequest {
  [webInspect](depth, options) {
    const rs = webControllers.get(this);
    return inspectWeb(depth, options, 'ReadableStreamBYOBRequest', {
      view: this.view, controller: rs.request === this ? rs.controller : undefined,
    });
  }
  constructor(key = undefined, state) {
    illegalConstructor(key);
    webControllers.set(this, state);
    const item = state.retained || state.reads.peek();
    requests.set(this, {
      view: item.view.subarray(item.filled),
      offset: item.view.byteOffset, capacity: item.view.byteLength, total: item.view.buffer.byteLength,
    });
  }
  get view() {
    const rs = webControllers.get(this);
    if (!requests.has(this)) wrongWebReceiver('ReadableStreamBYOBRequest');
    return rs.request === this ? requests.get(this).view : null;
  }
  respond(n) {
    const rs = activeRequest(this);
    const view = requests.get(this).view;
    if (view.buffer.detached) throw invalidState('Viewed ArrayBuffer is detached');
    if (rs.phase === 'closed' ? n !== 0 : !n)
      throw invalidWebValue('bytesWritten', n);
    if (!Number.isInteger(n) || n < 0 || n > view.byteLength)
      throw invalidWebValue('bytesWritten', n, 'is invalid', RangeError);
    finishRequest(rs, n);
  }
  respondWithNewView(view) {
    const rs = activeRequest(this);
    validateByteView(view);
    const buffer = R.viewStore(view);
    if (buffer.detached) throw invalidState('Viewed ArrayBuffer is detached');
    const [offset, length] = R.viewRange(view);
    if (rs.phase === 'closed') {
      if (length) throw invalidState('View is not zero-length');
    } else if (!length) throw invalidState('View is zero-length');
    const desc = requests.get(this);
    const item = rs.retained || rs.reads.peek();
    if (offset !== desc.offset + item.filled || length + item.filled > desc.capacity ||
        buffer.byteLength !== desc.total)
      throw invalidWebValue('view', view, 'is invalid', RangeError);
    item.view = new Uint8Array(buffer, desc.offset, desc.capacity);
    finishRequest(rs, length);
  }
}
function activeRequest(request) {
  if (!requests.has(request)) wrongWebReceiver('ReadableStreamBYOBRequest');
  const rs = webControllers.get(request);
  if (rs.request !== request) throw invalidState('This BYOB request has been invalidated');
  return rs;
}
function enqueueRetainedBytes(rs) {
  const { view, filled } = rs.retained;
  rs.retained = rs.request = null;
  if (filled) rs.queue.put(view.slice(0, filled), filled);
}
function finishRequest(rs, n) {
  const item = rs.retained || rs.reads.peek();
  item.view = moveBytes(item.view);
  item.filled += n;
  rs.request = null;
  if (rs.phase === 'closed') {
    if (rs.retained) {
      rs.retained = rs.closedViews?.shift();
      if (!rs.reader?.byob) return;
    }
    for (const pending of takeReadRequests(rs)) {
      pending.resolve({ value:pending.auto ? undefined : byteResult(pending), done:true });
    }
    return;
  }
  if (rs.retained) {
    enqueueRetainedBytes(rs);
    // Responding to a released reader can fill another pending byte
    // descriptor, but does not directly fulfill a plain default read.
    if (!rs.reads.peek()?.view) return webPull(rs);
  } else if (item.filled >= item.min) {
    item.filled = rs.queue.returnTail(item.view, item.filled, item.unit);
    rs.reads.shift();
    item.resolve({ value: byteResult(item), done: false });
  }
  webReadDrain(rs);
}

function attachReader(reader, stream, byob) {
  const rs = webReads.get(stream);
  if (!rs) throw coded('ERR_INVALID_ARG_TYPE',
    'The "stream" argument must be an instance of ReadableStream. Received ' + R.received(stream), TypeError);
  if (rs.reader) throw invalidState('ReadableStream is locked');
  if (byob && !rs.bytes) throw invalidWebValue('stream', stream, 'must be a byte stream');
  const state = { rs, byob, reader, closed:deferred(true) };
  if (R.exposeInternals) reader[webState] = {
    get stream() { return state.rs?.stream; },
    [byob ? 'readIntoRequests' : 'readRequests']:rs.reads,
    get close() { return state.closed; },
  };
  rs.reader = state;
  webReader.set(reader, state);
  if (rs.phase === 'closed') state.closed.resolve();
  if (rs.phase === 'errored') state.closed.reject(rs.error);
}
function webRead(reader, view, options, byob = false) {
  try {
    return startWebRead(reader, view, options, byob);
  } catch (err) {
    // Conversion, including a throwing options.min getter, rejects read().
    return Promise.reject(err);
  }
}
function startWebRead(reader, view, options, byob, item = deferred()) {
  const handle = webReader.get(reader);
  if (handle?.byob !== byob) wrongWebReceiver(readerType(byob));
  if (byob) {
    validateByteView(view);
    webOptions(options);
    const buffer = R.viewStore(view);
    if (R.sharedStore(buffer)) throw sharedByteView('view', view);
    const length = R.viewRange(view)[1];
    if (!length) throw invalidState('View or Viewed ArrayBuffer is zero-length or detached');
    const min = options?.min ?? 1;
    if (typeof min !== 'number') throw R.invalidArgType('options.min', 'number', min);
    if (!Number.isInteger(min)) throw invalidWebValue('options.min', min, 'must be an integer');
    if (min <= 0) throw invalidWebValue('options.min', min, 'must be greater than 0');
    const dataView = R.builtins.util.types.isDataView(view);
    const unit = dataView ? 1 : view.constructor.BYTES_PER_ELEMENT;
    if (min * unit > length) {
      const max = dataView ? 'view.byteLength' : 'view.length';
      throw coded('ERR_OUT_OF_RANGE', 'The value of "options.min" is out of range. It must be <= ' +
        max + '. Received ' + R.builtins.util.inspect(min, { numericSeparator: min > 4294967296 }), RangeError);
    }
    Object.assign(item, { ctor: dataView ? DataView : view.constructor, unit, filled:0, min: min * unit });
  }
  const rs = handle.rs;
  if (!rs) throw invalidState('The reader is not attached to a stream');
  rs.disturbed = true;
  if (rs.phase === 'errored') { item.reject(rs.error); return item.promise; }
  if (byob) item.view = moveBytes(view);
  else if (rs.bytes && rs.queue.count()) {
    const value = rs.queue.take(0);
    webReadDrain(rs);
    item.resolve({ value, done:false });
    return item.promise;
  } else if (rs.auto && rs.phase === 'open') {
    let buffer;
    try { buffer = new Uint8Array(rs.auto); }
    catch (err) { item.reject(err); return item.promise; }
    Object.assign(item, { view:buffer, ctor:Uint8Array, unit:1, filled:0, min:1, auto:true });
  }
  if (rs.phase === 'closed') {
    item.resolve({ value:item.view ? byteResult(item) : undefined, done:true });
    return item.promise;
  }
  rs.reads.push(item);
  webReadDrain(rs);
  return item.promise;
}
function readerType(byob) {
  return byob ? 'ReadableStreamBYOBReader' : 'ReadableStreamDefaultReader';
}
function inspectReader(reader, depth, options) {
  const { rs, byob, closed } = webReader.get(reader);
  return inspectWeb(depth, options, readerType(byob), {
    stream: rs?.stream,
    [byob ? 'readIntoRequests' : 'readRequests']: rs?.reads.length ?? 0,
    close: closed.promise,
  });
}
function readerClosed(reader, byob) {
  const state = webReader.get(reader);
  if (state?.byob !== byob) return Promise.reject(webReceiverError(readerType(byob)));
  return state.closed.promise;
}
function cancelReader(reader, byob, reason) {
  const state = webReader.get(reader);
  if (state?.byob !== byob) return Promise.reject(webReceiverError(readerType(byob)));
  return state.rs ? webReadCancel(state.rs, reason) :
    Promise.reject(invalidState('The reader is not attached to a stream'));
}
function releaseReader(reader, byob) {
  const state = webReader.get(reader);
  if (state?.byob !== byob) wrongWebReceiver(readerType(byob));
  if (!state.rs) return;
  const rs = state.rs;
  // The producer can be in the middle of filling a buffer when the reader
  // releases its lock. Keep only that descriptor, never the old promises.
  rs.closedViews = null;
  if (!rs.retained && rs.reads.peek()?.view) rs.retained = readDescriptor(rs.reads.peek());
  rs.reader = null;
  state.rs = null;
  if (rs.phase !== 'open') state.closed = deferred(true);
  state.closed.reject(invalidState('Reader released'));
  if (rs.reads.length) {
    const err = invalidState('Releasing reader');
    for (const item of takeReadRequests(rs)) item.reject(err);
  }
  if (R.exposeInternals) rs.reads = new Queue();
}
class ReadableStreamDefaultReader {
  [webInspect](depth, options) { return inspectReader(this, depth, options); }
  constructor(stream) { attachReader(this, stream, false); }
  read() { return webRead(this); }
  releaseLock() { releaseReader(this, false); }
  get closed() { return readerClosed(this, false); }
  cancel(reason = undefined) { return cancelReader(this, false, reason); }
}
class ReadableStreamBYOBReader {
  [webInspect](depth, options) { return inspectReader(this, depth, options); }
  constructor(stream) { attachReader(this, stream, true); }
  read(view, options = undefined) { return webRead(this, view, options, true); }
  releaseLock() { releaseReader(this, true); }
  get closed() { return readerClosed(this, true); }
  cancel(reason = undefined) { return cancelReader(this, true, reason); }
}

const webIterators = new WeakMap();
const asyncIteratorProto = Object.getPrototypeOf(Object.getPrototypeOf((async function* () {}).prototype));
const webIteratorProto = Object.create(asyncIteratorProto);
function iterateWeb(iterator, returning, value) {
  const state = webIterators.get(iterator);
  if (!state) return Promise.reject(webReceiverError('ReadableStreamAsyncIterator'));
  const { reader } = state;
  let pending;
  function step() {
    if (state.ended) return Promise.resolve({ value, done:true });
    if (!webReader.get(reader).rs)
      return Promise.reject(invalidState('The reader is not bound to a ReadableStream'));
    if (returning) {
      state.ended = true;
      // Run cancel while locked, but release before it settles.
      const cancel = state.preventCancel ? null : cancelReader(reader, false, value);
      releaseReader(reader, false);
      const result = { value, done:true };
      return cancel ? cancel.then(() => result) : Promise.resolve(result);
    }
    // Settle the iterator directly from the read request. Chaining another
    // .then() here delays both lock release and delivery by a microtask.
    const item = deferred();
    function finish(done) {
      if (state.pending === pending) state.pending = null;
      if (done) {
        state.ended = true;
        releaseReader(reader, false);
      }
    }
    return startWebRead(reader, undefined, undefined, false, {
      promise: item.promise,
      resolve(result) { finish(result.done); item.resolve(result); },
      reject(err) { finish(true); item.reject(err); },
    });
  }
  // The first next() starts in a microtask. Serialize overlapping calls,
  // including return() after a rejected read. Queued chunks need no wait.
  const prior = state.pending || (!state.started && !returning ? Promise.resolve() : null);
  state.started = true;
  if (!prior && !returning && !state.ended && webReader.get(reader).rs?.queue.count())
    return step();
  pending = prior ? prior.then(step, step) : step();
  state.pending = pending;
  return pending;
}
Object.assign(webIteratorProto, {
  next() { return iterateWeb(this, false); },
  return(value) { return iterateWeb(this, true, value); },
});
Object.defineProperty(webIteratorProto, Symbol.toStringTag, {
  value: 'ReadableStream AsyncIterator', configurable: true,
});

function webTee(stream, cloneForBranch2 = false) {
  if (!webReads.has(stream)) throw invalid('stream', 'a ReadableStream');
  if (typeof cloneForBranch2 !== 'boolean') throw invalid('cloneForBranch2', 'of type boolean');
  const reader = new ReadableStreamDefaultReader(stream);
  const controllers = [], reasons = [], canceled = [false, false];
  const bytes = webReads.get(stream).bytes;
  const bothDone = deferred(true);
  let reading = null, ended = false;
  function fail(err) {
    if (ended) return;
    ended = true;
    controllers.forEach((c,i) => { if (!canceled[i]) c.error(err); });
    bothDone.resolve();
  }
  // A byte branch with no pending reads never pulls. The other branch's
  // cancellation must still settle if the source errors while idle.
  reader.closed.catch(fail);
  async function pump() {
    try {
      const { value, done } = await reader.read();
      if (done) {
        ended = true;
        controllers.forEach((c,i) => {
          if (canceled[i]) return;
          c.close();
          if (bytes) c.byobRequest?.respond(0);
        });
        bothDone.resolve();
      } else {
        const second = bytes ? value.slice() :
          cloneForBranch2 && !canceled[1] ? structuredClone(value) : value;
        if (!canceled[0]) controllers[0].enqueue(value);
        if (!canceled[1]) controllers[1].enqueue(second);
      }
    } catch (err) {
      if (cloneForBranch2 && !ended) bothDone.resolve(reader.cancel(err));
      fail(err);
    } finally { reading = null; }
  }
  return [0,1].map(i => new ReadableStream({
    __proto__:null,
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
function validateStreamSignal(signal) {
  if (signal !== undefined && (!signal || typeof signal !== 'object' || !('aborted' in signal)))
    throw coded('ERR_INVALID_ARG_TYPE', 'The "options.signal" property must be an instance of AbortSignal. Received ' +
      R.received(signal), TypeError);
}
function startPipe(source, destination, options) {
  requireWebSide(destination, false, 'transform.writable');
  webOptions(options);
  const { preventAbort, preventCancel, preventClose, signal } = options ?? noWebOptions;
  validateStreamSignal(signal);
  if (webReads.get(source).reader) throw invalidState('The ReadableStream is locked');
  if (webWrites.get(destination).writer) throw invalidState('The WritableStream is locked');
  return pipeWeb(source, destination, { preventAbort, preventCancel, preventClose, signal });
}
async function pipeWeb(source, destination, options) {
  const { signal, preventAbort, preventCancel, preventClose } = options;
  const reader = new ReadableStreamDefaultReader(source);
  const writer = new WritableStreamDefaultWriter(destination);
  const rs = webReads.get(source);
  rs.disturbed = true;
  validateStreamSignal(signal);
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
      if (!rs.bytes && rs.queue.count()) {
        // Draining the existing default queue is synchronous. Deliver
        // those writes before asking the source to refill the queue.
        do {
          const chunk = rs.queue.take(0);
          if (rs.closing && !rs.queue.count()) webReadDrain(rs);
          webWriteChunk(writer, chunk, writes);
          if (writes.failed) return stop('destination', writes.failure);
          if (stopping) return;
        } while (rs.queue.count() && writer.desiredSize > 0);
        webPull(rs);
        if (rs.phase !== 'open') return;
        if (writer.desiredSize > 0) await Promise.resolve();
        continue;
      }
      reading = true;
      const request = deferred();
      // Give the chunk to the sink in the context that fulfilled the
      // read. Resume pumping in the context that called pipeTo().
      startWebRead(reader, undefined, undefined, false, {
        promise:request.promise,
        reject:request.reject,
        resolve(item) {
          if (item.done) return request.resolve(true);
          queueMicrotask(() => {
            // A fulfilled read owns the chunk until shutdown releases
            // our writer. Do not write through a released lock.
            try {
              if (webWriter.get(writer).ws) webWriteChunk(writer, item.value, writes);
              request.resolve(false);
            } catch (err) { request.reject(err); }
          });
        },
      });
      const done = await request.promise;
      reading = false;
      if (done) return stop('end');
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
  constructor(source = noWebOptions, strategy = noWebOptions) {
    webObject(source, 'source');
    webObject(strategy, 'strategy', true);
    const size = strategy?.size;
    const high = strategy?.highWaterMark;
    const type = source.type;
    if (typeof type === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    const bytes = String(type) === 'bytes';
    if (bytes && size !== undefined) throw invalidWebValue('strategy.size', size, 'is invalid', RangeError);
    if (!bytes && type !== undefined) throw invalidWebValue('source.type', type);
    const queueing = webStrategy(high, size, bytes ? 0 : 1);
    const { start, pull, cancel } = source;
    const auto = bytes ? source.autoAllocateChunkSize : undefined;
    const begin = webStart(source, start);
    const methods = {
      pull: webMethod(source, 'source.pull', pull),
      cancel: webMethod(source, 'source.cancel', cancel),
    };
    if (auto === 0) throw invalidWebValue('source.autoAllocateChunkSize', auto);
    if (auto !== undefined && (!Number.isInteger(auto) || auto < 1)) {
      throw coded('ERR_INTERNAL_ASSERTION',
        'This is caused by either a bug in Node.js or incorrect usage of Node.js internals.\n' +
        'Please open an issue with this stack trace at https://github.com/nodejs/node/issues\n');
    }
    const rs = {
      stream:this, source:methods, strategy:queueing, bytes, auto, phase:'open', reads:new Queue(), disturbed:false,
      reader:null, queue:core.webQueue(queueing.highWaterMark),
    };
    webReads.set(this, rs);
    const Controller = bytes ? ReadableByteStreamController : ReadableStreamDefaultController;
    rs.controller = new Controller(webToken, rs);
    publishWebState(this, rs, 'readable');
    exposeReadController(rs);
    Promise.resolve(begin?.(rs.controller)).then(() => { rs.started = true; webPull(rs); }, err => webReadError(rs, err));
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
      __proto__:null,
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
    }, { __proto__:null, highWaterMark:0 });
  }
  [webInspect](depth, options) {
    const rs = inspectState(this, webReads, 'state');
    return inspectWeb(depth, options, 'ReadableStream', {
      locked: this.locked,
      state: streamPhase(rs, 'readable'),
      supportsBYOB: rs.bytes,
    });
  }
  get locked() {
    if (!webReads.has(this)) wrongWebReceiver('ReadableStream');
    return !!webReads.get(this).reader;
  }
  cancel(reason = undefined) {
    const rs = webReads.get(this);
    if (!rs) return Promise.reject(webReceiverError('ReadableStream'));
    if (rs.reader) return Promise.reject(invalidState('ReadableStream is locked'));
    return webReadCancel(rs, reason);
  }
  getReader(options = undefined) {
    if (!webReads.has(this)) wrongWebReceiver('ReadableStream');
    webOptions(options);
    const mode = options?.mode;
    if (mode === undefined) return new ReadableStreamDefaultReader(this);
    if (typeof mode === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    if (String(mode) !== 'byob') throw invalidWebValue('options.mode', mode);
    return new ReadableStreamBYOBReader(this);
  }
  pipeThrough(transform, options = undefined) {
    if (!webReads.has(this)) wrongWebReceiver('ReadableStream');
    const readable = transform?.readable;
    requireWebSide(readable, true, 'transform.readable');
    startPipe(this, transform?.writable, options).catch(noop);
    return readable;
  }
  pipeTo(destination, options = undefined) {
    if (!webReads.has(this)) return Promise.reject(webReceiverError('ReadableStream'));
    try { return startPipe(this, destination, options); }
    catch (error) { return Promise.reject(error); }
  }
  tee() {
    if (!webReads.has(this)) wrongWebReceiver('ReadableStream');
    return webTee(this);
  }
  values(options = undefined) {
    if (!webReads.has(this)) wrongWebReceiver('ReadableStream');
    webOptions(options);
    const preventCancel = !!options?.preventCancel;
    const reader = new ReadableStreamDefaultReader(this);
    const iterator = Object.create(webIteratorProto);
    webIterators.set(iterator, { reader, preventCancel, ended:false, pending:null, started:false });
    return iterator;
  }
}
ReadableStream.prototype[Symbol.asyncIterator] = ReadableStream.prototype.values;

function webWriteFailed(ws) {
  return ws.phase === 'errored' || ws.phase === 'erroring';
}
function webWriteError(ws, reason) {
  if (ws.phase === 'closed' || webWriteFailed(ws)) return;
  // Failure makes ready reject immediately. A pending start, write or
  // close still gets to settle before queued writes and writer.closed.
  ws.phase = 'erroring';
  ws.error = reason;
  if (ws.writer) {
    if (!ws.writer.blocked) ws.writer.ready = deferred(true);
    ws.writer.ready.reject(reason);
  }
  webAdvance(ws);
}
function webPressure(ws) {
  const writer = ws.writer;
  if (!writer) return;
  if (ws.phase === 'open' && ws.high <= ws.queued) {
    if (!writer.blocked) writer.ready = deferred(true);
    writer.blocked = true;
  } else if (!webWriteFailed(ws)) {
    writer.ready.resolve();
    writer.blocked = false;
  }
}
function webOperate(ws, operation, commit, onError, request) {
  const pending = request ?? deferred();
  ws.operations.put({ operation, commit, pending, onError }, 1);
  webAdvance(ws);
  return pending.promise;
}
// The reaction to start or to the preceding operation runs the next sink
// callback. Attaching one continuation per caller would instead invoke
// queued writes in the callers' individual AsyncLocalStorage contexts.
function webAdvance(ws) {
  if (ws.busy) return;
  if (ws.phase === 'erroring') {
    ws.phase = 'errored';
    while (ws.operations.count()) ws.operations.take(0).pending.reject(ws.error);
    if (ws.aborting) {
      if (!ws.aborting.alreadyFailed) return void finishWebAbort(ws);
      ws.aborting.reject(ws.error);
      ws.aborting = null;
    }
    ws.writer?.closed.reject(ws.error);
    webFinishedNotify(ws);
    return;
  }
  if (ws.phase === 'errored') return;
  if (!ws.operations.count()) return;
  const { operation, commit, pending, onError } = ws.operations.take(0);
  ws.busy = true;
  function fail(err) {
    ws.busy = false;
    pending.reject(err);
    onError?.(err);
    webWriteError(ws, err);
    webAdvance(ws);
  }
  function done() {
    // An internal write request can synchronously supply the next batch.
    // Hold the queue until the current operation releases its capacity.
    pending.resolve();
    commit();
    ws.busy = false;
    webAdvance(ws);
  }
  try { Promise.resolve(operation()).then(done, fail); }
  catch (err) { fail(err); }
}
function webWriteClose(ws) {
  if (webWriteFailed(ws)) return Promise.reject(ws.error);
  if (ws.phase !== 'open') return Promise.reject(invalidState('WritableStream is closed'));
  ws.phase = 'closing';
  webPressure(ws);
  return webOperate(ws, () => ws.sink.close?.(), () => {
    ws.phase = 'closed';
    ws.error = undefined;
    if (ws.aborting) {
      ws.aborting.resolve();
      ws.aborting = null;
    }
    ws.writer?.closed.resolve();
    webFinishedNotify(ws);
  }, err => {
    // An abort requested during close follows the close result. The
    // writer's closed promise still reports the original stored error.
    if (!ws.aborting) return;
    ws.aborting.reject(err);
    ws.aborting = null;
  });
}
async function finishWebAbort(ws) {
  const pending = ws.aborting;
  ws.aborting = null;
  ws.busy = true;
  try {
    await ws.sink.abort?.(ws.error);
    pending.resolve();
  } catch (err) {
    pending.reject(err);
  } finally {
    ws.busy = false;
    ws.writer?.closed.reject(ws.error);
    webFinishedNotify(ws);
  }
}
function webAbort(ws, reason) {
  if (ws.aborting) return ws.aborting.promise;
  if (ws.phase === 'closed' || ws.phase === 'errored') return Promise.resolve();
  const pending = ws.aborting = deferred();
  pending.alreadyFailed = ws.phase === 'erroring';
  ws.abort.abort(reason);
  webWriteError(ws, reason);
  webAdvance(ws);
  return pending.promise;
}
function writableController(value) {
  const state = webControllers.get(value);
  if (!state || webWrites.get(state.stream) !== state)
    wrongWebReceiver('WritableStreamDefaultController');
  return state;
}
class WritableStreamDefaultController {
  [webInspect](depth, options) {
    return inspectWeb(depth, options, 'WritableStreamDefaultController', {
      stream: webControllers.get(this).stream,
    });
  }
  constructor(key = undefined, state) { illegalConstructor(key); webControllers.set(this, state); }
  get signal() { return writableController(this).abort.signal; }
  error(reason = undefined) { webWriteError(writableController(this), reason); }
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
  if (!ws) return failed(unboundWriter());
  let size;
  try { size = costOf(ws.strategy, chunk); }
  catch (err) { webWriteError(ws, err); return failed(err); }
  // A user-supplied size algorithm may release the writer or close the
  // stream. Check the state again before changing any queue accounting.
  if (handle.ws !== ws) return failed(invalidState('Mismatched WritableStreams'));
  if (webWriteFailed(ws)) return failed(ws.error);
  if (ws.phase !== 'open') return failed(invalidState('WritableStream is closed'));
  ws.queued += size;
  webPressure(ws);
  // A sink may synchronously abort the pipe inside its write() callback.
  if (request) request.pending++;
  return webOperate(ws, () => ws.sink.write?.(chunk, ws.controller), () => {
    ws.queued = Math.max(0, ws.queued - size);
    webPressure(ws);
  }, undefined, request);
}
const unboundWriter = () => invalidState('Writer is not bound to a WritableStream');
function invalidWriter() {
  return Promise.reject(webReceiverError('WritableStreamDefaultWriter'));
}
class WritableStreamDefaultWriter {
  [webInspect](depth, options) {
    const { ws, closed, ready } = webWriter.get(this);
    return inspectWeb(depth, options, 'WritableStreamDefaultWriter', {
      stream: ws?.stream, close: closed.promise, ready: ready.promise, desiredSize: this.desiredSize,
    });
  }
  constructor(stream) {
    const ws = webWrites.get(stream);
    if (!ws) requireWebSide(stream, false, 'stream');
    if (ws.writer) throw invalidState('WritableStream is locked');
    const handle = { ws, ready:deferred(true), closed:deferred(true), blocked:false };
    ws.writer = handle;
    webWriter.set(this, handle);
    if (ws.phase === 'closed') handle.closed.resolve();
    if (webWriteFailed(ws)) {
      if (ws.phase === 'errored') handle.closed.reject(ws.error);
      handle.ready.reject(ws.error);
    } else webPressure(ws);
  }
  get closed() { return webWriter.get(this)?.closed.promise ?? invalidWriter(); }
  get desiredSize() {
    const handle = webWriter.get(this);
    if (!handle) wrongWebReceiver('WritableStreamDefaultWriter');
    const ws = handle.ws;
    if (!ws) throw unboundWriter();
    return webWriteFailed(ws) ? null : ws.phase === 'closed' ? 0 : ws.high - ws.queued;
  }
  get ready() { return webWriter.get(this)?.ready.promise ?? invalidWriter(); }
  abort(reason = undefined) {
    const handle = webWriter.get(this);
    if (!handle) return invalidWriter();
    return handle.ws ? webAbort(handle.ws, reason) : Promise.reject(unboundWriter());
  }
  close() {
    const handle = webWriter.get(this);
    if (!handle) return invalidWriter();
    return handle.ws ? webWriteClose(handle.ws) : Promise.reject(unboundWriter());
  }
  releaseLock() {
    const handle = webWriter.get(this);
    if (!handle) wrongWebReceiver('WritableStreamDefaultWriter');
    const ws = handle.ws;
    if (!ws) return;
    ws.writer = null;
    handle.ws = null;
    const error = invalidState('Writer has been released');
    if (!handle.blocked) handle.ready = deferred(true);
    if (ws.phase === 'closed' || ws.phase === 'errored') handle.closed = deferred(true);
    handle.ready.reject(error);
    handle.closed.reject(error);
  }
  write(chunk = undefined) {
    if (!webWriter.has(this)) return invalidWriter();
    return webWriteChunk(this, chunk);
  }
}
class WritableStream {
  constructor(sink = noWebOptions, strategy = noWebOptions) {
    webObject(sink, 'sink');
    webObject(strategy, 'strategy', true);
    const type = sink.type;
    if (type !== undefined) throw invalidWebValue('type', type, 'is invalid', RangeError);
    const size = strategy?.size;
    const queueing = webStrategy(strategy?.highWaterMark, size, 1);
    const { start, write, close, abort } = sink;
    const begin = webStart(sink, start);
    const methods = {
      write: webMethod(sink, 'sink.write', write),
      close: webMethod(sink, 'sink.close', close),
      abort: webMethod(sink, 'sink.abort', abort),
    };
    const ws = {
      stream:this, sink:methods, strategy:queueing, high:queueing.highWaterMark, queued:0,
      abort:new AbortController(), phase:'open', writer:null, busy:true, operations:core.webQueue(Infinity),
    };
    webWrites.set(this, ws);
    ws.controller = new WritableStreamDefaultController(webToken, ws);
    publishWebState(this, ws, 'writable');
    function started() { ws.started = true; ws.busy = false; webAdvance(ws); }
    Promise.resolve(begin?.(ws.controller)).then(started, err => {
      webWriteError(ws, err);
      started();
    });
  }
  [webInspect](depth, options) {
    const ws = inspectState(this, webWrites, 'state');
    return inspectWeb(depth, options, 'WritableStream', {
      locked: this.locked,
      state: streamPhase(ws, 'writable'),
    });
  }
  get locked() {
    if (!webWrites.has(this)) wrongWebReceiver('WritableStream');
    return !!webWrites.get(this).writer;
  }
  abort(reason = undefined) {
    const ws = webWrites.get(this);
    if (!ws) return Promise.reject(webReceiverError('WritableStream'));
    if (ws.writer) return Promise.reject(invalidState('WritableStream is locked'));
    return webAbort(ws, reason);
  }
  close() {
    const ws = webWrites.get(this);
    if (!ws) return Promise.reject(webReceiverError('WritableStream'));
    if (ws.writer) return Promise.reject(invalidState('WritableStream is locked'));
    return webWriteClose(ws);
  }
  getWriter() {
    if (!webWrites.has(this)) wrongWebReceiver('WritableStream');
    return new WritableStreamDefaultWriter(this);
  }
}

// A read creates demand until the readable queue is full and all pending
// reads have been satisfied. A transform is allowed to emit zero or many
// chunks, so finishing a write cannot by itself reset this signal.
function transformPressure(state, blocked) {
  if (state.backpressure === blocked) return;
  state.backpressure = blocked;
  state.change.resolve();
  state.change = deferred(true);
}
function transformController(value) {
  const state = webControllers.get(value);
  if (!state || transformPairs.get(state.stream)?.state !== state)
    wrongWebReceiver('TransformStreamDefaultController');
  return state;
}
class TransformStreamDefaultController {
  [webInspect](depth, options) {
    return inspectWeb(depth, options, 'TransformStreamDefaultController', {
      stream: transformController(this).stream,
    });
  }
  constructor(key = undefined, state) { illegalConstructor(key); webControllers.set(this, state); }
  get desiredSize() { return transformController(this).read.desiredSize; }
  enqueue(chunk = undefined) {
    const state = transformController(this);
    state.read.enqueue(chunk);
    const rs = webControllers.get(state.read);
    if (!rs.reads.length && state.read.desiredSize <= 0) transformPressure(state, true);
  }
  error(reason = undefined) {
    const state = transformController(this);
    state.read.error(reason);
    state.write.error(reason);
    state.change.reject(reason);
  }
  terminate() {
    const state = transformController(this);
    state.read.close();
    const err = invalidState('TransformStream has been terminated');
    state.write.error(err);
    state.change.reject(err);
  }
}
const transformPairs = new WeakMap();
function startTransform(begin, transformer, controller) {
  if (begin === undefined) return;
  if (typeof begin === 'function') return Reflect.apply(begin, transformer, [controller]);
  throw nonCallableError(begin);
}
function nonCallableError(begin) {
  // Report the error without invoking a user-defined toString.
  const kind = typeof begin;
  let value, type;
  if (begin == null) {
    value = type = String(begin);
  } else if (kind === 'object') {
    type = 'an object';
    const tag = H.objectKind(begin);
    const plain = !R.builtins.util.types.isProxy(begin) &&
      !Object.getOwnPropertyDescriptor(begin, 'toString') &&
      !['Array', 'Date', 'RegExp'].includes(tag);
    value = plain ? '#<' + (H.constructorName?.(begin) || tag) + '>' : '[object ' + tag + ']';
  } else {
    type = 'a ' + kind;
    value = String(begin);
  }
  return new TypeError('Function.prototype.call was called on ' + value +
    ', which is ' + type + ' and not a function');
}
class TransformStream {
  constructor(transformer = noWebOptions, writableStrategy, readableStrategy) {
    webObject(transformer, 'transformer');
    webObject(writableStrategy, 'writableStrategy', true);
    webObject(readableStrategy, 'readableStrategy', true);
    const { readableType, writableType, start:begin } = transformer;
    if (readableType !== undefined)
      throw invalidWebValue('transformer.readableType', readableType, 'is invalid', RangeError);
    if (writableType !== undefined)
      throw invalidWebValue('transformer.writableType', writableType, 'is invalid', RangeError);
    const readHigh = readableStrategy?.highWaterMark, readSize = readableStrategy?.size;
    const writeHigh = writableStrategy?.highWaterMark, writeSize = writableStrategy?.size;
    const readQueue = webStrategy(readHigh, readSize, 0);
    const writeQueue = webStrategy(writeHigh, writeSize, 1);
    const { transform, flush, cancel } = transformer;
    const convert = webMethod(transformer, 'transformer.transform', transform);
    const finish = webMethod(transformer, 'transformer.flush', flush);
    const stop = webMethod(transformer, 'transformer.cancel', cancel);
    const state = { __proto__:null, stream:this, change:deferred(true), backpressure:true };
    const start = deferred();
    const gate = start.promise.then();
    const controller = new TransformStreamDefaultController(webToken, state);
    const readable = new ReadableStream({
      __proto__:null,
      start(read) { state.read = read; return gate; },
      pull() {
        transformPressure(state, false);
        return state.change.promise;
      },
      async cancel(reason) {
        state.change.reject(reason);
        state.write.error(reason);
        await stop?.(reason);
      },
    }, readQueue);
    const writable = new WritableStream({
      __proto__:null,
      start(write) { state.write = write; return gate; },
      async write(chunk) {
        try {
          if (state.backpressure) await state.change.promise;
          const ws = webControllers.get(state.write);
          if (webWriteFailed(ws)) throw ws.error;
          if (convert) await convert(chunk, controller);
          else controller.enqueue(chunk);
        } catch (err) { controller.error(err); throw err; }
      },
      async close() {
        try {
          await finish?.(controller);
          state.read.close();
        } catch (err) { controller.error(err); throw err; }
      },
      async abort(reason) {
        state.read.error(reason);
        state.change.reject(reason);
        await stop?.(reason);
      },
    }, writeQueue);
    transformPairs.set(this, { readable, writable, state });
    // Neither half may pull/write before the transformer's start settles.
    // A primitive start result has an extra promise-adoption turn.
    const result = startTransform(begin, transformer, controller);
    if (result === null || (typeof result !== 'object' && typeof result !== 'function'))
      Promise.resolve().then(() => start.resolve());
    else start.resolve(result);
  }
  [webInspect](depth, options) {
    const pair = inspectState(this, transformPairs, 'backpressure');
    return inspectWeb(depth, options, 'TransformStream', {
      readable: this.readable, writable: this.writable, backpressure: pair.state?.backpressure,
    });
  }
}
const byteStrategies = new WeakMap(), countStrategies = new WeakMap();
const byteSize = { size(chunk) { return chunk.byteLength; } }.size;
const countSize = { size() { return 1; } }.size;
function strategyInit(init) {
  if (!init || typeof init !== 'object' || Array.isArray(init))
    throw R.invalidArgType('init', 'object', init);
  if (init.highWaterMark === undefined)
    throw coded('ERR_MISSING_OPTION', 'init.highWaterMark is required', TypeError);
  return webNumber(init.highWaterMark);
}
class ByteLengthQueuingStrategy {
  constructor(init) { byteStrategies.set(this, strategyInit(init)); }
  get highWaterMark() { return streamSlot(this, byteStrategies, '#state'); }
  get size() {
    streamSlot(this, byteStrategies, '#byteSizeFunction');
    return byteSize;
  }
  [webInspect](depth, options) {
    return inspectWeb(depth, options, 'ByteLengthQueuingStrategy', { highWaterMark:this.highWaterMark });
  }
}
class CountQueuingStrategy {
  constructor(init) { countStrategies.set(this, strategyInit(init)); }
  get highWaterMark() { return streamSlot(this, countStrategies, '#state'); }
  get size() {
    streamSlot(this, countStrategies, '#countSizeFunction');
    return countSize;
  }
  [webInspect](depth, options) {
    return inspectWeb(depth, options, 'CountQueuingStrategy', { highWaterMark:this.highWaterMark });
  }
}
const textEncoders = new WeakMap(), textDecoders = new WeakMap();
function streamSlot(receiver, handles, member) {
  if (handles.has(receiver)) return handles.get(receiver);
  if (receiver == null)
    throw new TypeError("Cannot read properties of " + receiver + " (reading '" + member + "')");
  throw new TypeError('Cannot read private member ' + member + ' from an object whose class did not declare it');
}
class TextEncoderStream {
  constructor() {
    const encoder = new TextEncoder();
    textEncoders.set(this, encoder);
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
  get encoding() { return streamSlot(this, textEncoders, '#handle').encoding; }
  [webInspect](depth, options) {
    if (this == null) wrongWebReceiver('TextEncoderStream');
    const encoder = streamSlot(this, textEncoders, '#handle');
    const pair = transformPairs.get(this);
    return inspectWeb(depth, options, 'TextEncoderStream', {
      encoding: encoder.encoding, readable: pair.readable, writable: pair.writable,
    });
  }
}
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
  [webInspect](depth, options) {
    if (this == null) wrongWebReceiver('TextDecoderStream');
    const decoder = streamSlot(this, textDecoders, '#handle');
    const pair = transformPairs.get(this);
    return inspectWeb(depth, options, 'TextDecoderStream', {
      encoding: decoder.encoding, fatal: decoder.fatal, ignoreBOM: decoder.ignoreBOM,
      readable: pair.readable, writable: pair.writable,
    });
  }
  get encoding() { return streamSlot(this, textDecoders, '#handle').encoding; }
  get fatal() { return streamSlot(this, textDecoders, '#handle').fatal; }
  get ignoreBOM() { return streamSlot(this, textDecoders, '#handle').ignoreBOM; }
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
const compressors = new WeakMap(), decompressors = new WeakMap();
class CompressionStream {
  constructor(format) { compressors.set(this, compressionPair(format, false)); }
}
class DecompressionStream {
  constructor(format) { decompressors.set(this, compressionPair(format, true)); }
}
for (const ctor of [ReadableStream, WritableStream, TransformStream, TextEncoderStream, TextDecoderStream,
                    CompressionStream, DecompressionStream]) {
  const proto = ctor.prototype;
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key !== 'constructor') Object.defineProperty(proto, key, { enumerable:true });
  }
  if (ctor === ReadableStream || ctor === WritableStream) continue;
  for (const key of ['readable', 'writable']) {
    Object.defineProperty(proto, key, {
      enumerable:true, configurable:true,
      get() {
        if (ctor === CompressionStream || ctor === DecompressionStream) {
          const slots = ctor === CompressionStream ? compressors : decompressors;
          return streamSlot(this, slots, '#transform')[key];
        }
        if (ctor === TextEncoderStream || ctor === TextDecoderStream) {
          streamSlot(this, ctor === TextEncoderStream ? textEncoders : textDecoders, '#transform');
        } else if (!(this instanceof ctor) || !transformPairs.has(this)) {
          wrongWebReceiver(ctor.name);
        }
        return transformPairs.get(this)[key];
      },
    });
    const getter = Object.getOwnPropertyDescriptor(proto, key).get;
    Object.defineProperty(getter, 'name', { value: 'get ' + key });
  }
}

const webAPI = {
  ReadableStream, ReadableStreamDefaultController, ReadableStreamDefaultReader,
  ReadableByteStreamController, ReadableStreamBYOBRequest, ReadableStreamBYOBReader,
  WritableStream, WritableStreamDefaultController, WritableStreamDefaultWriter,
  TransformStream, TransformStreamDefaultController, ByteLengthQueuingStrategy,
  CountQueuingStrategy, TextDecoderStream, TextEncoderStream, CompressionStream, DecompressionStream,
};
for (const ctor of [WritableStreamDefaultController, WritableStreamDefaultWriter,
                    TransformStreamDefaultController, ByteLengthQueuingStrategy, CountQueuingStrategy,
                    ReadableByteStreamController, ReadableStreamDefaultController,
                    ReadableStreamBYOBRequest, ReadableStreamDefaultReader, ReadableStreamBYOBReader]) {
  for (const key of Object.getOwnPropertyNames(ctor.prototype)) {
    if (key !== 'constructor') Object.defineProperty(ctor.prototype, key, { enumerable:true });
  }
}
for (const [name, ctor] of Object.entries(webAPI)) {
  if (ctor !== TextEncoderStream && ctor !== TextDecoderStream)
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
  port.on('messageerror', () => {
    // An error while decoding a posted chunk happens after its sender
    // returned. Both ends of the stream must observe the clone failure.
    const error = new DOMException('Internal transferred ReadableStream error', 'DataCloneError');
    for (const read of [true, false]) {
      if (state.active(read)) port.postMessage([read, 'error', error]);
    }
    disconnected(error);
  });
  port.once('close', () => disconnected(aborted()));
  update();
  return {
    active: state.active,
    on(read, handler) { handlers[read] = handler; },
    waiting(read, waiting) { state.waiting(read, waiting); update(); },
    send(read, operation, value) {
      if (state.active(read)) port.postMessage([read, operation, value]);
    },
    finish(read, operation, value, propagate = false) {
      if (!state.active(read)) return;
      try {
        if (operation) port.postMessage([read, operation, value]);
      } catch (err) {
        // Even an uncloneable cancellation reason must wake the peer.
        port.postMessage([read, 'error', new DOMException(err.message, 'DataCloneError')]);
        if (propagate) throw err;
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
    __proto__:null,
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
      try { link.finish(true, 'error', reason, true); }
      finally { pending?.resolve(); }
    },
  }, { __proto__:null, highWaterMark:0 });
}

function receiveWritable(link) {
  let demand = deferred(true);
  return new WritableStream({
    __proto__:null,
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
    abort(reason) { link.finish(false, 'error', reason, true); },
  });
}

// Exposed JS transfers and Worker serialization share the same stream
// endpoints. Preparing a transfer list must not lock either side yet.
const { kTransfer, kTransferList, kDeserialize, kClone, markTransferMode } = R.jsTransfer;
const pendingStreams = new WeakMap();
const isTransformStream = value => transformPairs.has(value) && value instanceof TransformStream;
function installStreamTransfer(Ctor, kind, check, create) {
  const pair = kind === 'transform';
  const deserializeInfo = 'internal/webstreams/' + kind + 'stream:Transferred' + Ctor.name;
  const methods = {
    [kTransferList]() {
      if (!check(this)) wrongWebReceiver(Ctor.name);
      const link = R.prepareStream(this);
      if (pair) return [link.readable, link.writable];
      pendingStreams.get(this)?.rollback();
      pendingStreams.set(this, link);
      return [link.port];
    },
    [kTransfer]() {
      if (!check(this)) wrongWebReceiver(Ctor.name);
      const link = pendingStreams.get(this) ?? R.prepareStream(this);
      pendingStreams.delete(this);
      if (pair) {
        const { readable, writable } = link;
        if (readable.locked || writable.locked) {
          const side = readable.locked ? 'ReadableStream' : 'WritableStream';
          throw new DOMException('Cannot transfer a locked ' + side, 'DataCloneError');
        }
        return { data:{ readable, writable }, deserializeInfo };
      }
      try {
        link.reserve();
        link.commit();
      } catch (error) { link.rollback(); throw error; }
      return { data:{ port:link.port }, deserializeInfo };
    },
    [kDeserialize](data) {
      if (pair) {
        transformPairs.set(this, { readable:data.readable, writable:data.writable });
        return;
      }
      const map = kind === 'readable' ? webReads : webWrites;
      const state = map.get(R.receiveStream({ kind, port:data.port }));
      state.stream = this;
      map.set(this, state);
      publishWebState(this, state, kind);
    },
  };
  R.jsTransfer.registry.set(deserializeInfo, { create, restore:methods[kDeserialize] });
  for (const key of Object.getOwnPropertySymbols(methods)) {
    Object.defineProperty(Ctor.prototype, key, { value:methods[key], configurable:true, writable:true });
  }
}
installStreamTransfer(ReadableStream, 'readable', value => webReads.has(value), TransferredReadableStream);
installStreamTransfer(WritableStream, 'writable', value => webWrites.has(value), TransferredWritableStream);
installStreamTransfer(TransformStream, 'transform', isTransformStream, TransferredTransformStream);
function TransferredReadableStream() { return Object.create(ReadableStream.prototype); }
function TransferredWritableStream() { return Object.create(WritableStream.prototype); }
function TransferredTransformStream() { return Object.create(TransformStream.prototype); }
R.isTransferableStream = value => webReads.has(value) || webWrites.has(value) ||
  isTransformStream(value);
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
const adapterSentinels = new WeakSet();
function adapterError(error) {
  return error?.code === 'ERR_STREAM_PREMATURE_CLOSE' ?
    new R.AbortError(undefined, { cause:error }) : error;
}
function toWebReadable(stream, options, convert = adapterError) {
  if (!stream?._readableState || typeof stream.on !== 'function') throw invalid('streamReadable', 'an stream.Readable. Received ' + R.received(stream));
  checkStreamObject(options, 'options');
  const objectMode = stream.readableObjectMode;
  if (options.type !== undefined && options.type !== 'bytes')
    throw invalidWebValue('options.type', options.type, "must be one of: 'bytes', undefined");
  const highWaterMark = stream.readableHighWaterMark ?? getDefaultHighWaterMark(objectMode);
  const strategy = options.type === 'bytes' ? { highWaterMark } : options.strategy ?? {
    highWaterMark,
    size:objectMode ? () => 1 : value => value.byteLength ?? value.length ?? 1,
  };
  let controller, ended = false;
  function cleanup() {
    ended = true;
    stream.removeListener('error', fail);
    stream.removeListener('end', finish);
    stream.removeListener('data', send);
    stream.removeListener('close', close);
    // Errors can arrive after cancellation or EOF. Share a single passive
    // listener across repeated adaptations of a finished readable.
    if (!adapterSentinels.has(stream)) {
      stream.on('error', noop);
      adapterSentinels.add(stream);
    }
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
    const state = stream._readableState;
    if (stream.errored) fail(stream.errored);
    else if (stream.readableEnded || state.ended && !state.length) finish();
    else fail(prematureClose());
  }
  function send(chunk) {
    if (ended) return;
    controller.enqueue(!objectMode && Buffer.isBuffer(chunk) ? new Uint8Array(chunk) : chunk);
    if (controller.desiredSize <= 0) stream.pause();
  }
  return new webAPI.ReadableStream({
    __proto__:null,
    type:options.type,
    start(c) {
      controller = c;
      if (stream.errored) return fail(stream.errored);
      if (stream.readableEnded) return finish();
      if (stream.closed) return close();
      stream.pause();
      stream.on('data', send);
      stream.on('error', fail);
      stream.on('end', finish);
      stream.on('close', close);
    },
    pull() { if (!ended) stream.resume(); },
    cancel(reason) {
      if (!ended) {
        cleanup();
        destroyStream(stream, reason);
      }
    },
  }, strategy);
}
function requireWebSide(stream, readable, name) {
  if ((readable ? webReads : webWrites).has(stream)) return;
  const type = readable ? 'ReadableStream' : 'WritableStream';
  const subject = name.includes('.') ? 'property' : 'argument';
  throw coded('ERR_INVALID_ARG_TYPE', 'The "' + name + '" ' + subject +
    ' must be an instance of ' + type + '. Received ' + R.received(stream), TypeError);
}
// Demand and teardown belong to a single classic stream. Wrapping each
// direction in a second classic stream would release the outer Duplex
// before the Web reader and writer finish their cancellation steps.
function fromWebSides(readable, writable, options = {}) {
  checkStreamObject(options, 'options');
  const pair = !!(readable && writable);
  const { highWaterMark, objectMode = false, signal } = options;
  const { encoding } = readable ? options : {};
  const { decodeStrings = true } = writable ? options : {};
  if (typeof objectMode !== 'boolean') throw R.invalidArgType('options.objectMode', 'boolean', objectMode);
  if (encoding !== undefined && !Buffer.isEncoding(encoding)) throw invalidWebValue('options.encoding', encoding);
  if (!pair && typeof decodeStrings !== 'boolean')
    throw R.invalidArgType('options.decodeStrings', 'boolean', decodeStrings);
  const writer = writable?.getWriter();
  const reader = readable?.getReader();
  let readingDone = !reader, writingDone = !writer;
  function fail(error) {
    readingDone = writingDone = true;
    stream.destroy(error);
  }
  function dispatch(chunks, done) {
    // One request counts the accepted writes across a corked vector. Call
    // back only after all have settled, preserving the original async scope.
    const frame = R.contextFrame.current();
    const request = {
      pending:0, failed:false, submitting:true,
      resolve() {
        if (!--this.pending && !this.submitting) complete();
      },
      reject(reason) {
        if (!this.rejected) { this.rejected = true; this.reason = reason; }
        this.resolve();
      },
    };
    function complete() {
      const error = request.rejected ? request.reason : request.failure;
      function finish() {
        try { done(error); }
        catch (err) { next(destroyStream, stream, err); }
      }
      if (R.contextFrame.current() === frame && error === undefined) return finish();
      const previous = R.contextFrame.exchange(frame);
      try { Promise.resolve().then(finish); }
      finally { R.contextFrame.set(previous); }
    }
    function submit() {
      for (const { chunk } of chunks) webWriteChunk(writer, chunk, request);
      request.submitting = false;
      if (!request.pending) complete();
    }
    if (webWrites.get(writable).started) submit();
    else writer.ready.then(submit, submit);
  }
  const Ctor = pair ? Duplex : reader ? Readable : Writable;
  const stream = new Ctor({
    highWaterMark, objectMode, encoding, decodeStrings, signal,
    allowHalfOpen:pair && options.allowHalfOpen !== undefined ? options.allowHalfOpen : false,
    read() {
      reader.read().then(({ value, done }) => {
        if (stream.destroyed) return;
        if (done) readingDone = true;
        stream.push(done ? null : value);
      }).catch(fail);
    },
    write(chunk, enc, done) { dispatch([{ chunk }], done); },
    writev(chunks, done) { dispatch(chunks, done); },
    final(done) {
      if (writingDone) return done();
      writer.close().then(() => { writingDone = true; done(); }, done);
    },
    destroy(error, done) {
      const pending = [];
      if (!writingDone) pending.push(pair || error != null ? writer.abort(error) : writer.close());
      if (!readingDone) pending.push(reader.cancel(error));
      if (!pending.length) return done(error);
      // The original destroy reason wins even if the sink rejects abort.
      Promise.all(pending).then(() => done(error), () => done(error));
    },
  });
  reader?.closed.then(() => { readingDone = true; }, fail);
  writer?.closed.then(() => {
    writingDone = true;
    if (!stream.writableEnded) stream.destroy(prematureClose());
  }, fail);
  return stream;
}
Readable.fromWeb = function fromWeb(stream, options) {
  requireWebSide(stream, true, 'readableStream');
  return fromWebSides(stream, null, options);
};
Writable.toWeb = function toWeb(stream) {
  return toWebWritable(stream);
};
function closedWebWritable() {
  const stream = new webAPI.WritableStream();
  stream.close();
  return stream;
}
function toWebWritable(stream, convert = adapterError, codec = false) {
  if (typeof stream?.write !== 'function' || typeof stream.on !== 'function')
    throw invalid('streamWritable', 'an stream.Writable. Received ' + R.received(stream));
  if (stream.destroyed || !isWritable(stream)) return closedWebWritable();
  const strategy = {
    highWaterMark:stream.writableHighWaterMark,
    size:stream.writableObjectMode ? () => 1 : chunk => chunk?.byteLength ?? chunk?.length ?? 1,
  };
  let controller, pending, closing;
  function drain() {
    pending?.resolve();
    pending = null;
  }
  // Observe completion from the moment of adaptation. This also catches
  // external end(), including a finish that races the web close request.
  function ended(reason) {
    stream.removeListener('drain', drain);
    stream.on('error', noop);
    if (reason) {
      const err = convert(reason);
      pending?.reject(err);
      closing?.reject(err);
      controller.error(err);
    } else if (closing) {
      drain();
      closing.resolve();
    } else {
      const error = aborted();
      pending?.reject(error);
      controller.error(error);
    }
    pending = closing = null;
  }
  return new webAPI.WritableStream({
    __proto__:null,
    start(c) {
      controller = c;
      stream.on('drain', drain);
      finishedOnce(stream, ended);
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
        if (stream.writableNeedDrain || !stream.write(chunk)) {
          if (stream.errored) throw stream.errored;
          // A custom Writable can emit drain synchronously inside write.
          if (!stream.writableNeedDrain) return;
          pending = deferred();
          return pending.promise;
        }
      } catch (err) {
        if (codec) stream.destroy(err);
        throw convert(err);
      }
    },
    close() {
      if (stream.writableEnded) return;
      const result = closing = deferred();
      stream.end();
      return result.promise;
    },
    abort(reason) { destroyStream(stream, reason); },
  }, strategy);
}
Writable.fromWeb = function fromWeb(stream, options) {
  requireWebSide(stream, false, 'writableStream');
  return fromWebSides(null, stream, options);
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
Duplex.fromWeb = function fromWeb(pair = {}, options) {
  checkStreamObject(pair, 'pair');
  const { readable, writable } = pair;
  requireWebSide(readable, true, 'pair.readable');
  requireWebSide(writable, false, 'pair.writable');
  return fromWebSides(readable, writable, options);
};
let warnedDuplexType = false;
Duplex.toWeb = function toWeb(stream, options = {}) {
  if (!stream?._readableState || !stream._writableState) throw invalid('duplex', 'an stream.Duplex. Received ' + R.received(stream));
  checkStreamObject(options, 'options');
  const legacy = options.readableType == null && options.type != null;
  if (legacy && !warnedDuplexType) {
    warnedDuplexType = true;
    process.emitWarning("Passing 'options.type' to Duplex.toWeb() is deprecated. " +
      "To specify the ReadableStream type, use 'options.readableType'.",
      'DeprecationWarning', 'DEP0201');
  }
  const type = legacy ? options.type : options.readableType;
  const writable = Writable.toWeb(stream);
  let readable;
  if (stream.destroyed || !stream.readable) {
    readable = new webAPI.ReadableStream({ __proto__:null, type });
    readable.cancel();
  } else {
    readable = Readable.toWeb(stream, { type });
  }
  return { writable, readable };
};
// StreamBase reports read offsets and write disposition via shared binding
// state. Snapshot the fields before an enqueue or callback can re-enter it.
function checkStreamObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw R.invalidArgType(name, 'object', value);
}
function shutdownStreamBase(stream) {
  const req = new R.net.streamWrap.ShutdownWrap();
  const done = deferred();
  req.oncomplete = () => done.resolve();
  if (stream.shutdown(req) === 1) done.resolve();
  return done.promise;
}
function newWritableStreamFromStreamBase(streamBase, strategy) {
  checkStreamObject(streamBase, 'streamBase');
  const { WriteWrap, streamBaseState, kLastWriteWasAsync } = R.net.streamWrap;
  return new WritableStream({
    __proto__:null,
    write(chunk, controller) {
      const req = new WriteWrap();
      const done = deferred();
      req.handle = streamBase;
      req.controller = controller;
      req.promise = done;
      req.oncomplete = status => {
        if (status < 0) {
          const error = R.builtins.util._errnoException(status, 'write', req.error);
          done.reject(error);
          controller.error(error);
        } else done.resolve();
      };
      try {
        const status = streamBase.writeBuffer(req, chunk);
        req.async = !!streamBaseState[kLastWriteWasAsync];
        if (req.async) req.buffer = chunk;
        if (status !== 0) done.reject(R.builtins.util._errnoException(status, 'write', req));
        else if (!req.async) done.resolve();
      } catch (error) { done.reject(error); }
      return done.promise;
    },
    close() { return shutdownStreamBase(streamBase); },
  }, strategy);
}
function newReadableStreamFromStreamBase(streamBase, strategy, options = {}) {
  checkStreamObject(streamBase, 'streamBase');
  checkStreamObject(options, 'options');
  const { ondone = noop } = options;
  if (typeof streamBase.onread === 'function')
    throw coded('ERR_INVALID_STATE', 'Invalid state: StreamBase already has a consumer');
  if (typeof ondone !== 'function') throw R.invalidArgType('options.ondone', 'function', ondone);
  const { streamBaseState, kReadBytesOrError, kArrayBufferOffset } = R.net.streamWrap;
  let controller;
  function stop() {
    if (!R.isJSStream(streamBase) || typeof streamBase.onreadstop === 'function') streamBase.readStop();
  }
  streamBase.onread = buffer => {
    const n = streamBaseState[kReadBytesOrError];
    if (n === 0) return;
    try {
      if (n === -4095) {
        controller.close();
        stop();
        try { ondone(); } catch (error) { controller.error(error); }
      } else {
        const bytes = new Uint8Array(buffer, streamBaseState[kArrayBufferOffset], n);
        controller.enqueue(bytes);
        if (controller.desiredSize <= 0) stop();
      }
    } catch (error) {
      controller.error(error);
      stop();
    }
  };
  return new ReadableStream({
    __proto__:null,
    start(c) { controller = c; },
    pull() {
      if (!R.isJSStream(streamBase) || typeof streamBase.onreadstart === 'function') streamBase.readStart();
    },
    cancel() {
      ondone();
      return shutdownStreamBase(streamBase);
    },
  }, strategy);
}
R.exposeWebStreams = () => {
  R.builtins['internal/webstreams/util'] ??= {
    kState:webState, Queue,
    isPromisePending(value) {
      return R.builtins.util.types.isPromise(value) && H.promiseState(value) === 'pending';
    },
  };
  R.builtins['internal/streams/end-of-stream'] ??= {
    eos:finished, finished:promises.finished, kEosNodeSynchronousCallback,
  };
  R.builtins['internal/streams/add-abort-signal'] ??= { addAbortSignal, addAbortSignalNoValidate };
  R.builtins['internal/webstreams/adapters'] ??= {
    newReadableStreamFromStreamBase, newWritableStreamFromStreamBase,
    newReadableStreamFromStreamReadable:Readable.toWeb,
    newWritableStreamFromStreamWritable:Writable.toWeb,
    newReadableWritablePairFromDuplex:Duplex.toWeb,
    newStreamReadableFromReadableStream:Readable.fromWeb,
    newStreamWritableFromWritableStream:Writable.fromWeb,
    newStreamDuplexFromReadableWritablePair:Duplex.fromWeb,
  };
  R.builtins['internal/worker/js_transferable'] ??= {
    kTransfer, kTransferList, kDeserialize, kClone, markTransferMode, structuredClone,
  };
  R.builtins['internal/webstreams/readablestream'] ??= {
    ReadableStream, ReadableStreamDefaultReader, ReadableStreamBYOBReader, ReadableStreamBYOBRequest,
    ReadableStreamDefaultController, ReadableByteStreamController, TransferredReadableStream,
    isReadableStream:value => webReads.has(value),
    isReadableByteStreamController:value => {
      const rs = webControllers.get(value);
      return rs?.bytes === true && rs.controller === value;
    },
    readableStreamDefaultControllerCanCloseOrEnqueue:canEnqueue,
    readableStreamDefaultControllerEnqueue:internalEnqueue,
    readableByteStreamControllerEnqueue:internalEnqueue,
    readableByteStreamControllerClose:internalClose,
    readableByteStreamControllerRespond:internalRespond,
    readableByteStreamControllerConvertPullIntoDescriptor:convertPullInto,
    readableStreamReaderGenericRelease(reader) { releaseReader(reader, !!webReader.get(reader)?.byob); },
    readableStreamTee:webTee,
    readableStreamPipeTo(source, destination, preventClose, preventAbort, preventCancel, signal) {
      return pipeWeb(source, destination, { preventClose, preventAbort, preventCancel, signal });
    },
  };
  R.builtins['internal/webstreams/transformstream'] ??= {
    TransformStream, TransformStreamDefaultController, TransferredTransformStream, isTransformStream,
  };
  R.builtins['internal/webstreams/writablestream'] ??= {
    TransferredWritableStream, isWritableStream:value => webWrites.has(value),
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
const composeStreams = compose;
Readable.prototype.compose = function compose(stream, options) {
  const result = composeStreams(this, stream);
  if (options?.signal) addAbortSignal(options.signal, result);
  return result;
};

function checkOptions(options) {
  if (options == null) return;
  checkStreamObject(options, 'options');
  if (options.signal != null) validateStreamSignal(options.signal);
}
function validateMapper(fn, options) {
  if (typeof fn !== 'function') throw R.invalidArgType('fn', 'function', fn);
  checkOptions(options);
  const concurrency = options?.concurrency == null ? 1 : Math.floor(options.concurrency);
  const high = options?.highWaterMark == null ? concurrency - 1 : Math.floor(options.highWaterMark);
  integerInRange(concurrency, 'options.concurrency', 1);
  integerInRange(high, 'options.highWaterMark', 0);
  return { concurrency, high, signal:options?.signal };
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
  const limit = Number(number);
  if (limit < 0) {
    const value = R.builtins.util.inspect(limit, { numericSeparator:Math.abs(limit) > 0xffffffff });
    throw coded('ERR_OUT_OF_RANGE',
      'The value of "number" is out of range. It must be >= 0. Received ' + value, RangeError);
  }
  // A fractional limit is reached on the next whole chunk. Even take(0)
  // enters the iterator, so a non-empty source is closed on early return.
  let remaining = Math.ceil(limit) || 0;
  return Readable.from((async function* () {
    if (options?.signal?.aborted) throw aborted();
    for await (const value of source) {
      if (options?.signal?.aborted) throw aborted();
      if (take) {
        if (remaining > 0) yield value;
        if (--remaining <= 0) return;
      } else if (remaining > 0) remaining--;
      else yield value;
    }
  })());
}
// Operator methods are ordinary, non-enumerable functions even when the
// implementation is asynchronous. Reject construction synchronously and
// preserve omitted arguments (reduce distinguishes an absent initial value).
function defineReadableOperators(methods) {
  for (const [name, method] of Object.entries(methods)) {
    function operator(...args) {
      if (new.target) illegalConstructor();
      return Reflect.apply(method, this, args);
    }
    Object.defineProperties(operator, {
      name:{ value:name },
      length:{ value:method.length },
    });
    Object.defineProperty(Readable.prototype, name, {
      value:operator, writable:true, configurable:true,
    });
  }
}
defineReadableOperators({
  map(fn, options) { return mappedStream(this, fn, options); },
  filter(fn, options) {
    const config = validateMapper(fn, options);
    const filter = async (value, context) => await fn(value, context) ? value : omitItem;
    return Readable.from(mapped(this, filter, config));
  },
  flatMap(fn, options) {
    const output = mappedStream(this, fn, options);
    return Readable.from((async function* () {
      for await (const values of output) yield* values;
    })());
  },
  drop(n, options = undefined) { return takeDrop(this, n, options, false); },
  take(n, options = undefined) { return takeDrop(this, n, options, true); },
  async some(fn, options = undefined) {
    for await (const value of mapped(this, fn, validateMapper(fn, options))) if (value) return true;
    return false;
  },
  async every(fn, options = undefined) {
    for await (const value of mapped(this, fn, validateMapper(fn, options))) if (!value) return false;
    return true;
  },
  async find(fn, options) {
    const filter = async (value, context) => await fn(value, context) ? value : omitItem;
    for await (const value of mapped(this, filter, validateMapper(fn, options))) return value;
  },
  async forEach(fn, options) {
    const config = validateMapper(fn, options);
    const apply = async (value, context) => { await fn(value, context); return omitItem; };
    for await (const _ of mapped(this, apply, config)) {}
  },
  async reduce(fn, initial, options) {
    if (typeof fn !== 'function') throw R.invalidArgType('reducer', 'function', fn);
    checkOptions(options);
    let set = arguments.length > 1;
    let state = initial;
    if (options?.signal?.aborted) {
      const error = aborted(options.signal);
      await new Promise(resolve => {
        finishedOnce(this, resolve);
        this.destroy(error);
      });
      throw error;
    }
    const stop = new AbortController();
    const signal = stop.signal;
    const cancel = options?.signal && EventEmitter.addAbortListener(options.signal, () => stop.abort());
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
  async toArray(options) {
    checkOptions(options);
    const items = [];
    for await (const value of this) {
      if (options?.signal?.aborted) throw aborted(options.signal);
      items.push(value);
    }
    return items;
  },
});
