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
const coded = (code, text, Kind = Error) => Object.assign(new Kind(text), { code });
const invalid = (name, type) =>
  coded('ERR_INVALID_ARG_TYPE', 'The "' + name + '" argument must be ' + type, TypeError);
const destroyedError = operation =>
  coded('ERR_STREAM_DESTROYED', 'Cannot call ' + operation + ' after a stream was destroyed');
const prematureClose = () => coded('ERR_STREAM_PREMATURE_CLOSE', 'Premature close');
const notImplemented = method =>
  coded('ERR_METHOD_NOT_IMPLEMENTED', 'The ' + method + '() method is not implemented');
const multipleCallback = () => coded('ERR_MULTIPLE_CALLBACK', 'Callback called multiple times');
const disposal = Symbol.dispose || Symbol.for('nodejs.dispose');
const asyncDispose = Symbol.asyncDispose || Symbol.for('nodejs.asyncDispose');
const connection = Symbol('stream.connection');
const abortCleanup = Symbol('stream.abortCleanup');
const constructing = Symbol('stream.constructing');
const pendingDestroy = Symbol('stream.destroy');
const onDispose = Symbol('stream.dispose');
const onEndCallbacks = Symbol('stream.endCallbacks');
const drainTransform = Symbol('stream.drainTransform');
const byteView = view => Buffer.isBuffer(view)
  ? view : Buffer.from(view.buffer, view.byteOffset, view.byteLength);

let objectMark = 16, byteMark = 64 * 1024;
function getDefaultHighWaterMark(objectMode) { return objectMode ? objectMark : byteMark; }
function validateMark(mark) {
  if (!Number.isSafeInteger(mark) || mark < 0) {
    throw coded('ERR_INVALID_ARG_VALUE', 'The property highWaterMark must be a non-negative integer', TypeError);
  }
  return mark;
}
function setDefaultHighWaterMark(objectMode, mark) {
  if (objectMode) objectMark = validateMark(mark);
  else byteMark = validateMark(mark);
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

function initState(state, options, side, duplex) {
  state.objectMode = !!(options.objectMode || (duplex && options[side + 'ObjectMode']));
  const mark = options.highWaterMark ?? (duplex ? options[side + 'HighWaterMark'] : undefined);
  const high = mark == null ? getDefaultHighWaterMark(state.objectMode) : validateMark(mark);
  state.constructed = true;
  state.emitClose = options.emitClose !== false;
  state.autoDestroy = options.autoDestroy !== false;
  state.destroyed = state.closed = state.closeEmitted = state.errorEmitted = false;
  state.errored = null;
  state.defaultEncoding = options.defaultEncoding ?? 'utf8';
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
            else stream.read(0);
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
  markError(stream, err);
  eachSide(stream, state => { state.errorEmitted = true; });
  stream.emit('error', err);
}
function errorOrDestroy(stream, err) {
  if (stream.destroyed) return;
  if (stream._readableState?.autoDestroy || stream._writableState?.autoDestroy) {
    stream.destroy(err);
  } else {
    markError(stream, err);
    next(emitError, stream, err);
  }
}
function afterSideEnd(stream) {
  const rs = stream._readableState, ws = stream._writableState;
  if (core.shouldDestroy(rs, ws)) stream.destroy();
  else if ((!rs || rs.endEmitted) && (!ws || ws.finished)) stream[abortCleanup]?.();
}

function destroy(err, callback) {
  if (this.destroyed) {
    if (callback) callback();
    return this;
  }
  markError(this, err);
  eachSide(this, state => { state.destroyed = true; });
  this[abortCleanup]?.();
  const ws = this._writableState;
  if (ws) {
    const pending = ws.queue.cancel();
    if (pending.length || this[onEndCallbacks].length) {
      next(() => {
        for (const request of pending) request.callback(err || destroyedError('write'));
        callEndCallbacks(this, err || destroyedError('end'));
      });
    }
  }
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

function ReadableState(options, stream, duplex) {
  const high = initState(this, options, 'readable', duplex);
  this.queue = core.readQueue(this.objectMode, high);
  this.ended = this.endEmitted = options.readable === false;
  this.reading = this.readingMore = this.dataEmitted = false;
  this.needReadable = this.emittedReadable = this.readableListening = false;
  this.resumeScheduled = this.paused = this.endScheduled = false;
  this.flowing = null;
  this.decoder = this.encoding = null;
  this.pipes = [];
  this.awaitDrainWriters = null;
  this[connection] = [];
}
getters(ReadableState.prototype, {
  highWaterMark() { return this.queue.high(); },
  length() { return this.queue.length(); },
  buffer() { return this.queue.contents(); },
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

function signalReadable(stream) {
  const rs = stream._readableState;
  if (rs.emittedReadable || rs.endEmitted || rs.destroyed) return;
  rs.emittedReadable = true;
  rs.needReadable = false;
  next(() => {
    if (!rs.destroyed && !rs.errored && (rs.length || rs.ended)) stream.emit('readable');
    rs.emittedReadable = false;
    if (rs.flowing) flow(stream);
  });
}
function endReadable(stream) {
  const rs = stream._readableState;
  if (rs.endScheduled || rs.endEmitted || !rs.ended || rs.length) return;
  rs.endScheduled = true;
  next(() => {
    rs.endScheduled = false;
    if (!core.claimEnd(rs)) return;
    stream.emit('end');
    if (stream._writableState && !stream.allowHalfOpen && !stream.writableEnded) {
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
    while (rs.flowing && !rs.destroyed && stream.read() !== null) {
      // read() emits data; a listener may pause or destroy synchronously.
    }
  } finally { rs.inFlow = false; }
}

function append(stream, input, encoding, front) {
  const rs = stream._readableState;
  const action = core.pushAction(rs, front, input === null);
  switch (action) {
    case 'ignore': return false;
    case 'end': {
      if (rs.decoder) {
        const tail = rs.decoder.end();
        if (tail) rs.queue.put(tail, false);
      }
      if (rs.readableListening) signalReadable(stream);
      if (!rs.sync && rs.flowing) flow(stream);
      return false;
    }
    case 'ERR_STREAM_UNSHIFT_AFTER_END_EVENT':
    case 'ERR_STREAM_PUSH_AFTER_EOF':
      errorOrDestroy(stream, coded(action, front ? 'stream.unshift() after end event' : 'stream.push() after EOF'));
      return false;
  }
  let chunk = input;
  if (!rs.objectMode) {
    if (chunk === undefined) return rs.length < rs.highWaterMark;
    if (typeof chunk === 'string') {
      const enc = encoding || rs.defaultEncoding;
      if (!rs.decoder || enc !== rs.encoding) chunk = Buffer.from(chunk, enc);
    } else if (ArrayBuffer.isView(chunk)) {
      chunk = byteView(chunk);
    } else {
      errorOrDestroy(stream, invalid('chunk', 'a string, Buffer, TypedArray or DataView'));
      return false;
    }
    if (rs.decoder && typeof chunk !== 'string') chunk = rs.decoder.write(chunk);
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
    if (rs.needReadable || rs.readableListening) signalReadable(stream);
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
    const decoded = typeof contents === 'string' ? contents : decoder.write(contents);
    if (decoded.length) rs.queue.put(decoded, false);
  }
  rs.decoder = decoder;
  rs.encoding = decoder.encoding;
  return this;
};
Readable.prototype._read = function _read() {
  errorOrDestroy(this, notImplemented('_read'));
};
Readable.prototype.read = function read(n) {
  const rs = this._readableState;
  if (!rs || rs.destroyed || rs.errored || rs.endEmitted) return null;
  const size = Number.parseInt(n, 10);
  if (size > 0x40000000) throw coded('ERR_OUT_OF_RANGE', 'The requested read size is too large', RangeError);
  const want = Number.isNaN(size) ? -1 : Math.max(0, size);
  if (want !== 0) rs.emittedReadable = false;
  // Byte streams retain their original chunk boundaries on read() in Node 26.
  // Decoded text, unless flowing, is returned as one string.
  const chunkwise = !rs.decoder || !!rs.flowing;
  const demand = rs.queue.pull(want, chunkwise);
  if (core.beginRead(rs, demand)) {
    rs.sync = true;
    try { this._read(rs.highWaterMark); }
    catch (err) { errorOrDestroy(this, err); }
    finally { rs.sync = false; }
  }
  const chunk = rs.queue.take(want, rs.ended, chunkwise);
  if (chunk === null && !rs.ended) rs.needReadable = rs.length < rs.highWaterMark;
  if (rs.length === 0) {
    if (rs.ended) endReadable(this);
    else rs.needReadable = true;
  }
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
        rs.resumeScheduled = false;
        // A queued resume notification precedes a later error/close. read()
        // itself refuses work when destruction has already begun.
        if (!rs.reading) this.read(0);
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
  if (!rs || rs.endEmitted) return this;
  if (name === 'data') {
    if (rs.flowing !== false) this.resume();
  } else if (name === 'readable' && !rs.readableListening) {
    rs.readableListening = true;
    rs.needReadable = true;
    rs.flowing = false;
    if (rs.length || rs.ended) signalReadable(this);
    else next(() => this.read(0));
  }
  return this;
};
function refreshListening(stream) {
  const rs = stream._readableState;
  if (!rs || !rs.readableListening || stream.listenerCount('readable')) return;
  rs.readableListening = false;
  if (stream.listenerCount('data') && !rs.paused) stream.resume();
}
Readable.prototype.removeListener = Readable.prototype.off = function removeListener(name, fn) {
  EventEmitter.prototype.removeListener.call(this, name, fn);
  if (name === 'readable') next(refreshListening, this);
  return this;
};
Readable.prototype.removeAllListeners = function removeAllListeners(...args) {
  EventEmitter.prototype.removeAllListeners.apply(this, args);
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
      return !!rs && rs.readable !== false && !rs.destroyed && !rs.errored && !rs.endEmitted;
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
function connect(source, destination, options, legacy) {
  const rs = legacy ? null : source._readableState;
  const end = options?.end !== false && destination !== process.stdout && destination !== process.stderr;
  const link = { destination, blocked: false, active: true, detach };
  if (rs) {
    rs.pipes.push(destination);
    rs[connection].push(link);
  }
  function canResume() {
    return !rs || rs[connection].length && !rs[connection].some(other => other.blocked);
  }
  function data(chunk) {
    if (legacy && !destination.writable) return;
    if (destination.write(chunk) === false && link.active) {
      link.blocked = true;
      source.pause?.();
    }
  }
  function drain() {
    if (!link.blocked) return;
    link.blocked = false;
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
      detach(false);
    }
  }
  function onerror(err) {
    detach();
    if (!this.listenerCount('error')) {
      if (!legacy && (this._readableState || this._writableState)) errorOrDestroy(this, err);
      else throw err;
    }
  }
  function detach(notify = true) {
    if (!link.active) return;
    link.active = false;
    source.removeListener('data', data);
    source.removeListener('end', finishSource);
    source.removeListener('close', closeSource);
    if (legacy) source.removeListener('error', onerror);
    destination.removeListener('drain', drain);
    destination.removeListener('error', onerror);
    destination.removeListener('finish', detach);
    destination.removeListener('close', detach);
    destination.removeListener('unpipe', unpipe);
    if (rs) {
      const index = rs[connection].indexOf(link);
      rs[connection].splice(index, 1);
      rs.pipes.splice(index, 1);
      if (!rs.pipes.length) source.pause();
      else if (link.blocked && canResume()) source.resume();
      if (notify) destination.emit('unpipe', source, { hasUnpiped: false });
    }
  }
  source.on('data', data);
  if (rs?.endEmitted) next(finishSource);
  else source.once('end', finishSource);
  if (legacy) {
    source.once('close', closeSource);
    source.on('error', onerror);
  }
  destination.on('drain', drain);
  if (typeof destination.prependListener === 'function') destination.prependListener('error', onerror);
  else destination.on('error', onerror);
  destination.once('finish', detach);
  destination.once('close', detach);
  destination.on('unpipe', unpipe);
  destination.emit('pipe', source);
  if (rs && !rs.flowing) source.resume();
  return destination;
}
Stream.prototype.pipe = function pipe(target, options) { return connect(this, target, options, true); };
Readable.prototype.pipe = function pipe(target, options) { return connect(this, target, options, false); };
Readable.prototype.unpipe = function unpipe(target) {
  const links = this._readableState[connection];
  if (target) links.find(link => link.destination === target)?.detach();
  else for (const link of links.slice()) link.detach();
  return this;
};
Readable.prototype.wrap = function wrap(source) {
  source.on('data', chunk => { if (!this.push(chunk)) source.pause?.(); });
  source.on('end', () => this.push(null));
  source.on('error', err => this.destroy(err));
  source.on('close', () => { if (!this._readableState.ended) this.destroy(); });
  this._read = () => source.resume?.();
  return this;
};
Readable.wrap = function wrap(source, options) {
  return new Readable({ objectMode: source.readableObjectMode ?? true, ...options }).wrap(source);
};

function WritableState(options, stream, duplex) {
  this.highWaterMark = initState(this, options, 'writable', duplex);
  this.queue = core.writeQueue(this.highWaterMark);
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
  buffered() { return this.queue.contents(); },
  bufferedRequestCount() { return this.queue.queued(); },
});
WritableState.prototype.getBuffer = function getBuffer() { return this.queue.contents(); };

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
  errorOrDestroy(this, coded('ERR_STREAM_CANNOT_PIPE', 'Cannot pipe, not readable'));
};
Writable.prototype.cork = function cork() { this._writableState.corked++; };
Writable.prototype.uncork = function uncork() {
  const ws = this._writableState;
  if (ws.corked > 0 && --ws.corked === 0) flushWrites(this);
};
Writable.prototype.setDefaultEncoding = function setDefaultEncoding(enc) {
  if (!Buffer.isEncoding(enc)) throw coded('ERR_UNKNOWN_ENCODING', 'Unknown encoding: ' + enc, TypeError);
  this._writableState.defaultEncoding = enc.toLowerCase();
  return this;
};

function callEndCallbacks(stream, error) {
  for (const fn of stream[onEndCallbacks].splice(0)) fn(error);
}
function finishMaybe(stream) {
  const ws = stream._writableState;
  switch (core.beginFinish(ws)) {
    case 'final': {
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
    case 'finish':
      next(() => {
        if (ws.destroyed || ws.errored || ws.finished) return;
        ws.finished = true;
        callEndCallbacks(stream);
        stream.emit('finish');
        afterSideEnd(stream);
      });
      break;
  }
}

function afterWrite(stream, requests, error) {
  const ws = stream._writableState;
  if (!error && !ws.ending && !ws.destroyed && ws.queue.drain()) stream.emit('drain');
  for (const request of requests) {
    ws.pendingcb--;
    request.callback(error);
  }
  if (error) {
    for (const pending of ws.queue.cancel()) {
      ws.pendingcb--;
      pending.callback(error);
    }
    callEndCallbacks(stream, error);
    errorOrDestroy(stream, error);
  } else finishMaybe(stream);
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
        if (ws.sync) next(afterWrite, stream, requests, err);
        else afterWrite(stream, requests, err);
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
  encoding = encoding || ws.defaultEncoding;
  if (!ws.objectMode) {
    if (typeof chunk === 'string') {
      if (!Buffer.isEncoding(encoding)) throw coded('ERR_UNKNOWN_ENCODING', 'Unknown encoding: ' + encoding, TypeError);
      if (ws.decodeStrings) {
        chunk = Buffer.from(chunk, encoding);
        encoding = 'buffer';
      }
    } else if (ArrayBuffer.isView(chunk)) {
      chunk = byteView(chunk);
      encoding = 'buffer';
    } else throw invalid('chunk', 'a string, Buffer, TypedArray or DataView');
  }
  if (ws.ending || ws.destroyed || ws.errored) {
    const error = ws.ending ? coded('ERR_STREAM_WRITE_AFTER_END', 'write after end') :
      ws.errored || destroyedError('write');
    next(callback, error);
    errorOrDestroy(this, error);
    return false;
  }
  ws.pendingcb++;
  ws.queue.put({ chunk, encoding, callback, length: ws.objectMode ? 1 : chunk.length });
  flushWrites(this);
  return ws.queue.accept() && !ws.destroyed && !ws.errored;
};

Writable.prototype.end = function end(chunk, encoding, callback) {
  const ws = this._writableState;
  if (typeof chunk === 'function') { callback = chunk; chunk = undefined; }
  if (typeof encoding === 'function') { callback = encoding; encoding = undefined; }
  if (chunk !== null && chunk !== undefined) this.write(chunk, encoding);
  if (typeof callback === 'function') {
    if (ws.finished) next(callback, coded('ERR_STREAM_ALREADY_FINISHED', 'Cannot call end after a stream was finished'));
    else if (ws.destroyed) next(callback, destroyedError('end'));
    else this[onEndCallbacks].push(callback);
  }
  if (ws.corked) { ws.corked = 1; this.uncork(); }
  if (!ws.ending && !ws.destroyed) {
    ws.ending = ws.ended = true;
    finishMaybe(this);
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
    return !!ws && ws.writable !== false && !ws.destroyed && !ws.errored && !ws.ending;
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
  if (this._final !== Transform.prototype._final) {
    const userFinal = this._final;
    this._final = function (done) {
      userFinal.call(this, err => {
        if (err) done(err);
        else Transform.prototype._final.call(this, done);
      });
    };
  }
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
    if (rs.ended || rs.length === before || rs.length < rs.highWaterMark) done();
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
  const abort = () => {
    const error = coded('ABORT_ERR', 'The operation was aborted');
    error.name = 'AbortError';
    error.cause = signal.reason;
    if (typeof stream.destroy === 'function') stream.destroy(error);
    else if (typeof stream.cancel === 'function') stream.cancel(error);
    else if (typeof stream.abort === 'function') stream.abort(error);
    else throw invalid('stream', 'a stream');
  };
  if (signal.aborted) abort();
  else {
    const listener = EventEmitter.addAbortListener(signal, abort);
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
  if (stream?.destroy) stream.destroy(err);
  else if (stream?.abort) stream.abort();
  else if (stream?.close) stream.close();
  else throw invalid('stream', 'a stream');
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
  if (typeof iterable === 'string' || Buffer.isBuffer(iterable)) {
    let sent = false;
    return new Readable({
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
  const iterator = iterable?.[Symbol.asyncIterator]?.() || iterable?.[Symbol.iterator]?.();
  if (!iterator) throw invalid('iterable', 'an Iterable or AsyncIterable');
  let pumping = false, finished = false;
  const stream = new Readable({
    objectMode: true, highWaterMark: 1, ...options,
    read() { if (!pumping && !finished) pump(); },
    destroy(err, done) {
      if (finished) return done(err);
      finished = true;
      (async () => {
        if (err && iterator.throw) {
          const result = await iterator.throw(err);
          if (result.done) return;
        }
        await iterator.return?.();
      })().then(() => done(err), reason => done(reason || err));
    },
  });
  function send(value) {
    if (value === null) throw coded('ERR_STREAM_NULL_VALUES', 'May not write null values to stream', TypeError);
    if (finished || stream.destroyed || !stream.push(value)) {
      pumping = false;
      return false;
    }
    return true;
  }
  function accept(item) {
    if (item.done) {
      finished = true;
      stream.push(null);
      return false;
    }
    if (item.value?.then) {
      Promise.resolve(item.value).then(value => { if (send(value)) pump(); }).catch(err => stream.destroy(err));
      return false;
    }
    return send(item.value);
  }
  function pump() {
    pumping = true;
    try {
      while (!finished && !stream.destroyed) {
        const item = iterator.next();
        if (item?.then) {
          Promise.resolve(item).then(result => { if (accept(result)) pump(); }).catch(err => stream.destroy(err));
          break;
        }
        if (!accept(item)) break;
      }
    } catch (err) { stream.destroy(err); }
  }
  return stream;
};

Readable.prototype.iterator = function iterator(options = {}) {
  const stream = this;
  const it = (async function* () {
    let wake, failure, ended = stream.readableEnded;
    const changed = () => { if (wake) { const resolve = wake; wake = undefined; resolve(); } };
    const finish = () => { ended = true; changed(); };
    const fail = err => { failure = err; changed(); };
    const close = () => { if (!ended && !failure) fail(stream.errored || prematureClose()); };
    stream.on('readable', changed);
    stream.on('end', finish);
    stream.on('error', fail);
    stream.on('close', close);
    try {
      while (!ended) {
        if (failure) throw failure;
        const chunk = stream.read();
        if (chunk !== null) yield chunk;
        else if (!ended && !failure) {
          if (stream.closed) throw stream.errored || prematureClose();
          await new Promise(resolve => { wake = resolve; });
        }
      }
    } finally {
      stream.removeListener('readable', changed);
      stream.removeListener('end', finish);
      stream.removeListener('error', fail);
      stream.removeListener('close', close);
      if (!ended && options.destroyOnReturn !== false && !stream.destroyed) stream.destroy();
    }
  })();
  it.stream = stream;
  return it;
};
Readable.prototype[Symbol.asyncIterator] = function () { return this.iterator(); };

function finished(stream, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  options = options || {};
  if (typeof callback !== 'function') throw invalid('callback', 'a function');
  if (!stream || typeof stream.on !== 'function') {
    if (stream && (typeof stream.getReader === 'function' || typeof stream.getWriter === 'function')) {
      const lock = stream.getReader ? stream.getReader() : stream.getWriter();
      let active = true;
      const done = err => { lock.releaseLock(); if (active) callback(err); };
      lock.closed.then(() => done(), done);
      return () => { active = false; };
    }
    throw invalid('stream', 'a stream');
  }
  const rs = stream._readableState, ws = stream._writableState;
  let wantRead = options.readable ?? !!(rs || stream.readable);
  let wantWrite = options.writable ?? !!(ws || stream.writable);
  let completed = false;
  const waitForClose = !!((rs?.autoDestroy && rs.emitClose || ws?.autoDestroy && ws.emitClose) &&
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
  const error = coded('ABORT_ERR', 'The operation was aborted');
  error.name = 'AbortError';
  if (signal) error.cause = signal.reason;
  return error;
}
function asReadable(value) {
  if (typeof value?.pipe === 'function') return value;
  if (typeof value?.getReader === 'function') return Readable.fromWeb(value);
  if (value?.readable && value?.writable) return Duplex.from(value);
  return Readable.from(value);
}

function runPipeline(stages, options, callback) {
  if (stages.length === 1 && Array.isArray(stages[0])) stages = stages[0];
  if (stages.length < 2) throw coded('ERR_MISSING_ARGS', 'At least two streams are required', TypeError);
  const controller = new AbortController();
  const context = { signal: controller.signal };
  const owned = [];
  let stopped = false, pending = 0, result, abortListener;
  function finish(err) {
    if (stopped) return;
    if (!err && --pending !== 0) return;
    stopped = true;
    abortListener?.[disposal]();
    controller.abort(err);
    if (err) {
      for (const stream of owned) {
        if (!stream.destroyed && typeof stream.destroy === 'function') stream.destroy(err);
      }
    }
    next(callback, err, result);
  }
  function watch(stream, readable, writable) {
    owned.push(stream);
    pending++;
    finished(stream, { readable, writable }, finish);
  }
  const first = stages[0];
  let previous = asReadable(typeof first === 'function' ? first(context) : first);
  watch(previous, true, false);
  for (let i = 1; i < stages.length; i++) {
    const stage = stages[i], last = i === stages.length - 1;
    if (typeof stage === 'function') {
      const output = stage(previous, context);
      if (output?.then && last) {
        const final = new PassThrough({ objectMode: true });
        pending++;
        Promise.resolve(output).then(value => {
          result = value;
          if (options.end !== false) final.end(value);
          finish();
        }, finish);
        previous = final;
      } else {
        previous = asReadable(output);
        watch(previous, true, false);
      }
      continue;
    }
    let destination = stage;
    if (typeof stage?.getWriter === 'function') destination = Writable.fromWeb(stage);
    else if (typeof stage?.write !== 'function') destination = Duplex.from(stage);
    const end = !last || options.end !== false;
    if (end) watch(destination, !last, true);
    else {
      owned.push(destination);
      destination.on('error', finish);
    }
    previous.pipe(destination, { end });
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
}
function byteResult(item) {
  if (item.ctor === DataView) return new DataView(item.view.buffer, item.view.byteOffset, item.filled);
  return new item.ctor(item.view.buffer, item.view.byteOffset, item.filled / item.unit);
}
function webReadDrain(rs) {
  while (rs.reads.length && rs.queue.count()) {
    const item = rs.reads[0];
    if (item.view) {
      while (rs.queue.count() && item.filled < item.view.length) {
        const chunk = rs.queue.take(item.view.length - item.filled);
        item.view.set(chunk, item.filled);
        item.filled += chunk.length;
      }
      if (item.filled < item.min || item.filled % item.unit) break;
      item.resolve({ value: byteResult(item), done: false });
    } else item.resolve({ value: rs.queue.take(0), done: false });
    rs.reads.shift();
    rs.request = null;
  }
  if (rs.closing && !rs.queue.count() && rs.phase === 'open') {
    if (rs.reads[0]?.filled % rs.reads[0]?.unit) {
      webReadError(rs, invalidState('Partial typed-array element'));
      return;
    }
    rs.phase = 'closed';
    rs.request = null;
    for (const pending of rs.reads.splice(0)) {
      pending.resolve({ value: pending.view ? byteResult(pending) : undefined, done: !pending.filled });
    }
    rs.reader?.closed.resolve();
  }
  webPull(rs);
}
function webReadClose(rs) {
  if (rs.phase !== 'open' || rs.closing) throw invalidState('Controller is already closed');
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
    if (n === 0 && !rs.closing) throw invalidState('Expected at least one byte');
    item.filled += n;
    rs.request = null;
    if (item.filled >= item.min && item.filled % item.unit === 0) {
      rs.reads.shift();
      item.resolve({ value: byteResult(item), done: false });
    }
    webReadDrain(rs);
  }
  respondWithNewView(view) {
    const dest = this.view;
    if (!dest || !ArrayBuffer.isView(view) || view.byteLength > dest.byteLength) {
      throw invalidState('Invalid BYOB view');
    }
    dest.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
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
    if (!ArrayBuffer.isView(view) || !view.byteLength) return Promise.reject(invalid('view', 'a nonempty view'));
    const unit = view.BYTES_PER_ELEMENT || 1;
    const min = options?.min ?? 1;
    if (!Number.isInteger(min) || min < 1 || min * unit > view.byteLength) {
      return Promise.reject(coded('ERR_OUT_OF_RANGE', 'Invalid min', RangeError));
    }
    const ctor = view.constructor;
    try { Object.assign(item, { view: moveBytes(view), ctor, unit, filled:0, min: min * unit }); }
    catch (err) { return Promise.reject(err); }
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

function webTee(stream) {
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
        const second = bytes ? value.slice() : value;
        if (!canceled[0]) controllers[0].enqueue(value);
        if (!canceled[1]) controllers[1].enqueue(second);
      }
    } catch (err) {
      ended = true;
      controllers.forEach((c,i) => { if (!canceled[i]) c.error(err); });
      bothDone.resolve();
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
  const reader = source.getReader(), writer = destination.getWriter();
  let abort, abortListener, fromSource = false;
  if (options.signal) {
    abort = deferred(true);
    abortListener = EventEmitter.addAbortListener(options.signal, () => abort.reject(options.signal.reason));
  }
  const wait = promise => abort ? Promise.race([promise, abort.promise]) : promise;
  try {
    for (;;) {
      fromSource = false;
      await wait(writer.ready);
      fromSource = true;
      const item = await wait(reader.read());
      fromSource = false;
      if (item.done) break;
      await wait(writer.write(item.value));
    }
    if (!options.preventClose) await wait(writer.close());
  } catch (err) {
    if (!options.preventAbort && (fromSource || options.signal?.aborted)) await writer.abort(err).catch(noop);
    if (!options.preventCancel && (!fromSource || options.signal?.aborted)) await reader.cancel(err).catch(noop);
    throw err;
  } finally {
    abortListener?.[disposal]();
    reader.releaseLock();
    writer.releaseLock();
  }
}

class ReadableStream {
  constructor(source = {}, strategy = {}) {
    const bytes = source.type === 'bytes';
    if (source.type !== undefined && !bytes) throw coded('ERR_INVALID_ARG_VALUE', 'Invalid stream type', RangeError);
    if (bytes && strategy.size != null) throw coded('ERR_INVALID_ARG_VALUE', 'Unexpected size for byte stream', RangeError);
    const rs = {
      source, strategy, bytes, phase:'open', reads:[], disturbed:false, reader:null,
      queue: core.webQueue(webHigh(strategy, bytes ? 0 : 1)),
    };
    webReads.set(this, rs);
    const Controller = bytes ? ReadableByteStreamController : ReadableStreamDefaultController;
    rs.controller = new Controller(webToken, rs);
    const start = source.start?.(rs.controller);
    Promise.resolve(start).then(() => { rs.started = true; webPull(rs); }, err => webReadError(rs, err));
  }
  static from(iterable) {
    const iterator = iterable?.[Symbol.asyncIterator]?.() || iterable?.[Symbol.iterator]?.();
    if (!iterator) throw invalid('iterable', 'an iterable');
    return new ReadableStream({
      async pull(controller) {
        const item = await iterator.next();
        if (item.done) controller.close();
        else controller.enqueue(await item.value);
      },
      async cancel(reason) { await iterator.return?.(reason); },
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
    ws.writer.closed.reject(reason);
    if (!ws.writer.blocked) ws.writer.ready = deferred(true);
    ws.writer.ready.reject(reason);
  }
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
  const current = ws.previous.then(async () => {
    if (ws.phase === 'errored') throw ws.error;
    try { await operation(); }
    catch (err) { webWriteError(ws, err); throw err; }
  });
  ws.previous = current.catch(noop);
  return current;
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
  });
}
async function webAbort(ws, reason) {
  if (ws.phase === 'closed' || ws.phase === 'errored') return;
  ws.abort.abort(reason);
  webWriteError(ws, reason);
  await ws.previous;
  await ws.sink.abort?.(reason);
}
class WritableStreamDefaultController {
  constructor(key, state) { illegalConstructor(key); webControllers.set(this, state); }
  get signal() { return webControllers.get(this).abort.signal; }
  error(reason) { webWriteError(webControllers.get(this), reason); }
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
      handle.closed.reject(ws.error);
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
    const ws = webWriter.get(this).ws;
    if (!ws) return Promise.reject(invalidState('Writer released'));
    if (ws.phase === 'errored') return Promise.reject(ws.error);
    if (ws.phase !== 'open') return Promise.reject(invalidState('WritableStream closed'));
    let size;
    try { size = costOf(ws.strategy, chunk); }
    catch (err) { webWriteError(ws, err); return Promise.reject(err); }
    ws.queued += size;
    webPressure(ws);
    return webOperate(ws, async () => {
      await ws.sink.write?.(chunk, ws.controller);
      ws.queued = Math.max(0, ws.queued - size);
      webPressure(ws);
    });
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
    ws.previous = Promise.resolve(start).catch(err => webWriteError(ws, err));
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
    const err = invalidState('TransformStream terminated');
    state.write.error(err);
    state.ready.reject(err);
  }
}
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
    Object.defineProperties(this, {
      readable:{ value:readable, enumerable:true }, writable:{ value:writable, enumerable:true },
    });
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
class TextEncoderStream extends TransformStream {
  constructor() {
    const encoder = new TextEncoder();
    let remainder = '';
    super({
      transform(chunk, controller) {
        let text = remainder + String(chunk);
        remainder = /[\ud800-\udbff]$/.test(text) ? text.slice(-1) : '';
        if (remainder) text = text.slice(0,-1);
        if (text) controller.enqueue(encoder.encode(text));
      },
      flush(controller) { if (remainder) controller.enqueue(encoder.encode(remainder)); },
    });
  }
  get encoding() { return 'utf-8'; }
}
class TextDecoderStream extends TransformStream {
  constructor(label, options) {
    const decoder = new TextDecoder(label, options);
    super({
      transform(chunk, controller) {
        const text = decoder.decode(chunk,{stream:true});
        if (text) controller.enqueue(text);
      },
      flush(controller) {
        const text = decoder.decode();
        if (text) controller.enqueue(text);
      },
    });
    this.encoding = decoder.encoding;
    this.fatal = decoder.fatal;
    this.ignoreBOM = decoder.ignoreBOM;
  }
}

const webAPI = {
  ReadableStream, ReadableStreamDefaultController, ReadableStreamDefaultReader,
  ReadableByteStreamController, ReadableStreamBYOBRequest, ReadableStreamBYOBReader,
  WritableStream, WritableStreamDefaultController, WritableStreamDefaultWriter,
  TransformStream, TransformStreamDefaultController, ByteLengthQueuingStrategy,
  CountQueuingStrategy, TextDecoderStream, TextEncoderStream,
};
for (const [name, ctor] of Object.entries(webAPI)) {
  Object.defineProperty(ctor.prototype, Symbol.toStringTag, { value:name, configurable:true });
  if (!globalThis[name]) Object.defineProperty(globalThis, name, {
    writable:true, configurable:true, value:ctor,
  });
  else webAPI[name] = globalThis[name];
}
R.builtins['stream/web'] = webAPI;

Readable.toWeb = function toWeb(stream, options = {}) {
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
  function finish() { if (!ended) { cleanup(); controller.close(); } }
  function fail(err) { if (!ended) { cleanup(); controller.error(err); } }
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
};
Readable.fromWeb = function fromWeb(stream, options) {
  if (typeof stream?.getReader !== 'function') throw invalid('readableStream', 'a ReadableStream');
  const reader = stream.getReader();
  let ended = false;
  return new Readable({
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
};
Writable.toWeb = function toWeb(stream) {
  if (typeof stream?.write !== 'function') throw invalid('streamWritable', 'a Writable');
  return new webAPI.WritableStream({
    start(controller) { stream.on('error', err => controller.error(err)); },
    write(chunk) {
      return new Promise((resolve, reject) => stream.write(chunk, err => err ? reject(err) : resolve()));
    },
    close() {
      return new Promise((resolve, reject) => stream.end(err => err ? reject(err) : resolve()));
    },
    abort(reason) { stream.destroy(reason); },
  });
};
Writable.fromWeb = function fromWeb(stream, options) {
  if (typeof stream?.getWriter !== 'function') throw invalid('writableStream', 'a WritableStream');
  const writer = stream.getWriter();
  let finished = false;
  return new Writable({
    ...options,
    write(chunk, encoding, done) { writer.write(chunk).then(() => done(), done); },
    final(done) { writer.close().then(() => { finished = true; done(); }, done); },
    destroy(err, done) {
      if (finished) return done(err);
      writer.abort(err).then(() => done(err), reason => done(reason || err));
    },
  });
};

async function consumeBytes(source) {
  const chunks = [];
  for await (const chunk of source) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}
const consumers = {
  buffer: consumeBytes,
  async bytes(source) { return new Uint8Array(await consumeBytes(source)); },
  async arrayBuffer(source) { return (await consumers.bytes(source)).buffer; },
  async text(source) { return (await consumeBytes(source)).toString('utf8'); },
  async json(source) { return JSON.parse(await consumers.text(source)); },
  async blob(source) { return new Blob([await consumeBytes(source)]); },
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
function combineSides(readable, writable, options = {}) {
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
    readable.on('error', fail);
    if (readable.readableEnded) output.push(null);
  }
  if (writable && writable !== readable) writable.on('error', fail);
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
Duplex.from = function from(body) {
  if (body instanceof Duplex) return body;
  if (typeof body === 'function') {
    const input = new PassThrough({ objectMode:true });
    const controller = new AbortController();
    const result = body(input, { signal:controller.signal });
    const terminal = typeof result?.then === 'function';
    const output = combineSides(terminal ? null : asReadable(result), input);
    if (terminal) {
      result.catch(err => output.destroy(err));
      output._final = done => {
        input.end();
        result.then(value => done(value == null ? undefined :
          coded('ERR_INVALID_RETURN_VALUE', 'Expected an async sink to return undefined', TypeError)), done);
      };
    }
    output.once('close', () => controller.abort());
    return output;
  }
  if (body instanceof Readable) return combineSides(body, null);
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
  const first = typeof streams[0] === 'function' ? Duplex.from(streams[0]) : asReadable(streams[0]);
  const last = streams[streams.length - 1];
  if (typeof last === 'function') streams[streams.length - 1] = Duplex.from(last);
  streams[0] = first;
  let output;
  const tail = pipeline(...streams, err => { if (err) output.destroy(err); });
  output = combineSides(tail.readable ? tail : null, first.writable ? first : null);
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
  if (typeof fn !== 'function') throw invalid('fn', 'a function');
  checkOptions(options);
  const { concurrency=1, highWaterMark=concurrency - 1 } = options;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw coded('ERR_OUT_OF_RANGE', 'options.concurrency must be an integer >= 1', RangeError);
  }
  validateMark(highWaterMark);
  return concurrency;
}
const omitItem = Symbol('stream.omit');

// Run up to concurrency mapper invocations in parallel, yielding in input
// order even if later calls resolve first. Pump and consumer wake each other
// independently, so a delayed next input never blocks an already mapped item.
async function* mapped(source, fn, options, limit) {
  if (options.signal?.aborted) throw aborted(options.signal);
  const stop = new AbortController();
  const signal = stop.signal;
  const queue = core.webQueue(limit);
  let available = deferred(), capacity = deferred(), done = false, failure;
  function wake() { available.resolve(); available = deferred(); }
  function fail(err) { failure = err; done = true; wake(); }
  const cancel = options.signal && EventEmitter.addAbortListener(options.signal, () => {
    const reason = aborted(options.signal);
    stop.abort(reason);
    fail(reason);
    source.destroy();
    capacity.resolve();
  });
  async function pump() {
    try {
      for await (const item of source) {
        if (signal.aborted) break;
        const promise = Promise.resolve(fn(item, { signal }));
        promise.catch(noop);
        queue.put(promise, 1);
        wake();
        if (queue.desired() <= 0) await capacity.promise;
        if (signal.aborted) break;
      }
      done = true;
      wake();
    } catch (err) { fail(err); }
  }
  pump();
  try {
    while (!done || queue.count()) {
      if (failure) throw failure;
      if (!queue.count()) { await available.promise; continue; }
      const value = await queue.take(0);
      if (failure) throw failure;
      capacity.resolve();
      capacity = deferred();
      if (value !== omitItem) yield value;
    }
    if (failure) throw failure;
  } finally {
    cancel?.[disposal]();
    stop.abort();
    capacity.resolve();
    if (!done) source.destroy();
  }
}
function mappedStream(source, fn, options) {
  const limit = validateMapper(fn, options);
  return Readable.from(mapped(source, fn, options, limit));
}
function takeDrop(source, number, options, take) {
  checkOptions(options);
  let count = Math.trunc(+number) || 0;
  if (count < 0) throw coded('ERR_OUT_OF_RANGE', 'number must be >= 0', RangeError);
  return Readable.from((async function* () {
    if (options.signal?.aborted) throw aborted(options.signal);
    if (take && count === 0) return;
    for await (const value of source) {
      if (options.signal?.aborted) throw aborted(options.signal);
      if (!take && count > 0) { count--; continue; }
      yield value;
      if (take && --count === 0) break;
    }
  })());
}
Object.assign(Readable.prototype, {
  map(fn, options = {}) { return mappedStream(this, fn, options); },
  filter(fn, options = {}) {
    validateMapper(fn, options);
    return mappedStream(this, async (v, context) => await fn(v, context) ? v : omitItem, options);
  },
  flatMap(fn, options = {}) {
    const output = this.map(fn, options);
    return Readable.from((async function* () {
      for await (const values of output) yield* values;
    })());
  },
  drop(n, options = {}) { return takeDrop(this, n, options, false); },
  take(n, options = {}) { return takeDrop(this, n, options, true); },
  async some(fn, options = {}) {
    for await (const value of this.map(fn, options)) if (value) return true;
    return false;
  },
  async every(fn, options = {}) {
    for await (const value of this.map(fn, options)) if (!value) return false;
    return true;
  },
  async find(fn, options = {}) {
    for await (const value of this.filter(fn, options)) return value;
  },
  async forEach(fn, options = {}) {
    validateMapper(fn, options);
    const apply = async (value, context) => { await fn(value, context); return omitItem; };
    for await (const _ of mapped(this, apply, options, options.concurrency ?? 1)) {}
  },
  async reduce(fn, initial, options = {}) {
    validateMapper(fn, options);
    let set = arguments.length > 1;
    let state = initial;
    if (options.signal?.aborted) throw aborted(options.signal);
    const signal = options.signal || new AbortController().signal;
    for await (const value of this) {
      if (signal.aborted) throw aborted(signal);
      state = set ? await fn(state, value, {signal}) : value;
      set = true;
    }
    if (!set) throw coded('ERR_MISSING_ARGS', 'Reduce of an empty stream requires an initial value', TypeError);
    return state;
  },
  async toArray(options = {}) {
    checkOptions(options);
    const items = [];
    if (options.signal?.aborted) throw aborted(options.signal);
    for await (const value of this) {
      if (options.signal?.aborted) throw aborted(options.signal);
      items.push(value);
    }
    return items;
  },
});
