// Internal streams keep JS callback identity in this realm. Only stream byte
// counters cross the native boundary. The bridge serializes shutdown and writes.
const {Socket} = R.builtins.net;
const {asyncWrapProviders} = R.builtins.async_hooks;
const {errno} = R.builtins.os.constants;
const bridge = R.streamBridge;
const streams = new WeakMap(), tokens = new WeakMap(), pending = new WeakMap();
R.externalTokenId = value => tokens.get(value);
R.isJSStream = value => streams.has(value);
const streamBaseState = new Int32Array(5);
class WriteWrap {
  constructor() {
    this.oncomplete = this.callback = this.handle = null;
    this.async = false;
    this.bytes = 0;
    this.buffer = this.writeStatus = null;
  }
}
class ShutdownWrap {}
function reset(stream) {
  const s = streams.get(stream);
  s.resource?.emitDestroy();
  s.resource = R.createAsyncResource(s.provider, stream, {autoDestroy:true});
  tokens.set(s.token, s.resource.asyncId());
}
function invoke(stream, key, ...args) {
  const callback = stream[key];
  if (typeof callback !== 'function') throw R.invalidArgType(key, 'function', callback);
  return streams.get(stream).resource.runInCallbackScope(callback, stream, ...args);
}
function dispatch(stream, req, kind, key, ...args) {
  if (!req || typeof req !== 'object') throw R.invalidArgType('req', 'object', req);
  if (pending.has(req)) throw R.codedError(new Error('Request is already active'), 'ERR_INVALID_STATE');
  const resource = R.createAsyncResource(kind, req, {triggerAsyncId:stream.getAsyncId()});
  pending.set(req, {stream, resource, kind});
  let code;
  try {
    code = invoke(stream, key, req, ...args) | 0;
    return code;
  } finally {
    if (code !== 0 && pending.delete(req)) resource.emitDestroy();
  }
}
function finish(stream, req, kind, code) {
  const slot = pending.get(req);
  if (!slot || slot.stream !== stream || slot.kind !== kind) return;
  pending.delete(req);
  try {
    if (typeof req.oncomplete === 'function')
      slot.resource.runInCallbackScope(req.oncomplete, req, code | 0, stream, req.error);
    else if (kind === 'WRITEWRAP') req.writeStatus = code | 0;
  } finally { slot.resource.emitDestroy(); }
}
function write(stream, req, chunks) {
  const bytes = chunks.reduce((n, b) => n + b.byteLength, 0);
  const request = req ?? new WriteWrap();
  // StreamBase counts attempted bytes before the write hook runs, even if
  // that hook returns an immediate error.
  H.streamCount(stream._externalStream, true, bytes);
  const code = dispatch(stream, request, 'WRITEWRAP', 'onwrite', chunks);
  streamBaseState[2] = bytes;
  streamBaseState[3] = code === 0 ? 1 : 0;
  streamBaseState[4] = code;
  return req ? code : request;
}
function read(stream, n, buffer, offset) {
  streamBaseState[0] = n;
  streamBaseState[1] = offset;
  if (n > 0) H.streamCount(stream._externalStream, false, n);
  if (typeof stream.onread === 'function') return invoke(stream, 'onread', buffer);
}
class JSStream {
  constructor() {
    const provider = new.target === R.ttyHandle ? 'TTYWRAP' : 'JSSTREAM';
    streams.set(this, {token:H.streamToken(), userBuffer:null, provider});
    reset(this);
  }
  getAsyncId() { return streams.get(this).resource.asyncId(); }
  asyncReset() { reset(this); }
  getProviderType() { return asyncWrapProviders[streams.get(this).provider]; }
  get _externalStream() { return streams.get(this).token; }
  get bytesRead() { return H.streamCount(this._externalStream, false, 0); }
  get bytesWritten() { return H.streamCount(this._externalStream, true, 0); }
  get fd() { return -1; }
  get isStreamBase() { return true; }
  readStart() { return invoke(this, 'onreadstart') | 0; }
  readStop() { return invoke(this, 'onreadstop') | 0; }
  useUserBuffer(buffer) {
    if (!(buffer instanceof Uint8Array) || !buffer.byteLength)
      throw R.invalidArgType('buffer', 'Uint8Array', buffer);
    streams.get(this).userBuffer = buffer;
  }
  readBuffer(input) {
    if (!ArrayBuffer.isView(input)) throw R.invalidArgType('buffer', 'ArrayBufferView', input);
    const data = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    const state = streams.get(this);
    for (let pos = 0; pos < data.byteLength;) {
      const target = state.userBuffer || new Uint8Array(65536);
      if (!target.byteLength) throw R.codedError(new Error('Detached read buffer'), 'ERR_INVALID_STATE');
      const n = Math.min(target.byteLength, data.byteLength - pos);
      target.set(data.subarray(pos, pos + n));
      const next = read(this, n, state.userBuffer ? undefined : target.buffer, target.byteOffset);
      if (state.userBuffer && next instanceof Uint8Array) this.useUserBuffer(next);
      pos += n;
    }
  }
  emitEOF() { read(this, -4095, undefined, 0); }
  writeBuffer(req, data) { return write(this, req, [Buffer.from(data)]); }
  writeAsciiString(req, data) { return write(this, req, [Buffer.from(data, 'ascii')]); }
  writeUtf8String(req, data) { return write(this, req, [Buffer.from(data)]); }
  writeUcs2String(req, data) { return write(this, req, [Buffer.from(data, 'utf16le')]); }
  writeLatin1String(req, data) { return write(this, req, [Buffer.from(data, 'latin1')]); }
  writev(req, values, allBuffers) {
    const chunks = [];
    for (let i = 0; i < values.length; i += allBuffers ? 1 : 2)
      chunks.push(Buffer.from(values[i], allBuffers ? undefined : values[i + 1]));
    return write(this, req, chunks);
  }
  finishWrite(req, code) { finish(this, req, 'WRITEWRAP', code); }
  shutdown(req) { return dispatch(this, req, 'SHUTDOWNWRAP', 'onshutdown'); }
  finishShutdown(req, code) { finish(this, req, 'SHUTDOWNWRAP', code); }
}

const wrappers = new WeakMap();
function endWrapped(socket, state) {
  const request = state.shutdown;
  setImmediate(() => {
    if (!request || state.shutdown !== request) return;
    socket.stream.end(error => {
      if (state.shutdown !== request) return;
      state.shutdown = null;
      state.handle.finishShutdown(request, error ? -(errno[error.code] || errno.EPIPE) : 0);
    });
  });
}
function completeWrite(socket, state, request, code) {
  if (!state.writes.delete(request)) return;
  const shutdown = bridge.complete(state.core);
  state.handle.finishWrite(request, code);
  if (shutdown) endWrapped(socket, state);
}
function writeRequest(socket, chunks, callback) {
  const handle = wrappers.get(socket).handle;
  const req = handle.writev(null, chunks, true);
  const done = code => callback(code ? R.builtins.util._errnoException(code, 'write') : null);
  if (streamBaseState[4]) return done(streamBaseState[4]);
  req.handle = handle;
  req.oncomplete = done;
  if (req.writeStatus !== null) done(req.writeStatus);
}
class JSStreamSocket extends Socket {
  constructor(stream) {
    super({readable:stream.readable, writable:stream.writable});
    this.stream = stream;
    const handle = new JSStream();
    const state = {handle, core:bridge.create(), writes:new Set(), shutdown:null};
    wrappers.set(this, state);
    handle.isClosing = () => this.isClosing();
    handle.onreadstart = () => this.readStart();
    handle.onreadstop = () => this.readStop();
    handle.onwrite = (req, buffers) => this.doWrite(req, buffers);
    handle.onshutdown = req => this.doShutdown(req);
    handle.close = cb => { if (cb) this.once('close', cb); this.destroy(); };
    handle.onread = buffer => {
      const n = streamBaseState[0];
      if (n < 0) this.push(null);
      else if (!this.push(Buffer.from(buffer, streamBaseState[1], n))) handle.readStop();
    };
    stream.pause();
    const receive = data => {
      if (this.destroyed) return;
      if (typeof data === 'string' || stream.readableObjectMode) {
        stream.pause();
        stream.off('data', receive);
        this.emit('error', R.codedError(new Error('Stream has StringDecoder set or is in objectMode'),
          'ERR_STREAM_WRAP'));
        return;
      }
      handle.readBuffer(data);
    };
    stream.on('data', receive);
    stream.once('end', () => { if (!this.destroyed) handle.emitEOF(); });
    stream.on('error', error => { if (!this.destroyed) this.emit('error', error); });
    stream.once('close', () => this.destroy());
    this.read(0);
  }
  static get StreamWrap() { return JSStreamSocket; }
  get _handle() { return this.destroyed ? null : wrappers.get(this)?.handle; }
  get pending() { return !this._handle; }
  get bytesRead() { return wrappers.get(this)?.handle.bytesRead ?? 0; }
  get bytesWritten() { return wrappers.get(this)?.handle.bytesWritten ?? 0; }
  get readyState() {
    return this.readable ? (this.writable ? 'open' : 'readOnly') : this.writable ? 'writeOnly' : 'closed';
  }
  isClosing() { return !this.readable || !this.writable || this.stream.destroyed; }
  readStart() { this._handle.reading = true; this.stream.resume(); return 0; }
  readStop() { this._handle.reading = false; this.stream.pause(); return 0; }
  _read() { this._handle?.readStart(); }
  _write(chunk, encoding, cb) { writeRequest(this, [Buffer.from(chunk, encoding)], cb); }
  _writev(parts, cb) { writeRequest(this, parts.map(x => Buffer.from(x.chunk, x.encoding)), cb); }
  _final(cb) {
    const request = new ShutdownWrap();
    request.handle = wrappers.get(this).handle;
    request.oncomplete = code => cb(code ? R.builtins.util._errnoException(code, 'shutdown') : null);
    const code = request.handle.shutdown(request);
    if (code) request.oncomplete(code);
  }
  doWrite(req, buffers) {
    const state = wrappers.get(this);
    if (!bridge.write(state.core)) return -errno.EPIPE;
    state.writes.add(req);
    let left = buffers.length;
    const complete = err => {
      if (!left || (!err && --left > 0)) return;
      left = 0;
      const code = err ? -(errno[err.code] || errno.EPIPE) : 0;
      setImmediate(() => completeWrite(this, state, req, code));
    };
    this.stream.cork();
    try {
      for (const chunk of buffers) this.stream.write(chunk, complete);
      if (!buffers.length) setImmediate(() => completeWrite(this, state, req, 0));
    } catch (error) {
      state.writes.delete(req);
      bridge.complete(state.core);
      throw error;
    } finally { this.stream.uncork(); }
    return 0;
  }
  doShutdown(req) {
    const state = wrappers.get(this);
    const result = bridge.stop(state.core);
    if (result < 0) setImmediate(() => state.handle.finishShutdown(req, -errno.ECANCELED));
    else {
      state.shutdown = req;
      if (result > 0) endWrapped(this, state);
    }
    return 0;
  }
  _destroy(err, callback) {
    const state = wrappers.get(this);
    if (!state || !bridge.close(state.core)) return callback(err);
    this.stream.destroy();
    setImmediate(() => {
      for (const req of state.writes) completeWrite(this, state, req, -errno.ECANCELED);
      if (state.shutdown) {
        const request = state.shutdown;
        state.shutdown = null;
        state.handle.finishShutdown(request, -errno.ECANCELED);
      }
      streams.get(state.handle).resource.emitDestroy();
      super._destroy(err, callback);
    });
  }
}

const bindings = new Map([
  ['js_stream', {JSStream}],
  ['stream_wrap', {WriteWrap, ShutdownWrap, streamBaseState, kReadBytesOrError:0, kArrayBufferOffset:1,
    kBytesWritten:2, kLastWriteWasAsync:3, kLastWriteErr:4}],
]);
R.net.streamWrap = bindings.get('stream_wrap');
// Pass a pipe's native buffers through the same StreamBase read path as
// other Socket handles without exposing the inherited descriptor to JS APIs.
R.pipeBridge = {
  JSStream, read,
  hasUserBuffer(handle) { return !!streams.get(handle).userBuffer; },
  release(handle) { streams.get(handle).resource.emitDestroy(); },
};
function internalBinding(id) {
  if (bindings.has(id)) return bindings.get(id);
  if (id === 'async_wrap') {
    // Native constants are enumerable and read-only. Keep this private
    // registry separate from the public frozen, null-prototype table.
    const providers = {};
    for (const [name, value] of Object.entries(asyncWrapProviders))
      Object.defineProperty(providers, name, { value, enumerable: true });
    const binding = Object.defineProperty({}, 'Providers', { value: providers, enumerable: true });
    bindings.set(id, binding);
    return binding;
  }
  if (id === 'buffer' && R.bufferBinding) return R.bufferBinding;
  if (id === 'tty_wrap' && R.ttyBinding) return R.ttyBinding;
  if (id === 'util' && R.utilBinding) return R.utilBinding;
  if (id === 'timers' && R.timeBinding) return R.timeBinding;
  if (id === 'fs' && R.fsBinding) return R.fsBinding;
  if (id === 'modules' && R.modulesBinding) return R.modulesBinding;
  if (id === 'crypto' && R.cryptoBinding) return R.cryptoBinding;
  if (id === 'uv') {
    const util = R.builtins.util;
    const uv = {
      errname: util.getSystemErrorName,
      getErrorMessage: util.getSystemErrorMessage,
      getErrorMap: util.getSystemErrorMap
    };
    for (const [code, [name]] of uv.getErrorMap()) uv['UV_' + name] = code;
    bindings.set(id, uv);
    return uv;
  }
  if (id === 'constants') {
    const constants = Object.create(null);
    for (const name of ['os', 'fs', 'crypto', 'zlib']) {
      const group = R.builtins[name]?.constants;
      if (group) constants[name] = group;
    }
    bindings.set(id, constants);
    return constants;
  }
  throw R.codedError(new Error('No such binding: ' + id), 'ERR_INVALID_MODULE');
}
R.uvConstants = () => internalBinding('uv');
R.exposeStreams = () => {
  R.net.exposeInternals(bindings);
  R.builtins['internal/errors'].AbortError = R.AbortError;
  Object.assign(R.builtins['internal/errors'].codes ??= {}, R.errorCodes);
  R.exposeWebStreams();
  R.builtins['internal/js_stream_socket'] = JSStreamSocket;
  if (Object.hasOwn(R.builtins, 'internal/test/binding')) return;
  let mod;
  Object.defineProperty(R.builtins, 'internal/test/binding', {enumerable:true, get() {
    if (!mod) {
      mod = {internalBinding};
      process.emitWarning('These APIs are for internal testing only. Do not use them.', 'internal/test/binding');
    }
    return mod;
  }});
};
