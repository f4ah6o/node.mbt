// The transport is an ordinary JS Duplex (net or TLS). A native step consumes
// wire bytes or an outbound operation and returns a batch of frames and events.
// Dispatch happens after nghttp2 has returned, so user code may respond inline.
const h2 = R.http2Codec;
const { EventEmitter } = R.builtins.events;
const { Duplex, Readable } = R.builtins.stream;
const http = R.builtins.http;
const net = R.builtins.net;
const sensitiveHeaders = Symbol('nodejs.http2.sensitiveHeaders');
const handle = Symbol('http2.session');
const flow = Symbol('http2.flow');
const serverOptions = Symbol('options');
const settingsNames = [null, 'headerTableSize', 'enablePush', 'maxConcurrentStreams',
  'initialWindowSize', 'maxFrameSize', 'maxHeaderListSize', null, 'enableConnectProtocol'];
const constants = Object.assign(Object.create(null), {
  NGHTTP2_ERR_FRAME_SIZE_ERROR: -522, NGHTTP2_SESSION_SERVER: 0, NGHTTP2_SESSION_CLIENT: 1,
  NGHTTP2_FLAG_NONE: 0, NGHTTP2_FLAG_END_STREAM: 1, NGHTTP2_FLAG_END_HEADERS: 4,
  NGHTTP2_FLAG_ACK: 1, NGHTTP2_FLAG_PADDED: 8, NGHTTP2_FLAG_PRIORITY: 32,
  NGHTTP2_DEFAULT_WEIGHT: 16, PADDING_STRATEGY_NONE: 0, PADDING_STRATEGY_ALIGNED: 1,
  PADDING_STRATEGY_MAX: 2, PADDING_STRATEGY_CALLBACK: 1,
  MAX_MAX_FRAME_SIZE: 16777215, MIN_MAX_FRAME_SIZE: 16384, MAX_INITIAL_WINDOW_SIZE: 2147483647,
});
const defaults = {
  headerTableSize: 4096, enablePush: true, initialWindowSize: 65535, maxFrameSize: 16384,
  maxConcurrentStreams: 4294967295, maxHeaderSize: 65535, maxHeaderListSize: 65535,
  enableConnectProtocol: false,
};
function define(prefix, keys, first) {
  keys.split(' ').forEach((name, i) => { constants[prefix + name] = i + first; });
}
define('NGHTTP2_', 'NO_ERROR PROTOCOL_ERROR INTERNAL_ERROR FLOW_CONTROL_ERROR SETTINGS_TIMEOUT ' +
  'STREAM_CLOSED FRAME_SIZE_ERROR REFUSED_STREAM CANCEL COMPRESSION_ERROR CONNECT_ERROR ' +
  'ENHANCE_YOUR_CALM INADEQUATE_SECURITY HTTP_1_1_REQUIRED', 0);
define('NGHTTP2_STREAM_STATE_', 'IDLE OPEN RESERVED_LOCAL RESERVED_REMOTE HALF_CLOSED_LOCAL HALF_CLOSED_REMOTE CLOSED', 1);
function upper(name) { return name.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase(); }
settingsNames.forEach((name, id) => {
  if (!name) return;
  const key = name.replace(/[A-Z]/g, s => '_' + s).toUpperCase();
  constants['NGHTTP2_SETTINGS_' + key] = id;
  constants['DEFAULT_SETTINGS_' + key] = +defaults[name];
});
for (const [n, reason] of Object.entries(http.STATUS_CODES)) {
  constants['HTTP_STATUS_' + (n === '418' ? 'TEAPOT' : upper(reason))] = +n;
}
const headerNames = ('status method authority scheme path protocol accept-encoding accept-language accept-ranges ' +
  'accept access-control-allow-credentials access-control-allow-headers access-control-allow-methods ' +
  'access-control-allow-origin access-control-expose-headers access-control-request-headers ' +
  'access-control-request-method age authorization cache-control connection content-disposition ' +
  'content-encoding content-length content-type cookie date etag forwarded host if-modified-since ' +
  'if-none-match if-range last-modified link location range referer server set-cookie strict-transport-security ' +
  'transfer-encoding te upgrade-insecure-requests upgrade user-agent vary x-content-type-options x-frame-options ' +
  'keep-alive proxy-connection x-xss-protection alt-svc content-security-policy early-data expect-ct origin ' +
  'purpose timing-allow-origin x-forwarded-for priority accept-charset access-control-max-age allow ' +
  'content-language content-location content-md5 content-range dnt expect expires from if-match ' +
  'if-unmodified-since max-forwards prefer proxy-authenticate proxy-authorization refresh retry-after ' +
  'trailer tk via warning www-authenticate http2-settings').split(' ');
for (const [i, name] of headerNames.entries()) constants['HTTP2_HEADER_' + upper(name)] = i < 6 ? ':' + name : name;
const methods = ('ACL BASELINE-CONTROL BIND CHECKIN CHECKOUT CONNECT COPY DELETE GET HEAD LABEL LINK LOCK MERGE ' +
  'MKACTIVITY MKCALENDAR MKCOL MKREDIRECTREF MKWORKSPACE MOVE OPTIONS ORDERPATCH PATCH POST PRI PROPFIND ' +
  'PROPPATCH PUT REBIND REPORT SEARCH TRACE UNBIND UNCHECKOUT UNLINK UNLOCK UPDATE UPDATEREDIRECTREF VERSION-CONTROL');
for (const method of methods.split(' ')) constants['HTTP2_METHOD_' + upper(method)] = method;
if (H.nghttp2Version) process.versions.nghttp2 = H.nghttp2Version;

function error(code, text, Type = Error) { return Object.assign(new Type(text), { code }); }
function invalid(name) { return error('ERR_INVALID_ARG_TYPE', 'Invalid ' + name, TypeError); }
function invalidType(name, expected, value) {
  const received = value == null ? String(value) :
    typeof value === 'function' ? 'function ' + value.name :
    typeof value === 'object' ? 'an instance of ' + (value.constructor?.name || 'Object') :
    'type ' + typeof value + ' (' + R.builtins.util.inspect(value) + ')';
  const kind = name.includes('.') ? 'property' : 'argument';
  return error('ERR_INVALID_ARG_TYPE', 'The "' + name + '" ' + kind + ' must be ' + expected +
    '. Received ' + received, TypeError);
}
function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidType(name, 'of type object', value);
}
function bytes(value, name) {
  if (!ArrayBuffer.isView(value)) throw invalid(name);
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}
function getDefaultSettings() { return Object.assign(Object.create(null), defaults); }
function setValue(opts, id, value, validate) {
  const name = settingsNames[id];
  if (id === 2 || id === 8) value = +!!value;
  if (validate && !h2.valid(id, value)) {
    throw error('ERR_HTTP2_INVALID_SETTING_VALUE', 'Invalid value for setting "' + (name || id) + '": ' + value, RangeError);
  }
  if (!name) {
    (opts.customSettings ||= {})[id] = value;
  } else {
    if (id === 6) opts.maxHeaderSize = value;
    opts[name] = id === 2 || id === 8 ? !!value : value;
  }
}
function getUnpackedSettings(input, options = {}) {
  if (!ArrayBuffer.isView(input) || input instanceof DataView) {
    throw invalidType('buf', 'an instance of Buffer or TypedArray', input);
  }
  // The public API treats each TypedArray element as one octet.
  const raw = input instanceof Uint8Array ? input : Uint8Array.from(input);
  if (raw.length % 6) {
    throw error('ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH', 'Packed settings length must be a multiple of six', RangeError);
  }
  const settings = {};
  h2.unpack(raw, (id, value) => setValue(settings, id, value, options.validate));
  return settings;
}
function getPackedSettings(settings = {}) {
  object(settings, 'settings');
  const pairs = [];
  function add(id, value, name) {
    if (value === undefined) return;
    const boolean = id === 2 || id === 8;
    if (!Number.isInteger(id) || typeof value !== (boolean ? 'boolean' : 'number') || !h2.valid(id, +value)) {
      throw error('ERR_HTTP2_INVALID_SETTING_VALUE', 'Invalid value for setting "' + name + '": ' +
        String(value), boolean ? TypeError : RangeError);
    }
    pairs.push([id, +value]);
  }
  for (const [id, name] of settingsNames.entries()) {
    const key = id === 6 && settings.maxHeaderSize !== undefined ? 'maxHeaderSize' : name;
    if (key) add(id, settings[key], key);
  }
  if (settings.maxHeaderSize !== undefined && settings.maxHeaderSize !== settings.maxHeaderListSize) {
    process.emitWarning('settings.maxHeaderSize overwrite settings.maxHeaderListSize');
  }
  if (settings.customSettings !== undefined) {
    object(settings.customSettings, 'customSettings');
    if (Object.keys(settings.customSettings).length > 10) {
      throw error('ERR_HTTP2_TOO_MANY_CUSTOM_SETTINGS', 'At most ten custom HTTP/2 settings are supported');
    }
    for (const [id, value] of Object.entries(settings.customSettings)) {
      if (settingsNames[id]) throw error('ERR_HTTP2_INVALID_SETTING_VALUE', 'Duplicate setting ' + id, RangeError);
      add(+id, value, id);
    }
  }
  const raw = Buffer.alloc(pairs.length * 6);
  pairs.forEach(([id, value], index) => h2.pack(raw, index * 6, id, value));
  return raw;
}

function encode(fields, kind) {
  const pseudo = [], regular = [], names = new Set();
  const privateNames = new Set(fields[sensitiveHeaders] || []);
  for (const [raw, header] of Object.entries(fields)) {
    if (header === undefined) continue;
    const name = raw.toLowerCase();
    const special = name.startsWith(':');
    if (!special) http.validateHeaderName(name);
    for (const value of Array.isArray(header) ? header : [header]) {
      const text = '' + value;
      const code = h2.fieldError(kind, name, text, names.has(name));
      if (code) throw error(code, 'Invalid HTTP/2 field ' + name, TypeError);
      http.validateHeaderValue(name, text);
      names.add(name);
      (special ? pseudo : regular).push(name, Buffer.from(text, 'latin1'),
        privateNames.has(name) || name === 'authorization' || name === 'proxy-authorization');
    }
  }
  return pseudo.concat(regular);
}
function decode(fields) {
  const headers = Object.create(null), raw = [];
  headers[sensitiveHeaders] = [];
  for (let i = 0; i < fields.length; i += 3) {
    const name = fields[i];
    const text = Buffer.from(fields[i + 1]).toString('latin1');
    raw.push(name, text);
    if (fields[i + 2]) headers[sensitiveHeaders].push(name);
    if (name === ':status') headers[name] = +text;
    else if (name === 'set-cookie') (headers[name] ||= []).push(text);
    else if (headers[name] === undefined) headers[name] = text;
    else headers[name] += (name === 'cookie' ? '; ' : ', ') + text;
  }
  return [headers, raw];
}

function requestHeaders(input, session) {
  object(input, 'headers');
  const result = { ...input };
  result[':method'] ||= 'GET';
  if (!Object.keys(result).some(name => name.toLowerCase() === 'host')) result[':authority'] ??= session._authority;
  if (result[':method'] !== 'CONNECT' || result[':protocol']) {
    result[':path'] ??= '/';
    result[':scheme'] ??= session.encrypted ? 'https' : 'http';
  } else if (!result[':authority']) {
    throw error('ERR_HTTP2_CONNECT_AUTHORITY', 'CONNECT requires :authority');
  }
  return result;
}
function timer(target, ms, callback) {
  if (!Number.isInteger(ms) || ms < 0) throw error('ERR_OUT_OF_RANGE', 'Invalid timeout', RangeError);
  if (callback) target.once('timeout', callback);
  clearTimeout(target._timer);
  if (ms > 0) target._timer = setTimeout(() => target.emit('timeout'), ms).unref();
  return target;
}
function invoke(callback, ...args) {
  if (callback) process.nextTick(callback, ...args);
}

class Http2Session extends EventEmitter {
  constructor(socket, server, options, authority, encrypted) {
    super();
    this.type = server ? 0 : 1;
    this._server = server;
    this._authority = authority;
    this._options = options;
    this._streams = new Map();
    this._settings = [];
    this._pings = [];
    this._eventsPending = [];
    this._dispatching = false;
    this._outbound = [];
    this.connecting = true;
    this.closed = this.destroyed = false;
    this.socket = socket;
    this.encrypted = encrypted;
    this.alpnProtocol = encrypted ? undefined : 'h2c';
    this.localSettings = getDefaultSettings();
    this.remoteSettings = getDefaultSettings();
    this[handle] = H.h2Open(this.type === 0);
    socket.on('error', err => this.destroy(err));
    socket.on('close', () => this._finish());
    socket.on('end', () => {
      if (this._streams.size) this.destroy();
      else if (socket.writable) socket.end();
    });
    socket.on('data', chunk => this._op('recv', 0, chunk));
    const start = () => {
      if (this.destroyed || !this.connecting) return;
      if (encrypted) {
        this.alpnProtocol = socket.alpnProtocol;
        if (this.alpnProtocol !== 'h2') {
          this.destroy(error('ERR_HTTP2_ERROR', 'HTTP/2 was not negotiated'));
          return;
        }
      }
      this.connecting = false;
      for (const frame of this._outbound) socket.write(frame);
      this._outbound = [];
      this.emit('connect', this, socket);
      for (const stream of this._streams.values()) stream._ready();
      this._maybeEnd();
    };
    if (this.type === 0) start();
    else if (socket.connecting || (encrypted && !socket.alpnProtocol)) {
      socket.once(encrypted ? 'secureConnect' : 'connect', start);
    } else process.nextTick(start);
    const settings = { ...options.settings };
    if (settings.maxHeaderListSize === undefined && settings.maxHeaderSize === undefined) {
      settings.maxHeaderListSize = 65535;
    }
    this.settings(settings);
  }

  get pendingSettingsAck() { return !!this._settings.length; }
  get state() {
    return this[handle] && !this.connecting ? H.h2State(this[handle], 0) : {};
  }
  setTimeout(ms, callback) { return timer(this, ms, callback); }
  ref() { this.socket.ref?.(); return this; }
  unref() { this.socket.unref?.(); return this; }

  _op(operation, id, payload, flags = 0) {
    if (!this[handle]) return;
    let result;
    try {
      result = H.h2Step(this[handle], operation, id, payload, flags);
    } catch (err) {
      err.code ||= 'ERR_HTTP2_ERROR';
      if (operation !== 'recv') throw err;
      this.destroy(err);
      return;
    }
    const [rc, frames, events, active] = result;
    if (frames.length) this._timer?.refresh();
    for (const frame of frames) {
      const data = Buffer.from(frame);
      if (this.connecting) this._outbound.push(data);
      else if (this.socket.writable) this.socket.write(data);
    }
    for (const event of events) this._eventsPending.push(event);
    if (!this._dispatching) {
      this._dispatching = true;
      try {
        for (let i = 0; i < this._eventsPending.length && !this.destroyed && !this.socket.destroyed; i++) {
          this._handleEvent(...this._eventsPending[i]);
        }
      } finally {
        this._eventsPending.length = 0;
        this._dispatching = false;
      }
      if (!active && !this.connecting && this.socket.writable) this.socket.end();
    }
    return rc;
  }

  _handleEvent(kind, id, flags, data) {
    this._timer?.refresh();
    let stream = this._streams.get(id);
    if (stream) stream._timer?.refresh();
    switch (kind) {
      case 'settings': {
        if (flags & 1) {
          const pending = this._settings.shift();
          if (!pending) return;
          Object.assign(this.localSettings, pending.values);
          this.emit('localSettings', this.localSettings);
          invoke(pending.cb, null, this.localSettings, H.now() - pending.start);
        } else {
          for (let i = 0; i < data.length; i += 2) setValue(this.remoteSettings, data[i], data[i + 1], false);
          this.emit('remoteSettings', this.remoteSettings);
        }
        break;
      }
      case 'ping': {
        const bytes = Buffer.from(data);
        if (flags & 1) {
          const index = this._pings.findIndex(p => p.bytes.equals(bytes));
          if (index >= 0) {
            const [pending] = this._pings.splice(index, 1);
            invoke(pending.cb, null, H.now() - pending.start, bytes);
          }
        } else this.emit('ping', bytes);
        break;
      }
      case 'goaway':
        this.emit('goaway', flags, id, Buffer.from(data));
        if (flags) this.destroy(error('ERR_HTTP2_SESSION_ERROR', 'GOAWAY ' + flags));
        else this.close();
        break;
      case 'promise': {
        const [fields, raw] = decode(data);
        stream = this._newStream(id, fields, true);
        stream._localEnd();
        this.emit('stream', stream, fields, 4, raw);
        break;
      }
      case 'headers': {
        const [fields, raw] = decode(data);
        if (!stream && this.type === 0) {
          stream = this._newStream(id, fields, false);
          stream.endAfterHeaders = !!(flags & 1);
          stream._step('receive');
          this.emit('stream', stream, fields, flags, raw);
        } else if (stream) {
          if (stream._step('received')) {
            stream.emit('trailers', fields, flags, raw);
          } else if (fields[':status'] < 200) {
            stream.emit('headers', fields, flags, raw);
            if (fields[':status'] === 100) stream.emit('continue');
          } else {
            stream._step('receive');
            stream.emit(stream._promised ? 'push' : 'response', fields, flags, raw);
          }
        }
        if (flags & 1) stream?._endReceived();
        break;
      }
      case 'data': {
        const chunk = Buffer.from(data);
        this._op('credit', 0, null, chunk.length);
        if (stream && !stream.destroyed) stream._consume(chunk.length, stream.push(chunk));
        break;
      }
      case 'end': stream?._endReceived(); break;
      case 'sent': stream?._written(flags); break;
      case 'close':
        this._streams.delete(id);
        stream?._closed(flags);
        this._maybeEnd();
        break;
    }
  }

  _newStream(id, headers, promised) {
    const stream = new Http2Stream(this, id, headers, promised);
    this._streams.set(id, stream);
    if (!this.connecting) process.nextTick(() => stream._ready());
    return stream;
  }
  request(headers = {}, options = {}) {
    if (this.type !== 1 || this.destroyed) throw error('ERR_HTTP2_INVALID_SESSION', 'Not an open client session');
    if (this.closed) throw error('ERR_HTTP2_GOAWAY_SESSION', 'This session is closing');
    const fields = requestHeaders(headers, this);
    const end = options.endStream ?? h2.defaultEnd(fields[':method']);
    const id = this._op('request', 0, encode(fields, 'request'), +end);
    const stream = this._newStream(id, fields, false);
    stream._step('respond');
    stream.sentHeaders = fields;
    stream._waitTrailers = !!options.waitForTrailers;
    if (end) stream._localEnd();
    if (options.signal) R.builtins.stream.addAbortSignal(options.signal, stream);
    return stream;
  }
  settings(values = {}, cb) {
    if (this.destroyed) throw error('ERR_HTTP2_INVALID_SESSION', 'Closed session');
    const packed = getPackedSettings(values);
    const pending = { values: getUnpackedSettings(packed), cb, start: H.now() };
    this._settings.push(pending);
    this._op('settings', 0, packed);
  }
  ping(payload, cb) {
    if (typeof payload === 'function') { cb = payload; payload = Buffer.alloc(8); }
    if (typeof cb !== 'function') throw invalid('callback');
    const data = Buffer.from(bytes(payload, 'payload'));
    if (data.length !== 8) throw error('ERR_HTTP2_PING_LENGTH', 'PING payload must be 8 bytes', RangeError);
    if (this.closed || this._pings.length >= (this._options.maxOutstandingPings ?? 10)) {
      invoke(cb, error('ERR_HTTP2_PING_CANCEL', 'PING cancelled'));
      return false;
    }
    this._pings.push({ bytes: data, cb, start: H.now() });
    this._op('ping', 0, data);
    return true;
  }
  setLocalWindowSize(size) {
    if (!Number.isInteger(size) || size < 0 || size > 2147483647) throw error('ERR_OUT_OF_RANGE', 'Window size', RangeError);
    this._op('window', 0, null, size);
  }
  setNextStreamID(id) {
    if (this.destroyed) throw error('ERR_HTTP2_INVALID_SESSION', 'Closed session');
    if (typeof id !== 'number') throw invalid('id');
    if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) {
      throw error('ERR_OUT_OF_RANGE', 'Invalid stream ID', RangeError);
    }
    this._op('next', id);
  }
  goaway(code = 0, lastStreamID = 0, opaque = Buffer.alloc(0)) {
    if (this.destroyed) throw error('ERR_HTTP2_INVALID_SESSION', 'Closed session');
    this._op('goaway', lastStreamID || -1, bytes(opaque, 'opaqueData'), code);
  }
  close(cb) {
    if (cb) {
      if (this._finished) invoke(cb);
      else this.once('close', cb);
    }
    if (this.closed) return;
    this.closed = true;
    this.goaway();
    this._maybeEnd();
  }
  _maybeEnd() {
    if (this.closed && !this.connecting && !this._streams.size && this.socket.writable) {
      this.socket.end();
    }
  }
  destroy(err, code) {
    if (this.destroyed) return;
    if (typeof err === 'number') { code = err; err = undefined; }
    this.destroyed = this.closed = true;
    if (this[handle] && !this.socket.destroyed) {
      this._op('close', 0, null, code ?? (err ? 2 : 0));
    }
    this.socket.destroy();
    if (err) process.nextTick(() => this.emit('error', err));
    this._finish();
  }
  _finish() {
    if (this._finished) return;
    this._finished = this.destroyed = this.closed = true;
    clearTimeout(this._timer);
    if (this[handle]) H.h2Close(this[handle]);
    this[handle] = null;
    for (const stream of this._streams.values()) stream._closed(8);
    this._streams.clear();
    for (const { cb } of this._pings) invoke(cb, error('ERR_HTTP2_PING_CANCEL', 'PING cancelled'));
    for (const { cb } of this._settings) invoke(cb, error('ERR_HTTP2_SETTINGS_CANCEL', 'SETTINGS cancelled'));
    this._pings.length = this._settings.length = this._outbound.length = 0;
    process.nextTick(() => this.emit('close'));
  }
}

class Http2Stream extends Duplex {
  constructor(session, id, headers, promised) {
    super({ allowHalfOpen: true, autoDestroy: true });
    this[flow] = h2.flow();
    this.session = session;
    this.id = id;
    this.pending = session.connecting;
    this.endAfterHeaders = false;
    this.rstCode = 0;
    this.aborted = false;
    this._request = headers;
    this._promised = promised;
    this._readySent = false;
    this._writeCallback = null;
    this._waitTrailers = this._wantTrailers = false;
  }
  get headersSent() { return this._step('sent'); }
  get pushAllowed() {
    return !this.destroyed && this.session.type === 0 &&
      this.session.remoteSettings.enablePush && !this._promised && !this.session.closed;
  }
  get state() {
    const session = this.session?.[handle];
    return session && !this.pending && !this.destroyed ? H.h2State(session, this.id) : {};
  }
  _step(name) { return h2.step(this[flow], name); }
  _ready() {
    if (this._readySent || this.destroyed) return;
    this._readySent = true;
    this.pending = false;
    this.emit('ready');
  }
  _endReceived() {
    if (this._step('end') && !this.destroyed) this.push(null);
  }
  _consume(count, ready) {
    const increment = h2.consume(this[flow], count, ready);
    if (increment) this.session._op('credit', this.id, null, increment);
  }
  _read() { this._consume(0, true); }
  _localEnd() {
    this._step('finish');
    if (!this.writableEnded) this.end();
  }
  _upload(data, final, callback) {
    this._writeCallback = callback;
    try {
      this.session._op('data', this.id, data, final);
    } catch (err) {
      this._writeCallback = null;
      callback(err);
    }
  }
  _write(data, encoding, callback) {
    if (!this.headersSent && this.session.type === 0) this.respond();
    if (this._step('localEnd') || this._step('closed')) {
      callback(error('ERR_HTTP2_INVALID_STREAM', 'Stream is closed'));
      return;
    }
    if (!data.length) callback();
    else this._upload(data, 0, callback);
  }
  _final(callback) {
    if (!this.headersSent && this.session.type === 0) this.respond({}, { endStream: true });
    if (!this._step('finish')) callback();
    else this._upload(Buffer.alloc(0), this._waitTrailers ? 2 : 1, callback);
  }
  _written(final) {
    const cb = this._writeCallback;
    this._writeCallback = null;
    if (final === 2) {
      this._wantTrailers = true;
      if (!this.emit('wantTrailers')) this.sendTrailers({});
    }
    if (!cb) return;
    const socket = this.session.socket;
    if (socket.writableNeedDrain && !socket.destroyed) {
      const complete = () => {
        socket.removeListener('drain', complete);
        socket.removeListener('close', complete);
        cb();
      };
      socket.once('drain', complete);
      socket.once('close', complete);
    } else invoke(cb);
  }
  _closed(code) {
    if (!this._step('close')) return;
    clearTimeout(this._timer);
    this.rstCode = code;
    if (code) {
      this.aborted = true;
      this.emit('aborted');
    }
    const err = code && code !== 8 ? error('ERR_HTTP2_STREAM_ERROR', 'Stream closed with code ' + code) : undefined;
    if (this._writeCallback) {
      invoke(this._writeCallback, err);
      this._writeCallback = null;
    }
    if (code) this.destroy(err);
    else if (!this._step('remoteEnd')) this.push(null);
  }
  _destroy(err, callback) {
    clearTimeout(this._timer);
    if (!this.session.destroyed && !this._step('closed')) {
      this.session._op('reset', this.id, null, err ? 2 : 0);
    }
    callback(err);
  }
  close(code = 0, callback) {
    if (typeof code === 'function') { callback = code; code = 0; }
    if (callback) this.once('close', callback);
    if (!this._step('closed') && !this.session.destroyed) {
      this.session._op('reset', this.id, null, code);
    }
    if (!this.destroyed) this.destroy();
  }
  setTimeout(ms, callback) { return timer(this, ms, callback); }

  respondWithFile(path, headers = {}, options = {}) {
    sendFile(this, path, true, headers, options);
  }
  respondWithFD(fd, headers = {}, options = {}) {
    sendFile(this, fd, false, headers, options);
  }
  respond(fields = {}, options = {}) {
    if (this.session.type !== 0 || this._step('closed')) throw error('ERR_HTTP2_INVALID_STREAM', 'Unavailable stream');
    if (this.headersSent) throw error('ERR_HTTP2_HEADERS_SENT', 'Response already initiated');
    object(fields, 'headers');
    const headers = { ...fields };
    const code = headers[':status'] = +(headers[':status'] ?? 200);
    if (!Number.isInteger(code) || code < 200 || code > 599) {
      throw error('ERR_HTTP2_STATUS_INVALID', 'Invalid status code ' + code, RangeError);
    }
    if (options.sendDate !== false && !headers.date) headers.date = new Date().toUTCString();
    const end = !!options.endStream || !h2.bodyAllowed(this._request[':method'], code);
    const encoded = encode(headers, 'response');
    this._step('respond');
    this.sentHeaders = headers;
    this._waitTrailers = !!options.waitForTrailers;
    this.session._op('respond', this.id, encoded, +end);
    if (end) this._localEnd();
  }
  additionalHeaders(headers) {
    if (this.headersSent) throw error('ERR_HTTP2_HEADERS_AFTER_RESPOND', 'Response already initiated');
    const status = +headers[':status'];
    if (!Number.isInteger(status) || status < 100 || status >= 200 || status === 101) {
      throw error('ERR_HTTP2_INVALID_INFO_STATUS', 'Invalid informational status', RangeError);
    }
    this.session._op('inform', this.id, encode(headers, 'response'));
    (this.sentInfoHeaders ||= []).push(headers);
  }
  sendTrailers(headers) {
    if (this.sentTrailers) throw error('ERR_HTTP2_TRAILERS_ALREADY_SENT', 'Trailers already sent');
    if (!this._wantTrailers) throw error('ERR_HTTP2_TRAILERS_NOT_READY', 'Waiting for wantTrailers');
    this.session._op('trailers', this.id, encode(headers, 'trailers'));
    this.sentTrailers = headers;
    this._wantTrailers = false;
  }
  pushStream(headers, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    if (!this.pushAllowed) throw error('ERR_HTTP2_PUSH_DISABLED', 'Server push disabled');
    if (typeof callback !== 'function') throw invalid('callback');
    const fields = requestHeaders({ ':authority': this._request[':authority'], ...headers }, this.session);
    const id = this.session._op('push', this.id, encode(fields, 'request'));
    const stream = this.session._newStream(id, fields, true);
    stream._endReceived();
    stream.resume();
    invoke(callback, null, stream, fields, options?.endStream ? 1 : 0);
  }
}

// Use one bounded asynchronous read per stream. The next read starts only
// after nghttp2 accepted the previous one, even if the remote window was full.
// A path owns its descriptor, while respondWithFD borrows the caller's handle.
function sendFile(stream, input, owned, fields, options) {
  if (stream.session.type !== 0 || stream.destroyed || stream._step('closed')) {
    throw error('ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed');
  }
  if (stream.headersSent) throw error('ERR_HTTP2_HEADERS_SENT', 'Response has already been initiated.');
  object(fields, 'headers');
  object(options, 'options');
  const fs = R.builtins.fs;
  const handle = !owned && input && typeof input === 'object' &&
    typeof input.read === 'function' && typeof input.stat === 'function' ? input : null;
  if (!owned && !handle && !Number.isInteger(input)) {
    throw invalidType('fd', 'of type number or an instance of FileHandle', input);
  }
  const status = Number(fields[':status'] ?? 200);
  if (!h2.bodyAllowed('GET', status)) {
    throw error('ERR_HTTP2_PAYLOAD_FORBIDDEN', 'Responses with ' + status + ' status must not have a payload');
  }
  const headers = { ...fields };
  const range = { offset: options.offset ?? 0, length: options.length ?? -1 };
  function validate() {
    for (const name of ['offset', 'length', 'statCheck', 'onError']) {
      const number = name === 'offset' || name === 'length';
      const value = number ? range[name] : options[name];
      if (number ? Number.isSafeInteger(value) && value >= (name === 'offset' ? 0 : -1) :
          value === undefined || typeof value === 'function') continue;
      throw error('ERR_INVALID_ARG_VALUE', "The property 'options." + name +
        "' is invalid. Received " + R.builtins.util.inspect(value), TypeError);
    }
  }
  validate();
  let fd, stopped = false, busy = false;
  function cleanup() {
    stopped = true;
    stream.removeListener('close', cleanup);
    if (owned && fd !== undefined && !busy) {
      const current = fd;
      fd = undefined;
      fs.close(current, err => { if (err && !stream.destroyed) stream.destroy(err); });
    }
  }
  function completed(err) {
    busy = false;
    if (stopped || stream.destroyed) { cleanup(); return false; }
    if (!err) return true;
    cleanup();
    if (options.onError && !stream.headersSent) options.onError.call(stream, err);
    else stream.destroy(err);
    return false;
  }
  function next(err) {
    if (!completed(err)) return;
    if (!range.length) {
      cleanup();
      stream.end();
      return;
    }
    const buffer = Buffer.allocUnsafe(Math.min(65536, range.length));
    busy = true;
    const received = (err, count) => {
      if (!completed(err)) return;
      if (!count) {
        completed(error('ERR_HTTP2_SEND_FILE', 'Unexpected end of file'));
        return;
      }
      range.offset += count;
      range.length -= count;
      stream.write(buffer.subarray(0, count), next);
    };
    if (handle) {
      handle.read(buffer, 0, buffer.length, range.offset)
        .then(({ bytesRead }) => received(null, bytesRead), received);
    } else fs.read(fd, buffer, 0, buffer.length, range.offset, received);
  }
  function checked(err, stat) {
    if (!completed(err)) return;
    if (!stat.isFile()) {
      completed(error('ERR_HTTP2_SEND_FILE', 'Expected a regular file'));
      return;
    }
    try {
      if (options.statCheck?.call(stream, stat, headers, range) === false || stream.headersSent || stream.destroyed) {
        cleanup();
        return;
      }
      validate();
      range.length = h2.fileLength(stat.size, range.offset, range.length);
      if (owned) headers['content-length'] = String(range.length);
      stream.respond(headers, { waitForTrailers: options.waitForTrailers, sendDate: options.sendDate });
    } catch (err) {
      completed(err);
      return;
    }
    if (stream.writableEnded) cleanup();
    else next();
  }
  function opened(err, descriptor) {
    fd = err ? undefined : descriptor;
    if (!completed(err)) return;
    busy = true;
    if (handle) handle.stat().then(stat => checked(null, stat), checked);
    else fs.fstat(fd, checked);
  }
  stream.once('close', cleanup);
  busy = true;
  try {
    if (owned) fs.open(input, 'r', opened);
    else opened(null, handle ? handle.fd : input);
  } catch (err) {
    busy = false;
    cleanup();
    throw err;
  }
}

class Http2ServerRequest extends Readable {
  constructor(stream, headers, options = {}, rawHeaders = []) {
    super({ highWaterMark: stream.readableHighWaterMark });
    this.stream = stream;
    this.headers = headers;
    this.rawHeaders = rawHeaders;
    this.trailers = Object.create(null);
    this.rawTrailers = [];
    this.httpVersion = '2.0';
    this.httpVersionMajor = 2;
    this.httpVersionMinor = 0;
    this.socket = this.connection = stream.session.socket;
    this.method = headers[':method'];
    this.authority = headers[':authority'] || headers.host;
    this.scheme = headers[':scheme'];
    this.url = headers[':path'];
    this.aborted = this.complete = false;
    stream.pause();
    stream.on('data', chunk => { if (!this.push(chunk)) stream.pause(); });
    stream.on('end', () => { this.complete = true; this.push(null); });
    stream.on('trailers', (fields, flags, raw) => { this.trailers = fields; this.rawTrailers = raw; });
    stream.on('aborted', () => { this.aborted = true; this.emit('aborted'); });
    stream.on('error', err => this.destroy(this.listenerCount('error') ? err : undefined));
    stream.on('close', () => { if (!this.complete && stream.aborted) this.destroy(); });
  }
  _read() { this.stream.resume(); }
  setTimeout(ms, cb) { this.stream.setTimeout(ms, cb); return this; }
}

class Http2ServerResponse extends http.OutgoingMessage {
  constructor(stream, options = {}) {
    super(options);
    this.stream = stream;
    this.socket = stream.session.socket;
    this.statusCode = 200;
    this.sendDate = true;
    this._trailers = Object.create(null);
    stream.on('finish', () => {
      this._done = true;
      this.emit('finish');
    });
    stream.on('close', () => {
      this._closed = this.destroyed = true;
      this.emit('close');
    });
    stream.on('drain', () => this.emit('drain'));
    stream.on('wantTrailers', () => stream.sendTrailers(this._trailers));
  }
  get writableLength() { return this.stream.writableLength; }
  get statusCode() { return this._status; }
  set statusCode(value) {
    const status = Number(value);
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw error('ERR_HTTP2_STATUS_INVALID', 'Invalid status code ' + status, RangeError);
    }
    if (status < 200) {
      throw error('ERR_HTTP2_INFO_STATUS_NOT_ALLOWED', 'Informational status is not a final response', RangeError);
    }
    this._status = status;
  }
  get writableNeedDrain() { return this.stream.writableNeedDrain; }
  get writableCorked() { return this.stream.writableCorked; }
  get writableHighWaterMark() { return this.stream.writableHighWaterMark; }
  setTrailer(name, value) {
    http.validateHeaderName(name);
    http.validateHeaderValue(name, value);
    this._trailers[name.toLowerCase()] = value;
  }
  addTrailers(headers) { for (const [k, v] of Object.entries(headers)) this.setTrailer(k, v); }
  writeHead(code, reason, headers) {
    if (this.headersSent) throw error('ERR_HTTP2_HEADERS_SENT', 'Response already initiated');
    this.statusCode = Number(code);
    if (typeof reason === 'object') headers = reason;
    if (headers) {
      const written = new Set();
      for (const [name, value] of R.httpInternals.pairs(headers)) {
        const field = name.toLowerCase();
        if (written.has(field)) this.appendHeader(name, value);
        else this.setHeader(name, value);
        written.add(field);
      }
    }
    this.stream.respond({ ':status': this.statusCode, ...this.getHeaders() },
      { waitForTrailers: true, sendDate: this.sendDate });
    this._header = true;
    return this;
  }
  flushHeaders() { if (!this.headersSent) this.writeHead(this.statusCode); }
  write(chunk, enc, cb) {
    this.flushHeaders();
    return this.stream.write(chunk, enc, cb);
  }
  end(data, enc, cb) {
    this.flushHeaders();
    this.finished = true;
    if (this.stream.writableEnded) {
      const callback = typeof data === 'function' ? data : typeof enc === 'function' ? enc : cb;
      if (callback) this.stream.once('finish', callback);
    } else {
      this.stream.end(data, enc, cb);
    }
    return this;
  }
  writeInformation(status, headers = {}, cb) {
    if (typeof headers === 'function') { cb = headers; headers = {}; }
    this.stream.additionalHeaders({ ...headers, ':status': status });
    invoke(cb);
  }
  writeContinue() { this.writeInformation(100); return true; }
  writeEarlyHints(hints, cb) { this.writeInformation(103, hints, cb); }
  createPushResponse(headers, cb) {
    this.stream.pushStream(headers, (err, stream) => cb(err, stream && new Http2ServerResponse(stream)));
  }
  cork() { this.stream.cork(); }
  uncork() { this.stream.uncork(); }
  destroy(err) { this.stream.destroy(err); return this; }
  setTimeout(ms, cb) { this.stream.setTimeout(ms, cb); return this; }
}

function connect(authority, options = {}, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  const url = typeof authority === 'string' ? new URL(authority) : authority;
  const protocol = url.protocol || 'https:';
  if (protocol !== 'http:' && protocol !== 'https:') throw error('ERR_HTTP2_UNSUPPORTED_PROTOCOL', 'Invalid URL protocol');
  const secure = protocol === 'https:';
  const hostname = (url.hostname || url.host || 'localhost').replace(/^\[|\]$/g, '');
  const config = { ...options, host: hostname, port: +(url.port || (secure ? 443 : 80)) };
  if (secure) {
    config.ALPNProtocols = ['h2'];
    if (!net.isIP(hostname)) config.servername ??= hostname;
  }
  let socket;
  if (options.createConnection) socket = options.createConnection(url, config);
  else if (secure) {
    if (!R.builtins.tls) R.unsupported('http2.connect(https:) requires TLS');
    socket = R.builtins.tls.connect(config);
  } else socket = net.connect(config);
  const authorityName = hostname.includes(':') ? '[' + hostname + ']' : hostname;
  const session = new Http2Session(socket, null, options, authorityName + ':' + config.port, secure);
  if (cb) session.once('connect', cb);
  return session;
}

function performServerHandshake(socket, options = {}) {
  return new Http2Session(socket, true, options, '', !!socket.encrypted);
}
function dispatch(server, session, options, stream, fields, flags, raw) {
  server.emit('stream', stream, fields, flags, raw);
  if (!server.listenerCount('request') && !server.listenerCount('checkContinue') && !server.listenerCount('connect')) return;
  const Request = options.Http2ServerRequest || Http2ServerRequest;
  const Response = options.Http2ServerResponse || Http2ServerResponse;
  const req = new Request(stream, fields, options, raw);
  const res = new Response(stream, options);
  res.req = req;
  res.once('finish', () => { if (!req.readableEnded && !req.readableFlowing) req.resume(); });
  if (req.method === 'CONNECT') {
    if (!server.emit('connect', req, res)) { res.statusCode = 405; res.end(); }
    return;
  }
  if (fields.expect && fields.expect.toLowerCase() === '100-continue') {
    if (server.emit('checkContinue', req, res)) return;
    res.writeContinue();
  }
  server.emit('request', req, res);
}
function makeServer(secure, options, listener) {
  if (!secure && typeof options === 'function') { listener = options; options = {}; }
  if (options === undefined) options = {};
  object(options, 'options');
  if (options.settings !== undefined) {
    object(options.settings, 'options.settings');
    getPackedSettings(options.settings);
  }
  for (const name of ['maxSessionInvalidFrames', 'maxSessionRejectedStreams']) {
    if (options[name] !== undefined && (!Number.isSafeInteger(options[name]) || options[name] < 0)) {
      throw error('ERR_OUT_OF_RANGE', 'Invalid ' + name, RangeError);
    }
  }
  const transport = secure ? R.builtins.tls : net;
  if (!transport) R.unsupported('http2.createSecureServer requires TLS');
  const config = { ...options, allowHalfOpen: true };
  const http1 = secure && !!options.allowHTTP1;
  if (secure && !config.ALPNCallback) config.ALPNProtocols = http1 ? ['h2', 'http/1.1'] : ['h2'];
  const server = transport.createServer(config);
  if (http1) {
    // Both ALPN outcomes share the same listener. This keeps upgrades and
    // checkContinue on the public server, including idle socket accounting.
    R.httpInternals.configureServer.call(server, options);
    server.closeIdleConnections = http.Server.prototype.closeIdleConnections;
    server.closeAllConnections = http.Server.prototype.closeAllConnections;
    server.close = http.Server.prototype.close;
  }
  // Only retain session options after the TLS layer has created its context.
  options = server[serverOptions] = {
    settings: { ...options.settings },
    Http2ServerRequest: options.Http2ServerRequest, Http2ServerResponse: options.Http2ServerResponse,
    maxOutstandingPings: options.maxOutstandingPings,
  };
  server.timeout = 0;
  server.setTimeout = function (ms, cb) {
    if (cb !== undefined && typeof cb !== 'function') throw invalid('callback');
    this.timeout = ms;
    if (cb) this.on('timeout', cb);
    return this;
  };
  server.updateSettings = values => {
    getPackedSettings(values);
    options.settings = { ...options.settings, ...values };
  };
  if (listener) server.on('request', listener);
  server.on(secure ? 'secureConnection' : 'connection', socket => {
    if (secure && socket.alpnProtocol !== 'h2') {
      if (http1 && (!socket.alpnProtocol || socket.alpnProtocol === 'http/1.1')) {
        http._connectionListener.call(server, socket);
      }
      else if (!server.emit('unknownProtocol', socket)) socket.destroy();
      return;
    }
    const session = performServerHandshake(socket, options);
    session.on('stream', (stream, headers, flags, raw) =>
      dispatch(server, session, options, stream, headers, flags, raw));
    session.on('error', err => server.emit('sessionError', err, session));
    if (server.timeout) session.setTimeout(server.timeout, () => {
      if (!server.emit('timeout', session)) session.destroy();
    });
    server.emit('session', session);
  });
  return server;
}

R.builtins.http2 = {
  constants, sensitiveHeaders, getDefaultSettings, getPackedSettings, getUnpackedSettings,
  Http2ServerRequest, Http2ServerResponse, connect, performServerHandshake,
  createServer(options, listener) { return makeServer(false, options, listener); },
  createSecureServer(options, listener) { return makeServer(true, options, listener); },
};
