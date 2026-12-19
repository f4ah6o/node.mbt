// The transport is an ordinary JS Duplex (net or TLS). A native step consumes
// wire bytes or an outbound operation and returns a batch of frames and events.
// Dispatch happens after nghttp2 has returned, so user code may respond inline.
const h2 = R.http2Codec;
const { EventEmitter } = R.builtins.events;
const { Duplex, Readable } = R.builtins.stream;
const http = R.builtins.http;
const net = R.builtins.net;
const { channel } = R.builtins.diagnostics_channel;
const diagnostics = ['server', 'client'].map(role => {
  const channels = Object.create(null);
  const names = ['created', 'start', 'finish', 'close', 'error'];
  if (role === 'client') names.push('bodyChunkSent', 'bodySent');
  for (const name of names) channels[name] = channel('http2.' + role + '.stream.' + name);
  return channels;
});
const sensitiveHeaders = Symbol('sensitiveHeaders');
const handle = Symbol('http2.session');
const flow = Symbol('http2.flow');
const budget = Symbol('http2.budget');
const inbound = Symbol('http2.inbound');
const transport = Symbol('http2.transport');
const asyncContext = Symbol('http2.asyncContext');
const timing = Symbol('http2.timing');
const ending = Symbol('http2.ending');
const socketViews = new WeakMap();
const serverOptions = Symbol('options');
const settingsNames = [null, 'headerTableSize', 'enablePush', 'maxConcurrentStreams',
  'initialWindowSize', 'maxFrameSize', 'maxHeaderListSize', null, 'enableConnectProtocol'];
const constants = Object.defineProperties(H.h2Constants, {
  STREAM_OPTION_EMPTY_PAYLOAD: { value: 1 },
  STREAM_OPTION_GET_TRAILERS: { value: 2 },
});
Object.assign(constants, {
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
const errorNames = ('NO_ERROR PROTOCOL_ERROR INTERNAL_ERROR FLOW_CONTROL_ERROR SETTINGS_TIMEOUT ' +
  'STREAM_CLOSED FRAME_SIZE_ERROR REFUSED_STREAM CANCEL COMPRESSION_ERROR CONNECT_ERROR ' +
  'ENHANCE_YOUR_CALM INADEQUATE_SECURITY HTTP_1_1_REQUIRED').split(' ');
errorNames.forEach((name, value) => { constants['NGHTTP2_' + name] = value; });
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
for (const name of Object.keys(constants)) {
  Object.defineProperty(constants, name, { writable: false, configurable: false });
}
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
function settingsSnapshot(state) {
  const result = Object.create(null);
  h2.readSettings(state, (id, value) => {
    if (id === 6) result.maxHeaderListSize = value;
    setValue(result, id, value, false);
  });
  return result;
}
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
  const privateNames = new Set((fields[sensitiveHeaders] || []).map(name => name.toLowerCase()));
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
  let size = 0;
  headers[sensitiveHeaders] = [];
  for (let i = 0; i < fields.length; i += 3) {
    const name = fields[i];
    const text = Buffer.from(fields[i + 1]).toString('latin1');
    size += name.length + text.length + 32;
    raw.push(name, text);
    if (fields[i + 2]) headers[sensitiveHeaders].push(name);
    const mode = h2.fieldMode(name);
    if (mode === 'status') headers[name] ??= +text;
    else if (mode === 'array') (headers[name] ||= []).push(text);
    else if (headers[name] === undefined) headers[name] = text;
    else if (mode !== 'first') headers[name] += mode + text;
  }
  return [headers, raw, size];
}

function headerMap(input) {
  if (!input || typeof input !== 'object') {
    throw invalidType('headers', 'an instance of Array or Object', input);
  }
  const fields = Object.create(null);
  if (!Array.isArray(input)) return Object.assign(fields, input);
  for (let i = 0; i + 1 < input.length; i += 2) {
    const key = input[i], value = input[i + 1];
    if (typeof key !== 'string') throw invalid('header name');
    if (fields[key] === undefined) fields[key] = value;
    else fields[key] = [].concat(fields[key], value);
  }
  if (input[sensitiveHeaders]) fields[sensitiveHeaders] = input[sensitiveHeaders];
  return fields;
}
function requestHeaders(input, session, defaultAuthority = session._authority) {
  const fields = headerMap(input);
  const method = fields[':method'] ?? 'GET';
  const kind = h2.requestKind(method, !!fields[':protocol'], fields[':authority'] !== undefined,
    fields[':scheme'] !== undefined, fields[':path'] !== undefined);
  if (kind === 'tunnel') return fields;
  if (kind === 'ERR_HTTP2_CONNECT_AUTHORITY') {
    throw error(kind, ':authority header is required for CONNECT requests');
  }
  if (kind !== 'request') {
    const field = kind === 'ERR_HTTP2_CONNECT_SCHEME' ? ':scheme' : ':path';
    throw error(kind, 'The ' + field + ' header is forbidden for CONNECT requests');
  }
  const defaults = Object.create(null);
  if (fields[':method'] === undefined) defaults[':method'] = method;
  if (fields[':authority'] === undefined && (Array.isArray(input) || fields.host === undefined)) {
    defaults[':authority'] = defaultAuthority;
  }
  if (fields[':scheme'] === undefined) defaults[':scheme'] = session._secure ? 'https' : 'http';
  if (fields[':path'] === undefined) defaults[':path'] = '/';
  return Array.isArray(input) ? Object.assign(defaults, fields) : Object.assign(fields, defaults);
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
function completeOperation(pending, ...args) {
  if (!pending.cb) return pending.resource.emitDestroy();
  process.nextTick(() => {
    try { pending.resource.runInAsyncScope(pending.cb, undefined, ...args); }
    finally { pending.resource.emitDestroy(); }
  });
}

function advertisedOrigin(value, altsvc) {
  const origin = typeof value === 'string' ? new URL(value).origin : value?.origin;
  if (typeof origin !== 'string') throw invalid(altsvc ? 'originOrStream' : 'origin');
  if (!origin || origin === 'null') {
    if (altsvc) throw error('ERR_HTTP2_ALTSVC_INVALID_ORIGIN',
      'HTTP/2 ALTSVC frames require a valid origin', TypeError);
    throw error('ERR_HTTP2_INVALID_ORIGIN', 'HTTP/2 ORIGIN frames require a valid origin', TypeError);
  }
  return origin;
}
function secureOrigin(socket, authority) {
  const host = socket.servername || socket.remoteAddress;
  const name = host && net.isIP(host) === 6 ? '[' + host + ']' : host;
  const address = name ? name + (socket.remotePort ? ':' + socket.remotePort : '') : authority;
  if (!address) return '';
  try { return new URL('https://' + address).origin; } catch { return ''; }
}
function sessionOptions(options) {
  if (options.strictSingleValueFields !== undefined) {
    if (typeof options.strictSingleValueFields !== 'boolean') {
      throw invalidType('options.strictSingleValueFields', 'of type boolean', options.strictSingleValueFields);
    }
    if (!options.strictSingleValueFields) R.unsupported('http2.strictSingleValueFields=false (strict fields only)');
  }
  const window = options.connectionWindowSize;
  if (window !== undefined) {
    if (typeof window !== 'number') throw invalidType('options.connectionWindowSize', 'of type number', window);
    if (!Number.isInteger(window) || window < 1 || window > constants.MAX_INITIAL_WINDOW_SIZE) {
      throw error('ERR_OUT_OF_RANGE', 'The value of "options.connectionWindowSize" is out of range. ' +
        'It must be >= 1 && <= 2147483647. Received ' + window, RangeError);
    }
  }
  const remote = options.remoteCustomSettings;
  if (remote !== undefined) {
    if (!Array.isArray(remote)) throw invalidType('options.remoteCustomSettings', 'an instance of Array', remote);
    if (remote.length > 10) {
      throw error('ERR_HTTP2_TOO_MANY_CUSTOM_SETTINGS', 'Number of custom settings exceeds MAX_ADDITIONAL_SETTINGS');
    }
  }
}
const transportLimits = ['maxHeaderListPairs', 'maxSettings', 'maxReservedRemoteStreams',
  'peerMaxConcurrentStreams', 'maxDeflateDynamicTableSize', 'maxSendHeaderBlockLength'];
function transportLimit(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff ? value : undefined;
}

// HTTP/2 multiplexes streams on a single transport. A socket handed to an
// application must not write bytes directly to that transport or change the
// parser's flow control. Compatibility requests route stream operations to
// their own stream while exposing connection information such as TLS/ALPN.
const sessionBlocked = new Set([
  'read', 'write', 'end', 'pause', 'resume', 'emit', 'setKeepAlive', 'setNoDelay', 'setEncoding',
]);
const streamBlocked = new Set(['read', 'write', 'pause', 'resume']);
const streamSocketMethods = new Set(['on', 'once', 'end', 'destroy', 'emit', 'readable', 'writable', 'destroyed']);
function socketView(owner, compatibility = false) {
  const cached = socketViews.get(owner);
  if (cached) return cached;
  const session = compatibility ? owner.session : owner;
  if (!session?.[transport]) return;
  const blocked = compatibility ? streamBlocked : sessionBlocked;
  const prototype = Object.getPrototypeOf(session[transport]);
  function receiver(name) {
    if (blocked.has(name)) {
      throw error('ERR_HTTP2_NO_SOCKET_MANIPULATION', 'HTTP/2 sockets should not be directly manipulated');
    }
    if (name === 'setTimeout' || (!compatibility && name === 'destroy')) return session;
    if (compatibility && (!owner.session || streamSocketMethods.has(name))) return owner;
    if (session[transport]) return session[transport];
    if (!compatibility) throw error('ERR_HTTP2_SOCKET_UNBOUND', 'HTTP/2 socket is no longer bound to a session');
  }
  const view = new Proxy(Object.create(prototype), {
    get(_, name) {
      const object = receiver(name);
      const value = object?.[name];
      return typeof value === 'function' ? value.bind(object) : value;
    },
    set(_, name, value) {
      const object = receiver(name);
      return !!object && Reflect.set(object, name, value);
    },
    has(_, name) {
      return (compatibility && name in owner) || name in (session[transport] || {});
    },
  });
  socketViews.set(owner, view);
  return view;
}

class Http2Session extends EventEmitter {
  constructor(socket, server, options, authority, encrypted) {
    super();
    this.type = server ? 0 : 1;
    this._server = server === true ? undefined : server;
    this._authority = authority;
    this._options = { maxOutstandingPings: options.maxOutstandingPings };
    const mb = options.maxSessionMemory;
    this[budget] = h2.budget(typeof mb === 'number' ? Math.max(1, mb) >>> 0 : 10);
    this._inboundPaused = false;
    this.goawayCode = this.goawayLastStreamID = 0;
    this._streams = new Map();
    this._pendingStreams = new Map();
    this._settings = [];
    this._remoteKeys = new Set((options.remoteCustomSettings || []).map(Number));
    this._pings = [];
    this._eventsPending = [];
    this._dispatching = false;
    this._outbound = [];
    this._flush = null;
    this._peerDone = false;
    this.connecting = true;
    this.closed = this.destroyed = false;
    this[transport] = socket;
    this._nativeTransport = socket instanceof net.Socket;
    this._secure = encrypted;
    if (typeof socket.setNoDelay === 'function') socket.setNoDelay();
    if (typeof socket.disableRenegotiation === 'function') socket.disableRenegotiation();
    this._localValues = h2.newSettings(false, 0);
    this._peerValues = h2.newSettings(true, transportLimit(options.peerMaxConcurrentStreams) ?? 100);
    const padding = typeof options.paddingStrategy === 'number' ? options.paddingStrategy >>> 0 : 0;
    this[handle] = H.h2Open(this.type === 0, ...transportLimits.map(key => transportLimit(options[key])), padding);
    this[asyncContext] = R.createAsyncResource('HTTP2SESSION', this);
    const stop = R.startPerformanceEntry?.('http2', 'Http2Session');
    if (stop) this[timing] = { stop, metrics: h2.metrics(), pingRTT: 0 };
    socket.on('error', err => this.destroy(err));
    socket.on('close', () => {
      if (!this._finished) this[asyncContext].runInAsyncScope(this._finish, this);
    });
    socket.on('end', () => {
      this._peerDone = true;
      if (this._streams.size || this._pendingStreams.size) this.destroy();
      else this._endTransport();
    });
    socket.on('data', chunk => this._op('recv', 0, chunk));
    const start = (deferNotification = false) => {
      if (this.destroyed || !this.connecting) return;
      if (encrypted) {
        this.alpnProtocol = socket.alpnProtocol;
        if (this.alpnProtocol !== 'h2') {
          this.destroy(error('ERR_HTTP2_ERROR', 'HTTP/2 was not negotiated'));
          return;
        }
        this._origins = h2.newOrigins(secureOrigin(socket, authority), options.maxOriginSetSize ?? 128);
      } else this.alpnProtocol = 'h2c';
      this.encrypted = encrypted;
      this.connecting = false;
      for (const [frame, done] of this._outbound) socket.write(frame, done);
      this._outbound = [];
      if (deferNotification) process.nextTick(() => this.emit('connect', this, socket));
      else this.emit('connect', this, socket);
      // A cancelled request must never consume an ID or reach the peer while
      // TCP or TLS is still connecting.
      for (const [stream, request] of this._pendingStreams) {
        this._pendingStreams.delete(stream);
        if (stream.destroyed) continue;
        if (this.closed) {
          stream.destroy(error('ERR_HTTP2_GOAWAY_SESSION', 'This session is closing'));
          continue;
        }
        try {
          stream.id = this._op('request', 0, request.fields, +request.end);
        } catch (err) {
          stream.destroy(err);
          continue;
        }
        this._streams.set(stream.id, stream);
        stream[asyncContext].runInAsyncScope(stream._ready, stream);
      }
      this._maybeEnd();
    };
    if (this.type === 0) start();
    else if ((this._nativeTransport && socket.connecting) || (encrypted && !socket.alpnProtocol)) {
      socket.once(encrypted ? 'secureConnect' : 'connect', start);
    } else start(true);
    this.settings(options.settings);
    if (this.connecting) this._settings[0].initial = true;
    if (options.connectionWindowSize !== undefined) this.setLocalWindowSize(options.connectionWindowSize);
  }

  get pendingSettingsAck() {
    const queuedInitial = this.connecting && this._settings[0]?.initial;
    return this._unacknowledged || this._settings.length > (queuedInitial ? 1 : 0);
  }
  get localSettings() {
    if (this.connecting) return {};
    return this._localView ||= settingsSnapshot(this._localValues);
  }
  get remoteSettings() {
    if (this.connecting || this.destroyed) return {};
    return this._peerView ||= settingsSnapshot(this._peerValues);
  }
  get socket() { return this[transport] && socketView(this); }
  get originSet() { return this._origins && h2.originSnapshot(this._origins); }
  get state() {
    return this[handle] && !this.connecting ? H.h2State(this[handle], 0) : {};
  }
  setTimeout(ms, callback) { return timer(this, ms, callback); }
  ref() { this[transport]?.ref?.(); }
  unref() { this[transport]?.unref?.(); }

  _op(operation, id, payload, flags = 0) {
    if (!this[handle]) return;
    let result;
    try {
      const capacity = operation === 'recv' ? h2.available(this[budget]) : 0;
      result = H.h2Step(this[handle], operation, id, payload, flags, capacity);
    } catch (err) {
      err.code ||= 'ERR_HTTP2_ERROR';
      if (operation !== 'recv') throw err;
      this.destroy(err);
      return;
    }
    const [rc, frames, events, active] = result;
    if (frames.length) {
      this._timer?.refresh();
      // nghttp2 has consumed the upload, but a Duplex can still be writing
      // those frames. Each completion waits for its own batch, not subsequent
      // streams sharing the same transport.
      const batch = this._flush = [];
      const written = err => {
        if (this._flush === batch) this._flush = null;
        for (const done of batch) done(err);
      };
      for (let i = 0; i < frames.length; i++) {
        const data = Buffer.from(frames[i]);
        const done = i + 1 === frames.length ? written : undefined;
        if (this.connecting) this._outbound.push([data, done]);
        else if (this[transport]?.writable) this[transport].write(data, done);
        else if (done) done();
      }
    }
    for (const event of events) {
      // A local header limit can close a just-allocated stream before
      // _newStream() has published it and the application attached listeners.
      if ((operation === 'request' || operation === 'push') && event[1] === rc && event[0] === 'close') {
        process.nextTick(() => { if (!this.destroyed) this._dispatchEvent(event); });
      } else this._eventsPending.push(event);
    }
    if (!this._dispatching) {
      this._dispatching = true;
      try {
        for (let i = 0; i < this._eventsPending.length && !this.destroyed; i++) {
          if (this._nativeTransport && this[transport]?.destroyed) break;
          this._dispatchEvent(this._eventsPending[i]);
        }
      } finally {
        this._eventsPending.length = 0;
        this._dispatching = false;
      }
      if (!active && !this.connecting) this._endTransport();
    }
    return rc;
  }

  _dispatchEvent(event) {
    // A single read can contain frames from unrelated requests. Select the
    // associated resource for each frame, including trailing HEADERS.
    const [kind, id, flags] = event;
    const settings = kind === 'settings' && (flags & 1) ? this._settings[0] : null;
    const stream = id && kind !== 'goaway' && kind !== 'altsvc' ? this._streams.get(id) : null;
    const context = settings?.resource || stream?.[asyncContext] || this[asyncContext];
    try { context.runInAsyncScope(this._handleEvent, this, ...event); }
    finally { settings?.resource.emitDestroy(); }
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
          h2.unpack(pending.packed, (id, value) => h2.storeSetting(this._localValues, id, value));
          const current = this._localView = settingsSnapshot(this._localValues);
          const callback = pending.cb;
          if (callback) callback(null, current, H.now() - pending.start);
          this.emit('localSettings', current);
        } else {
          h2.beginSettings(this._peerValues);
          for (let i = 0; i < data.length; i += 2) {
            if (settingsNames[data[i]] || this._remoteKeys.has(data[i])) {
              h2.storeSetting(this._peerValues, data[i], data[i + 1]);
            }
          }
          this._peerView = undefined;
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
            const elapsed = H.now() - pending.start;
            if (this[timing]) this[timing].pingRTT = Math.round(elapsed * 1e6);
            completeOperation(pending, null, elapsed, bytes);
          }
        } else this.emit('ping', bytes);
        break;
      }
      case 'altsvc':
        if (this.type === 1) this.emit('altsvc', Buffer.from(data[0]).toString('latin1'), data[1], id);
        break;
      case 'origin':
        if (this.type !== 1 || !this.encrypted || !this._origins) break;
        if (!h2.mergeOrigins(this._origins, data)) {
          this.destroy(error('ERR_HTTP2_TOO_MANY_ORIGINS', 'Maximum number of origins exceeded'));
        } else this.emit('origin', data);
        break;
      case 'goaway':
        this._peerDone = true;
        this.goawayCode = flags;
        this.goawayLastStreamID = id;
        this.emit('goaway', flags, id, Buffer.from(data));
        if (flags) this.destroy(error('ERR_HTTP2_SESSION_ERROR', 'GOAWAY ' + flags));
        else if (this.closed) this._maybeEnd();
        else this.close();
        break;
      case 'promise': {
        const [fields, raw, size] = decode(data);
        stream = this._newStream(id, fields, true);
        h2.retainHeaders(stream[inbound], size);
        stream._announce('created');
        stream._announce('start');
        stream._localEnd();
        this.emit('stream', stream, fields, 4, raw);
        break;
      }
      case 'headers': {
        const [fields, raw, size] = decode(data);
        if (!stream && this.type === 0) {
          stream = this._newStream(id, fields, false);
          h2.retainHeaders(stream[inbound], size);
          stream.endAfterHeaders = !!(flags & 1);
          stream._step('receive');
          stream._announce('created');
          stream._announce('start');
          this.emit('stream', stream, fields, flags, raw);
        } else if (stream && stream[inbound]) {
          h2.retainHeaders(stream[inbound], size);
          if (stream[timing]) h2.record(stream[timing].metrics, 'headers', 0, H.now());
          if (stream._step('received')) {
            stream.emit('trailers', fields, flags, raw);
          } else if (fields[':status'] < 200) {
            if (fields[':status'] === 100) stream.emit('continue');
            stream.emit('headers', fields, flags, raw);
          } else {
            stream._step('receive');
            if (fields[':status'] === 421 && this._origins) {
              const requested = stream._request;
              const host = requested[':authority'] || requested.host;
              if (host) {
                try {
                  const origin = new URL(requested[':scheme'] + '://' + host).origin;
                  h2.forgetOrigin(this._origins, origin);
                } catch { /* A non-URL request target has no registered origin. */ }
              }
            }
            const finish = diagnostics[1].finish;
            if (finish.hasSubscribers) finish.publish({ stream, headers: fields, flags });
            stream.emit(stream._promised ? 'push' : 'response', fields, flags, raw);
          }
        }
        if (flags & 1) stream?._endReceived();
        // Native socket reads deliver DATA callbacks between frames. Custom
        // JS Duplex transports dispatch the batch, then resume queued reads.
        else if (this._nativeTransport && stream?.readableFlowing && !this[transport]?.destroyed) stream.read(0);
        break;
      }
      case 'data': {
        const chunk = Buffer.from(data);
        this._op('credit', 0, null, chunk.length);
        if (stream && !stream.destroyed) {
          if (stream[timing]) h2.record(stream[timing].metrics, 'read', chunk.length, H.now());
          stream._consume(chunk.length, stream.push(chunk));
          stream._account(chunk.length);
        }
        break;
      }
      case 'end': stream?._endReceived(); break;
      case 'sent':
        if (stream?.[timing]) h2.record(stream[timing].metrics, 'sent', data, H.now());
        stream?._written(flags);
        break;
      case 'close':
        this._streams.delete(id);
        stream?._closed(flags);
        this._maybeEnd();
        break;
    }
  }

  _newStream(id, headers, promised) {
    const Stream = this.type === 0 ? ServerHttp2Stream : ClientHttp2Stream;
    const stream = new Stream(this, id, headers, promised);
    this._streams.set(id, stream);
    if (!this.connecting) stream._ready();
    return stream;
  }
  settings(values = {}, cb) {
    if (this.destroyed) throw error('ERR_HTTP2_INVALID_SESSION', 'Closed session');
    const packed = getPackedSettings(values);
    if (cb && typeof cb !== 'function') throw invalid('callback');
    const pending = { packed, cb, start: H.now(), resource: R.createAsyncResource('HTTP2SETTINGS', {}) };
    if (values.customSettings) {
      h2.unpack(packed, (id, value) => {
        if (!settingsNames[id]) h2.storeSetting(this._localValues, id, value);
      });
    }
    this._settings.push(pending);
    this._op('settings', 0, packed);
  }
  ping(payload, cb) {
    if (this.destroyed) throw error('ERR_HTTP2_INVALID_SESSION', 'Closed session');
    if (typeof payload === 'function') { cb = payload; payload = Buffer.alloc(8); }
    if (typeof cb !== 'function') throw invalid('callback');
    const data = Buffer.from(bytes(payload, 'payload'));
    if (data.length !== 8) throw error('ERR_HTTP2_PING_LENGTH', 'PING payload must be 8 bytes', RangeError);
    if (this.connecting || this.closed) {
      invoke(cb, error('ERR_HTTP2_PING_CANCEL', 'PING cancelled'));
      return;
    }
    if (this._pings.length >= (this._options.maxOutstandingPings ?? 10)) {
      invoke(cb, error('ERR_HTTP2_PING_CANCEL', 'PING cancelled'));
      return false;
    }
    this._pings.push({ bytes: data, cb, start: H.now(), resource: R.createAsyncResource('HTTP2PING', {}) });
    this._op('ping', 0, data);
    return true;
  }
  setLocalWindowSize(size) {
    if (this.destroyed) throw error('ERR_HTTP2_INVALID_SESSION', 'Closed session');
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
    if (this.closed || this.destroyed) return;
    this.closed = true;
    this.goaway();
    this._maybeEnd();
  }
  _maybeEnd() {
    if (this.closed && !this.connecting && !this._pendingStreams.size && !this._streams.size) {
      this._endTransport();
    }
  }
  _endTransport(elapsed = false) {
    if (this.destroyed || this._ending || !this[transport]?.writable) return;
    // Let the GOAWAY write complete before shutting down the TLS transport.
    // A final DATA frame can be in that same batch.
    const action = h2.shutdown(!!this._flush, this.closed, this.type === 1 && this._secure, this._peerDone, elapsed);
    if (action === 'flush') {
      this._ending = true;
      this._flush.push(err => {
        this._ending = false;
        if (err) this.destroy(err);
        else this._endTransport(elapsed);
      });
    } else if (action === 'awaitPeer') {
      this._shutdownTimer ||= setTimeout(() => this._endTransport(true), 1000).unref();
    } else {
      clearTimeout(this._shutdownTimer);
      this[transport].end();
    }
  }
  destroy(err, code) {
    if (this.destroyed) return;
    if (typeof err === 'number') { code = err; err = undefined; }
    this.destroyed = true;
    this._destroyError = err;
    if (this[handle] && !this[transport].destroyed) {
      this._op('close', 0, null, code ?? (err ? 2 : 0));
    }
    this[transport]?.destroy();
    this[asyncContext].runInAsyncScope(this._finish, this);
  }
  _finish() {
    if (this._finished) return;
    const requested = this.destroyed;
    const reason = this._destroyError;
    const pendingSocket = this.connecting && requested && !reason && this.type === 1 ?
      this[transport] : undefined;
    this._finished = this.destroyed = true;
    this._unacknowledged = this.pendingSettingsAck;
    if (this.connecting) this[transport] = undefined;
    clearTimeout(this._timer);
    clearTimeout(this._shutdownTimer);
    const wire = this[timing] && this[handle] && H.h2State(this[handle], -1);
    if (this[handle]) H.h2Close(this[handle]);
    this[handle] = null;
    for (const stream of this._streams.values()) {
      if (requested) stream[asyncContext].runInAsyncScope(stream.destroy, stream, reason);
      else stream[asyncContext].runInAsyncScope(stream._closed, stream, 8);
    }
    this._streams.clear();
    for (const stream of this._pendingStreams.keys()) {
      const cancel = error('ERR_HTTP2_STREAM_CANCEL', 'The pending stream has been canceled');
      if (reason) cancel.cause = reason;
      stream[asyncContext].runInAsyncScope(stream.destroy, stream, cancel);
    }
    this._pendingStreams.clear();
    if (wire) {
      const { stop, metrics, pingRTT } = this[timing];
      const { maxConcurrentStreams, streamAverageDuration, streamCount } = h2.sessionStats(metrics);
      stop({ ...wire, maxConcurrentStreams, pingRTT, streamAverageDuration, streamCount,
        type: this.type === 0 ? 'server' : 'client' });
      this[timing] = undefined;
    }
    for (const p of this._pings) completeOperation(p, error('ERR_HTTP2_PING_CANCEL', 'PING cancelled'));
    for (const p of this._settings) completeOperation(p, error('ERR_HTTP2_SETTINGS_CANCEL', 'SETTINGS cancelled'));
    this._pings.length = this._settings.length = this._outbound.length = 0;
    this._flush = null;
    // Let each stream report its own failure and close before the session
    // notifies listeners. GOAWAY (closed) and teardown (destroyed) differ.
    if (reason) process.nextTick(() => this.emit('error', reason));
    // Explicit cancellation during connection also releases the listeners
    // waiting for connect. The socket is already destroyed and no negotiated
    // protocol is exposed. Connection failures only use the error path.
    else if (pendingSocket) process.nextTick(() => this.emit('connect', this, pendingSocket));
    process.nextTick(() => {
      this[transport] = undefined;
      try { this.emit('close'); }
      finally { this[asyncContext].emitDestroy(); }
    });
  }
}

class ClientHttp2Session extends Http2Session {
  request(headers = {}, options = {}) {
    if (this.type !== 1 || this.destroyed) throw error('ERR_HTTP2_INVALID_SESSION', 'Not an open client session');
    if (this.closed) throw error('ERR_HTTP2_GOAWAY_SESSION', 'This session is closing');
    const fields = requestHeaders(headers, this);
    const end = options.endStream ?? h2.defaultEnd(fields[':method']);
    const encoded = encode(fields, 'request');
    let stream;
    if (this.connecting) {
      stream = new ClientHttp2Stream(this, undefined, fields, false);
      this._pendingStreams.set(stream, { fields: encoded, end });
      if (!end) stream.cork();
    } else {
      const id = this._op('request', 0, encoded, +end);
      stream = this._newStream(id, fields, false);
    }
    stream._step('respond');
    stream.sentHeaders = fields;
    stream._waitTrailers = !!options.waitForTrailers;
    if (end) stream._localEnd();
    if (!this.connecting) stream._announce('start');
    stream._announce('created');
    if (options.signal) R.builtins.stream.addAbortSignal(options.signal, stream);
    return stream;
  }
}
class ServerHttp2Session extends Http2Session {
  get server() { return this._server; }
  origin(...values) {
    if (this.destroyed) throw error('ERR_HTTP2_INVALID_SESSION', 'Closed session');
    if (!values.length) return;
    let length = 0;
    const entries = values.map(value => {
      const origin = advertisedOrigin(value, false);
      length += 2 + Buffer.byteLength(origin);
      if (length > 16384) throw error('ERR_HTTP2_ORIGIN_LENGTH', 'ORIGIN frame is too large', TypeError);
      return origin;
    });
    this._op('origin', 0, entries, entries.length);
  }
  altsvc(alt, originOrStream) {
    if (this.destroyed) throw error('ERR_HTTP2_INVALID_SESSION', 'Closed session');
    if (typeof alt !== 'string') throw invalid('alt');
    if (/[^\t\u0020-\u007e\u0080-\u00ff]/.test(alt)) {
      throw error('ERR_INVALID_CHAR', 'Invalid character in alt', TypeError);
    }
    let id = 0, origin = '';
    if (typeof originOrStream === 'number') {
      id = originOrStream;
      if (!Number.isInteger(id) || id <= 0 || id >= 4294967296) {
        throw error('ERR_OUT_OF_RANGE', 'The value of "originOrStream" is out of range. ' +
          'It must be > 0 && < 4294967296. Received ' + id, RangeError);
      }
    } else origin = advertisedOrigin(originOrStream, true);
    const size = Buffer.byteLength(origin);
    if (size + alt.length + 2 > 16384) {
      throw error('ERR_HTTP2_ALTSVC_LENGTH', 'ALTSVC frame is too large', TypeError);
    }
    if (id && !this._streams.has(id)) return;
    this._op('altsvc', id, Buffer.concat([Buffer.from(origin), Buffer.from(alt, 'latin1')]), size);
  }
}

let warnedPriority = false;
function queuedBytes(stream) {
  // Encoded queues count UTF-16 code units. Include a possible incomplete
  // character still retained by the decoder.
  const length = stream.readableLength;
  return stream.readableEncoding == null ? length : length * 3 + 3;
}
class Http2Stream extends Duplex {
  constructor(session, id, headers, promised) {
    const headRequest = session.type === 0 && headers[':method'] === 'HEAD';
    // HEAD has no writable body. The application may still send response
    // headers asynchronously after consuming the request, so wait for the
    // protocol's close callback before releasing this stream.
    super({ allowHalfOpen: true, autoDestroy: !headRequest, writable: !headRequest, decodeStrings: false });
    // Do not mistake automatic prefetch for an application choosing to
    // receive the body. The first explicit read re-enables prefetch.
    this._readableState.readingMore = true;
    this[flow] = h2.flow();
    this[inbound] = h2.inbound(session[budget]);
    this.session = session;
    this.id = id;
    this.pending = session.connecting;
    this.endAfterHeaders = false;
    this.rstCode = 0;
    this.aborted = false;
    this._request = headers;
    this._promised = promised;
    this.headRequest = headRequest;
    this._readySent = false;
    this._writeCallback = null;
    this._waitTrailers = this._wantTrailers = false;
    this._diagnostics = diagnostics[session.type];
    this[asyncContext] = R.createAsyncResource('HTTP2STREAM', this);
    if (session.type === 0) this.once('finish', () => this._checkUpload());
  }
  get closed() { return (this[flow] && this._step('closed')) || super.closed; }
  _announce(name) {
    const event = this._diagnostics[name];
    if (event.hasSubscribers) event.publish({ stream: this, headers: this._request });
  }
  get headersSent() { return this._step('sent'); }
  get bufferSize() { return h2.bufferSize(this[flow], this.writableLength); }
  priority() {
    if (warnedPriority) return;
    warnedPriority = true;
    process.emitWarning('http2Stream.priority is longer supported after priority signalling was deprecated in RFC 9113',
      'DeprecationWarning', 'DEP0194');
  }
  get state() {
    const session = this.session?.[handle];
    return session && !this.pending && !this.destroyed ? H.h2State(session, this.id) : {};
  }
  _step(name) { return h2.step(this[flow], name); }
  _ready() {
    if (this._readySent || this.destroyed) return;
    this._readySent = true;
    const stop = R.startPerformanceEntry?.('http2', 'Http2Stream');
    if (stop || this.session[timing]) {
      const metrics = h2.begin(this.session[timing]?.metrics || h2.metrics(), H.now());
      if (this.session.type === 0) h2.record(metrics, 'headers', 0, H.now());
      this[timing] = { stop, metrics };
    }
    const pending = this.pending;
    this.pending = false;
    if (pending && this.session.type === 1 && !this._promised) this._announce('start');
    if (pending) {
      this.emit('ready');
      if (this.destroyed) return;
      const resume = this._resumeWrite;
      this._resumeWrite = this._writeCallback = null;
      if (resume) resume();
      if (this.writableCorked) this.uncork();
    }
  }
  _endReceived() {
    if (this._step('end') && !this.destroyed) this.push(null);
  }
  _consume(count, ready) {
    const increment = h2.consume(this[flow], count, ready);
    if (increment) this.session._op('credit', this.id, null, increment);
  }
  _account(received = 0, release = false) {
    const session = this.session;
    if (!this[inbound] || !session || session.destroyed) return;
    const req = this[compat];
    const remaining = release ? 0 : queuedBytes(this) + (req && !req.destroyed ? queuedBytes(req) : 0);
    const full = release ? h2.releaseInbound(this[inbound]) : h2.buffered(this[inbound], received, remaining);
    if (release) this[inbound] = undefined;
    // Only reverse a pause that this session initiated. Stream window credit
    // still applies independently while another stream drains the transport.
    if (session._inboundPaused !== full) {
      session._inboundPaused = full;
      if (full) session[transport].pause();
      else session[transport].resume();
    }
  }
  read(size) {
    const value = super.read(size);
    if (value !== null) this._account();
    return value;
  }
  _read() {
    if (!this._step('didRead')) {
      this._readableState.readingMore = false;
      this._step('read');
    }
    this._consume(0, true);
  }
  _checkUpload() {
    if (this._wantTrailers || !this._step('unreadUpload') || this.readableFlowing !== null) return;
    // The response is complete but a request larger than its receive window
    // could still be blocked. Stop only this upload, leaving its siblings live.
    setImmediate(() => {
      if (!this.destroyed && this._step('unreadUpload') && this.readableFlowing === null) {
        this.session._op('reset', this.id, null, 0);
      }
    });
  }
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
  end(data, encoding, callback) {
    // Writable delivers a synchronous final write before writableEnded
    // becomes true. Buffered writes reach _writeBody after that point.
    this[ending] = true;
    try { return super.end(data, encoding, callback); }
    finally { this[ending] = false; }
  }
  _write(data, encoding, callback) { this._writeBody(data, encoding, false, callback); }
  _writev(data, callback) { this._writeBody(data, '', true, callback); }
  _writeBody(data, encoding, writev, callback) {
    if (this.pending) {
      this._writeCallback = callback;
      this._resumeWrite = () => this._writeBody(data, encoding, writev, callback);
      return;
    }
    if (!this.headersSent && this.session.type === 0) this.respond();
    if (this._step('localEnd') || this._step('closed')) {
      callback(error('ERR_HTTP2_INVALID_STREAM', 'Stream is closed'));
      return;
    }
    const payload = writev ? Buffer.concat(data.map(entry => typeof entry.chunk === 'string' ?
      Buffer.from(entry.chunk, entry.encoding) : entry.chunk)) :
      typeof data === 'string' ? Buffer.from(data, encoding) : data;
    h2.trackWrite(this[flow], payload.length);
    const event = this._diagnostics.bodyChunkSent;
    if (event?.hasSubscribers) event.publish({ stream: this, writev, data, encoding });
    if (!payload.length) { callback(); return; }
    // The last DATA frame can carry END_STREAM, except when the application
    // requested a separate trailing HEADERS frame.
    const last = !this._waitTrailers && (this[ending] || this.writableEnded) &&
      !this._writableState.bufferedRequestCount;
    if (last) {
      this._step('finish');
      this._sentEnd = true;
      const sent = this._diagnostics.bodySent;
      if (sent?.hasSubscribers) sent.publish({ stream: this });
    }
    this._upload(payload, +last, err => {
      h2.trackWrite(this[flow], 0);
      callback(err);
    });
  }
  _final(callback) {
    if (this._step('closed') || this._sentEnd) { callback(); return; }
    if (this.pending) {
      this._writeCallback = callback;
      this._resumeWrite = () => this._final(callback);
      return;
    }
    if (!this.headersSent && this.session.type === 0) this.respond({}, { endStream: true });
    const event = this._diagnostics.bodySent;
    if (event?.hasSubscribers) event.publish({ stream: this });
    if (!this._step('finish')) callback();
    else this._upload(Buffer.alloc(0), this._waitTrailers ? 2 : 1, callback);
  }
  _written(final) {
    const cb = this._writeCallback;
    this._writeCallback = null;
    const complete = err => {
      if (final === 2 && !err && !this.destroyed && !this._step('closed')) {
        this._wantTrailers = true;
        if (!this.emit('wantTrailers')) this.sendTrailers({});
      }
      if (cb) cb(err);
    };
    const finish = err => this[asyncContext].runInAsyncScope(complete, undefined, err);
    if (this.session?._flush) this.session._flush.push(finish);
    else invoke(finish);
  }
  _closed(code) {
    if (!this._step('close')) return;
    this._account(0, true);
    if (this[timing]) {
      const details = h2.streamStats(this[timing].metrics, this.id, H.now());
      this[timing].stop?.(details);
      this[timing] = undefined;
    }
    clearTimeout(this._timer);
    this.rstCode = code;
    const event = this._diagnostics.close;
    if (event.hasSubscribers) event.publish({ stream: this });
    if (!this.writableEnded && !this._sentEnd) {
      this.aborted = true;
      this.emit('aborted');
      if (!this.destroyed) this.end();
    }
    const description = errorNames[code] ? 'NGHTTP2_' + errorNames[code] : String(code);
    const err = code && code !== 8 ? error('ERR_HTTP2_STREAM_ERROR',
      'Stream closed with error code ' + description) : undefined;
    if (this._writeCallback && !code && !this._closing && !this.destroyed) {
      // A peer reset with NO_ERROR may still have a complete response in
      // the readable queue. Drain it before cancelling the pending upload.
      if (this.readableEnded) this.destroy();
      else this.once('end', () => this.destroy());
    } else if (this._writeCallback) {
      const pending = this._writeCallback;
      this._writeCallback = null;
      invoke(pending, err);
    }
    if (code || this.aborted || this._closing) {
      if (!this.destroyed) process.nextTick(() => this.destroy(err));
    } else {
      if (!this._step('remoteEnd')) this.push(null);
      if (this.headRequest && !this.destroyed) {
        if (this.readableEnded) process.nextTick(() => this.destroy());
        else this.once('end', () => this.destroy());
      }
      if (!this.destroyed) {
        // A consumer may pause in the final DATA callback. Observe EOF even
        // while paused, preserving any bytes still buffered for that reader.
        if (this.session.type === 0 && !this._step('didRead') && this.readableFlowing === null) this.resume();
        else this.read(0);
      }
    }
  }
  _destroy(err, callback) {
    clearTimeout(this._timer);
    h2.trackWrite(this[flow], 0);
    const code = err?.code === 'ABORT_ERR' ? 8 : err ? 2 : 0;
    if (this.pending) {
      this.session._pendingStreams.delete(this);
      this._resumeWrite = null;
      this._closed(code);
    } else if (!this._step('closed')) {
      if (!this.session.destroyed) this.session._op('reset', this.id, null, code);
      if (!this._step('closed')) this._closed(code);
    }
    if (this._writeCallback) {
      const pending = this._writeCallback;
      this._writeCallback = null;
      pending(err);
    }
    const event = this._diagnostics.error;
    if (err && event.hasSubscribers) event.publish({ stream: this, error: err });
    this.session = undefined;
    this[asyncContext].emitDestroy();
    callback(err);
  }
  close(code = 0, callback) {
    if (typeof code === 'function') { callback = code; code = 0; }
    if (callback) this.once('close', callback);
    if (this._step('closed')) return;
    this._closing = true;
    if (this.pending) this.session._pendingStreams.delete(this);
    if (!this.pending && this.session && !this.session.destroyed) {
      this.session._op('reset', this.id, null, code);
    }
    // When called from a frame listener the native close event is queued.
    // Apply the requested code now so a second reset cannot replace it.
    this._closed(code);
  }
  setTimeout(ms, callback) { return timer(this, ms, callback); }

  sendTrailers(headers) {
    if (this.sentTrailers) throw error('ERR_HTTP2_TRAILERS_ALREADY_SENT', 'Trailers already sent');
    if (!this._wantTrailers) throw error('ERR_HTTP2_TRAILERS_NOT_READY', 'Waiting for wantTrailers');
    object(headers, 'headers');
    this.session._op('trailers', this.id, encode(headers, 'trailers'));
    this.sentTrailers = headers;
    this._wantTrailers = false;
    if (this.session?.type === 0 && this.writableFinished) this._checkUpload();
  }
}

class ClientHttp2Stream extends Http2Stream {}
class ServerHttp2Stream extends Http2Stream {
  get pushAllowed() {
    return !this.destroyed && this.session?.type === 0 &&
      this.session.remoteSettings.enablePush && !this._promised && !this.session.closed;
  }
  respondWithFile(path, headers = {}, options = {}) {
    sendFile(this, path, true, headers, options);
  }
  respondWithFD(fd, headers = {}, options = {}) {
    sendFile(this, fd, false, headers, options);
  }
  respond(fields = {}, options = {}) {
    if (this.session?.type !== 0 || this._step('closed')) throw error('ERR_HTTP2_INVALID_STREAM', 'Unavailable stream');
    if (this.headersSent) throw error('ERR_HTTP2_HEADERS_SENT', 'Response already initiated');
    const headers = headerMap(fields);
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
    if (end) this._localEnd();
    const event = this._diagnostics.finish;
    if (event.hasSubscribers) {
      const flags = h2.diagnosticFlags(this[flow], this._request[':method'] === 'HEAD', this._waitTrailers);
      event.publish({ stream: this, headers, flags });
    }
    this.session._op('respond', this.id, encoded, +end);
  }
  additionalHeaders(headers) {
    if (this.headersSent) throw error('ERR_HTTP2_HEADERS_AFTER_RESPOND', 'Response already initiated');
    object(headers, 'headers');
    const status = +headers[':status'];
    if (status === 101) throw error('ERR_HTTP2_STATUS_101', 'HTTP/2 does not support the 101 status code');
    if (!Number.isInteger(status) || status < 100 || status >= 200) {
      throw error('ERR_HTTP2_INVALID_INFO_STATUS', 'Invalid informational status', RangeError);
    }
    const fields = { ...headers, ':status': status };
    this.session._op('inform', this.id, encode(fields, 'response'));
    (this.sentInfoHeaders ||= []).push(fields);
  }
  pushStream(headers, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    object(headers, 'headers');
    if (!this.pushAllowed) throw error('ERR_HTTP2_PUSH_DISABLED', 'Server push disabled');
    if (typeof callback !== 'function') throw invalid('callback');
    const fields = requestHeaders(headers, this.session, this._request[':authority']);
    const id = this.session._op('push', this.id, encode(fields, 'request'));
    const stream = this.session._newStream(id, fields, true);
    stream._announce('created');
    stream._endReceived();
    stream.resume();
    process.nextTick(() => {
      stream._announce('start');
      callback(null, stream, fields, options?.endStream ? 1 : 0);
    });
  }
}

// Use one bounded asynchronous read per stream. The next read starts only
// after nghttp2 accepted the previous one, even if the remote window was full.
// A path owns its descriptor, while respondWithFD borrows the caller's handle.
function sendFile(stream, input, owned, fields, options) {
  if (stream.session?.type !== 0 || stream.destroyed || stream._step('closed')) {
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
  if (!h2.bodyAllowed(stream._request[':method'], status)) {
    throw error('ERR_HTTP2_PAYLOAD_FORBIDDEN', 'Responses with ' + status + ' status must not have a payload');
  }
  const headers = { ...fields };
  let range = { offset: options.offset ?? 0, length: options.length ?? -1 };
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
      // statCheck may retain its argument. Snapshot the selected interval
      // before asynchronous reads start, then validate that same snapshot.
      range = { offset: range.offset, length: range.length };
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

const compat = Symbol('http2.compatibility');
class Http2ServerRequest extends Readable {
  constructor(stream, headers, options = {}, rawHeaders = []) {
    super({ autoDestroy: false, highWaterMark: options.highWaterMark ?? stream.readableHighWaterMark });
    stream[compat] = this;
    const state = this[compat] = {
      stream, headers, rawHeaders, socket: socketView(stream, true), trailers: {}, rawTrailers: [],
      aborted: false, reading: false, closed: false,
    };
    stream.on('end', () => this.push(null));
    stream.on('trailers', (fields, flags, raw) => {
      // Listeners may retain references before the trailers arrive.
      for (const name of Reflect.ownKeys(fields)) {
        Object.defineProperty(state.trailers, name, {
          value: fields[name], configurable: true, enumerable: true, writable: true,
        });
      }
      state.rawTrailers.push(...raw);
    });
    stream.on('aborted', () => {
      if (state.closed) return;
      state.aborted = true;
      this.emit('aborted');
    });
    stream.on('error', err => this.destroy(this.listenerCount('error') ? err : undefined));
    stream.on('timeout', () => this.emit('timeout'));
    stream.on('close', () => {
      state.closed = true;
      this.push(null);
      if (!state.reading && !this.readableEnded) this.resume();
      if (!this.closed) this.emit('close');
    });
    this.on('pause', () => stream.pause());
    this.on('resume', () => stream.resume());
    this.once('close', () => {
      stream[compat] = undefined;
      stream._account();
    });
  }
  get stream() { return this[compat].stream; }
  get headers() { return this[compat].headers; }
  get rawHeaders() { return this[compat].rawHeaders; }
  get trailers() { return this[compat].trailers; }
  get rawTrailers() { return this[compat].rawTrailers; }
  get socket() { return this[compat].socket; }
  get connection() { return this.socket; }
  get httpVersion() { return '2.0'; }
  get httpVersionMajor() { return 2; }
  get httpVersionMinor() { return 0; }
  get method() { return this.headers[':method']; }
  set method(method) {
    if (typeof method !== 'string') throw invalidType('method', 'of type string', method);
    if (!method.trim()) throw error('ERR_INVALID_ARG_VALUE', 'Expected a non-empty method', TypeError);
    this.headers[':method'] = method;
  }
  get url() { return this.headers[':path']; }
  set url(path) { this.headers[':path'] = path; }
  get authority() { return this.headers[':authority'] || this.headers.host; }
  get scheme() { return this.headers[':scheme']; }
  get aborted() { return this[compat].aborted; }
  get complete() { return this.aborted || this.readableEnded || this[compat].closed || this.stream.destroyed; }
  read(size) {
    const value = super.read(size);
    if (value !== null) this.stream._account();
    return value;
  }
  _read() {
    const state = this[compat];
    if (!state.reading) {
      state.reading = true;
      state.stream.on('data', chunk => { if (!this.push(chunk)) state.stream.pause(); });
    } else process.nextTick(() => state.stream.resume());
  }
  setTimeout(ms, cb) {
    if (!this[compat].closed) this.stream.setTimeout(ms, cb);
    return this;
  }
}

let warnedStatusMessage = false;
let warnedConnection = false;
function statusMessageWarning() {
  if (!warnedStatusMessage) {
    warnedStatusMessage = true;
    process.emitWarning('Status message is not supported by HTTP/2 (RFC7540 8.1.2.4)', 'UnsupportedWarning');
  }
}
function responseField(name) {
  if (typeof name !== 'string') throw invalidType('name', 'of type string', name);
  return name.trim().toLowerCase();
}
function fieldValue(name, value) {
  if (value == null) {
    throw error('ERR_HTTP2_INVALID_HEADER_VALUE', 'Invalid value for HTTP/2 header ' + name, TypeError);
  }
  http.validateHeaderValue(name, value);
}
function setResponseField(response, name, value, append) {
  if (response.headersSent) throw error('ERR_HTTP2_HEADERS_SENT', 'Response already initiated');
  const field = responseField(name);
  if (field.startsWith(':') && field !== ':protocol') {
    const known = [':status', ':method', ':authority', ':scheme', ':path'].includes(field);
    throw error(known ? 'ERR_HTTP2_PSEUDOHEADER_NOT_ALLOWED' : 'ERR_HTTP2_INVALID_PSEUDOHEADER',
      'Invalid pseudoheader ' + field, TypeError);
  }
  if (!field.startsWith(':')) http.validateHeaderName(field);
  fieldValue(field, value);
  if (field === 'connection') {
    if (!warnedConnection) {
      warnedConnection = true;
      process.emitWarning('The provided connection header is not valid, the value will be dropped ' +
        'from the header and will never be in use.', 'UnsupportedWarning');
    }
    return;
  }
  const fields = response._responseHeaders;
  if (append && Object.hasOwn(fields, field)) fields[field] = R.httpInternals.appendHeaderValue(fields[field], value);
  else fields[field] = value;
}

// HTTP/2 compatibility responses are Streams. They have no HTTP/1 header
// string, transfer encoding or raw header map of their own.
class Http2ServerResponse extends R.builtins.stream.Stream {
  constructor(stream, options = {}) {
    super(options);
    this[compat] = { stream, socket: socketView(stream, true), ending: false, sendDate: true };
    this.writable = true;
    this._done = false;
    this._responseHeaders = Object.create(null);
    this.statusCode = 200;
    this._trailers = Object.create(null);
    stream.on('close', () => {
      this._finishResponse();
      this.emit('close');
    });
    stream.on('timeout', () => this.emit('timeout'));
    stream.on('drain', () => this.emit('drain'));
    stream.on('wantTrailers', () => stream.sendTrailers(this._trailers));
  }
  _finishResponse() {
    if (this._done) return;
    this._done = true;
    this[compat].socket = undefined;
    this.emit('finish');
  }
  get stream() { return this[compat].stream; }
  get socket() { return this[compat].socket; }
  get finished() { return this[compat].ending; }
  get sendDate() { return this[compat].sendDate; }
  set sendDate(value) { this[compat].sendDate = !!value; }
  get connection() { return this.socket; }
  get headersSent() { return this.stream.headersSent; }
  get _header() { return this.headersSent; }
  get writableObjectMode() { return false; }
  get writableEnded() { return this.finished; }
  get writableFinished() { return this.stream.writableFinished; }
  get writableLength() { return this.stream.writableLength; }
  get statusMessage() { statusMessageWarning(); return ''; }
  set statusMessage(value) { statusMessageWarning(); }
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
  getHeader(name) { return this._responseHeaders[responseField(name)]; }
  getHeaderNames() { return Object.keys(this._responseHeaders); }
  getHeaders() { return Object.assign(Object.create(null), this._responseHeaders); }
  hasHeader(name) { return Object.hasOwn(this._responseHeaders, responseField(name)); }
  setHeader(name, value) { setResponseField(this, name, value, false); }
  appendHeader(name, value) { setResponseField(this, name, value, true); }
  removeHeader(name) {
    if (this.headersSent) throw error('ERR_HTTP2_HEADERS_SENT', 'Response already initiated');
    const field = responseField(name);
    if (field === 'date') this.sendDate = false;
    else delete this._responseHeaders[field];
  }
  setTrailer(name, value) {
    const field = responseField(name);
    http.validateHeaderName(field);
    fieldValue(field, value);
    this._trailers[field] = value;
  }
  addTrailers(headers) { for (const [k, v] of Object.entries(headers)) this.setTrailer(k, v); }
  writeHead(code, reason, headers) {
    if (this.headersSent) throw error('ERR_HTTP2_HEADERS_SENT', 'Response already initiated');
    this.statusCode = Number(code);
    if (typeof reason === 'string') statusMessageWarning();
    if (typeof reason === 'object') headers = reason;
    if (headers) {
      const written = new Set();
      for (const [name, value] of R.httpInternals.pairs(headers)) {
        const field = responseField(name);
        if (written.has(field)) this.appendHeader(name, value);
        else this.setHeader(name, value);
        written.add(field);
      }
    }
    this._responseHeaders[':status'] = this.statusCode;
    this.stream.respond(this._responseHeaders,
      { waitForTrailers: true, sendDate: this.sendDate });
    return this;
  }
  flushHeaders() { if (!this.headersSent) this.writeHead(this.statusCode); }
  write(chunk, enc, cb) {
    this.flushHeaders();
    return this.stream.write(chunk, enc, cb);
  }
  end(data, enc, cb) {
    if (this.finished || this._done) {
      const callback = typeof data === 'function' ? data : typeof enc === 'function' ? enc : cb;
      if (typeof callback === 'function') invoke(callback);
      return this;
    }
    this.flushHeaders();
    this[compat].ending = true;
    if (this.stream.writableEnded) {
      const callback = typeof data === 'function' ? data : typeof enc === 'function' ? enc : cb;
      if (callback) {
        if (this._done) invoke(callback);
        else this.once('finish', callback);
      }
      if (this.stream.writableFinished) process.nextTick(() => this._finishResponse());
    } else {
      this.stream.end(data, enc, cb);
    }
    return this;
  }
  writeInformation(status, headers) {
    if (this.headersSent || this.finished || this.stream.destroyed) return false;
    if (!Number.isInteger(status) || status < 100 || status > 199 || status === 101) {
      throw error('ERR_HTTP2_STATUS_INVALID', 'Invalid status code ' + status, RangeError);
    }
    if (headers != null) object(headers, 'headers');
    this.stream.additionalHeaders({ ...headers, ':status': status });
    return true;
  }
  writeContinue() { return this.writeInformation(100); }
  writeEarlyHints(hints) {
    const headers = R.httpInternals.earlyHints(hints, true);
    if (!headers) return false;
    for (const [name, value] of Object.entries(headers)) {
      http.validateHeaderName(name);
      fieldValue(name, value);
    }
    return this.writeInformation(103, headers);
  }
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
  object(options, 'options');
  sessionOptions(options);
  if (options.settings !== undefined) {
    object(options.settings, 'options.settings');
    getPackedSettings(options.settings);
  }
  const limit = options.maxOriginSetSize;
  if (limit !== undefined && typeof limit !== 'number') {
    throw invalidType('options.maxOriginSetSize', 'of type number', limit);
  }
  if (limit !== undefined && !(limit >= 0)) {
    throw error('ERR_OUT_OF_RANGE', 'Invalid maxOriginSetSize', RangeError);
  }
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
  const session = new ClientHttp2Session(socket, null, options, authorityName + ':' + config.port, secure);
  if (cb) session.once('connect', cb);
  return session;
}
connect[Symbol.for('nodejs.util.promisify.custom')] = (authority, options) => new Promise((resolve, reject) => {
  const session = connect(authority, options);
  const connected = () => {
    session.removeListener('error', failed);
    resolve(session);
  };
  const failed = err => {
    session.removeListener('connect', connected);
    reject(err);
  };
  session.once('connect', connected);
  session.once('error', failed);
});

function performServerHandshake(socket, options = {}) {
  sessionOptions(options);
  const session = new ServerHttp2Session(socket, true, options, '', !!socket.encrypted);
  if (options.origins !== undefined) session.origin(...options.origins);
  return session;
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
  sessionOptions(options);
  if (options.settings !== undefined) {
    object(options.settings, 'options.settings');
    getPackedSettings(options.settings);
  }
  for (const name of ['maxSessionInvalidFrames', 'maxSessionRejectedStreams', 'unknownProtocolTimeout']) {
    const n = options[name];
    if (n === undefined) continue;
    if (typeof n !== 'number') throw invalidType('options.' + name, 'of type number', n);
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
      throw error('ERR_OUT_OF_RANGE', 'The value of "options.' + name + '" is out of range. ' +
        'It must be >= 0 && <= 4294967295. Received ' + n, RangeError);
    }
  }
  const transport = secure ? R.builtins.tls : net;
  if (!transport) R.unsupported('http2.createSecureServer requires TLS');
  const config = { ...options, allowHalfOpen: true };
  const http1 = secure && options.allowHTTP1 === true;
  if (secure && !config.ALPNCallback) config.ALPNProtocols = http1 ? ['h2', 'http/1.1'] : ['h2'];
  const server = transport.createServer(config);
  const sessions = new Set();
  if (secure) server.on('tlsClientError', (err, socket) => {
    if (!server.emit('clientError', err, socket)) socket.destroy();
  });
  if (http1) {
    // Both ALPN outcomes share the same listener. This keeps upgrades and
    // checkContinue on the public server, including idle socket accounting.
    const fallback = { ...options, ...options.http1Options };
    fallback.IncomingMessage ??= options.Http1IncomingMessage;
    fallback.ServerResponse ??= options.Http1ServerResponse;
    R.httpInternals.configureServer.call(server, fallback);
    server.closeIdleConnections = http.Server.prototype.closeIdleConnections;
    server.closeAllConnections = http.Server.prototype.closeAllConnections;
    server.close = http.Server.prototype.close;
  }
  const stop = server.close;
  server.close = function (callback) {
    stop.call(this, callback);
    // A listening socket can stop while existing HTTP/2 streams are active.
    // Send GOAWAY on each session and let those streams drain before EOF.
    for (const session of sessions) session.close();
  };
  // Only retain session options after the TLS layer has created its context.
  options = server[serverOptions] = {
    ...Object.fromEntries(transportLimits.map(name => [name, options[name]])),
    settings: { ...options.settings },
    Http2ServerRequest: options.Http2ServerRequest, Http2ServerResponse: options.Http2ServerResponse,
    maxOutstandingPings: options.maxOutstandingPings,
    maxSessionMemory: options.maxSessionMemory,
    paddingStrategy: options.paddingStrategy,
    connectionWindowSize: options.connectionWindowSize,
    remoteCustomSettings: options.remoteCustomSettings,
    unknownProtocolTimeout: options.unknownProtocolTimeout ?? 10000,
    origins: options.origins,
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
      } else if (!server.emit('unknownProtocol', socket)) {
        const timer = setTimeout(() => socket.destroy(), options.unknownProtocolTimeout).unref();
        socket.once('close', () => clearTimeout(timer));
        const reason = 'Missing ALPN Protocol, expected `h2` to be available.\n' +
          'If this is a HTTP request: The server was not configured with the `allowHTTP1` option ' +
          'or a listener for the `unknownProtocol` event.\n';
        socket.end('HTTP/1.0 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n' + reason);
      }
      return;
    }
    const session = performServerHandshake(socket, options);
    session._server = server;
    sessions.add(session);
    session.once('close', () => sessions.delete(session));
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
