// The parser and framing policy live in src/http. This adapter keeps JS stream
// identities, callbacks and backing stores intact across socket reads and writes.
const codec = R.httpCodec;
const net = R.builtins.net;
const { Stream, Readable } = R.builtins.stream;
const { EventEmitter } = R.builtins.events;
const { channel } = R.builtins.diagnostics_channel;
const clientCreated = channel('http.client.request.created');
const clientStart = channel('http.client.request.start');
const clientError = channel('http.client.request.error');
const clientFinish = channel('http.client.response.finish');
const serverCreated = channel('http.server.response.created');
const serverStart = channel('http.server.request.start');
const serverFinish = channel('http.server.response.finish');
const kAuthority = Symbol('http.authority');
const kTiming = Symbol('http.timing');
const maxHeaderSize = 16384;
const STATUS_CODES = {
  100: 'Continue', 101: 'Switching Protocols', 102: 'Processing', 103: 'Early Hints',
  200: 'OK', 201: 'Created', 202: 'Accepted', 203: 'Non-Authoritative Information',
  204: 'No Content', 205: 'Reset Content', 206: 'Partial Content', 207: 'Multi-Status',
  208: 'Already Reported', 226: 'IM Used',
  300: 'Multiple Choices', 301: 'Moved Permanently', 302: 'Found', 303: 'See Other',
  304: 'Not Modified', 305: 'Use Proxy', 307: 'Temporary Redirect', 308: 'Permanent Redirect',
  400: 'Bad Request', 401: 'Unauthorized', 402: 'Payment Required', 403: 'Forbidden',
  404: 'Not Found', 405: 'Method Not Allowed', 406: 'Not Acceptable',
  407: 'Proxy Authentication Required', 408: 'Request Timeout', 409: 'Conflict',
  410: 'Gone', 411: 'Length Required', 412: 'Precondition Failed', 413: 'Payload Too Large',
  414: 'URI Too Long', 415: 'Unsupported Media Type', 416: 'Range Not Satisfiable',
  417: 'Expectation Failed', 418: "I'm a Teapot", 421: 'Misdirected Request',
  422: 'Unprocessable Entity', 423: 'Locked', 424: 'Failed Dependency', 425: 'Too Early',
  426: 'Upgrade Required', 428: 'Precondition Required', 429: 'Too Many Requests',
  431: 'Request Header Fields Too Large', 451: 'Unavailable For Legal Reasons',
  500: 'Internal Server Error', 501: 'Not Implemented', 502: 'Bad Gateway',
  503: 'Service Unavailable', 504: 'Gateway Timeout', 505: 'HTTP Version Not Supported',
  506: 'Variant Also Negotiates', 507: 'Insufficient Storage', 508: 'Loop Detected',
  509: 'Bandwidth Limit Exceeded', 510: 'Not Extended', 511: 'Network Authentication Required',
};

function inherit(ctor, parent) {
  Object.setPrototypeOf(ctor.prototype, parent.prototype);
  Object.setPrototypeOf(ctor, parent);
}
function error(code, message, Type = Error) {
  return Object.assign(new Type(message), { code });
}
function integer(name, n) {
  if (typeof n !== 'number') throw error('ERR_INVALID_ARG_TYPE', name + ' must be a number', TypeError);
  if (!Number.isInteger(n) || n < 0 || n > 2147483647) {
    throw error('ERR_OUT_OF_RANGE', 'Invalid ' + name + ': ' + n, RangeError);
  }
  return n;
}
function checkedOption(options, key, type) {
  if (options[key] !== undefined && typeof options[key] !== type) {
    throw error('ERR_INVALID_ARG_TYPE', 'The "' + key + '" option must be of type ' + type, TypeError);
  }
}
function parserOptions(options) {
  checkedOption(options, 'insecureHTTPParser', 'boolean');
  checkedOption(options, 'joinDuplicateHeaders', 'boolean');
  if (options.insecureHTTPParser) {
    R.unsupported('http.insecureHTTPParser (only strict parsing is supported)');
  }
  if (options.maxHeaderSize !== undefined) integer('maxHeaderSize', options.maxHeaderSize);
}
function timeoutValue(ms) {
  if (typeof ms !== 'number') throw error('ERR_INVALID_ARG_TYPE', 'Timeout must be a number', TypeError);
  if (ms < 0 || !Number.isFinite(ms)) throw error('ERR_OUT_OF_RANGE', 'Invalid timeout', RangeError);
  if (ms <= 2147483647) return ms;
  process.emitWarning(ms + ' does not fit into a 32-bit signed integer.\n' +
    'Timer duration was truncated to 2147483647.', 'TimeoutOverflowWarning');
  return 2147483647;
}
function setMaxIdleHTTPParsers(max) {
  if (typeof max !== 'number') throw error('ERR_INVALID_ARG_TYPE', 'max must be a number', TypeError);
  if (!Number.isSafeInteger(max) || max < 1) {
    throw error('ERR_OUT_OF_RANGE', 'max must be a positive safe integer', RangeError);
  }
  codec.resize(max);
}
function returnParser(state) {
  const parser = state.parser;
  state.parser = null;
  if (parser) codec.release(parser);
}
function isValidHeaderName(name) {
  return typeof name === 'string' && codec.token(name);
}
function isValidHeaderValue(value, options) {
  let check = codec.value;
  if (options !== undefined) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw error('ERR_INVALID_ARG_TYPE', 'Expected an options object', TypeError);
    }
    const mode = options.httpValidation;
    if (mode === 'relaxed') check = codec.fetchValue;
    else if (mode !== undefined && mode !== 'strict') {
      throw error('ERR_INVALID_ARG_VALUE', 'Invalid options.httpValidation', TypeError);
    }
  }
  return value !== undefined && typeof value !== 'symbol' && check(String(value));
}
function validateHeaderName(name, label = 'Header name') {
  if (!isValidHeaderName(name)) {
    throw error('ERR_INVALID_HTTP_TOKEN', label + ' must be a valid HTTP token ["' + String(name) + '"]', TypeError);
  }
}
function validateHeaderValue(name, value) {
  validateField(name, value, 'header');
}
function validateField(name, value, kind) {
  if (value === undefined) {
    throw error('ERR_HTTP_INVALID_HEADER_VALUE', 'Invalid value "undefined" for ' + kind + ' "' + name + '"', TypeError);
  }
  if (!codec.value('' + value)) {
    throw error('ERR_INVALID_CHAR', 'Invalid character in ' + kind + ' content ["' + name + '"]', TypeError);
  }
}
function pairs(headers) {
  if (!Array.isArray(headers)) return Object.entries(headers);
  if (Array.isArray(headers[0])) return headers;
  if (headers.length % 2) throw error('ERR_INVALID_ARG_VALUE', 'Expected name and value pairs', TypeError);
  const out = [];
  for (let i = 0; i < headers.length; i += 2) out.push([headers[i], headers[i + 1]]);
  return out;
}
function fieldLines(name, value, unique, trailer = false) {
  validateHeaderName(name, trailer ? 'Trailer name' : 'Header name');
  if (Array.isArray(value) && (name.toLowerCase() === 'cookie' || unique)) {
    value = value.join('; ');
  }
  let lines = '';
  for (const item of Array.isArray(value) ? value : [value]) {
    const text = item === undefined ? undefined : '' + item;
    validateField(name, text, trailer ? 'trailer' : 'header');
    lines += name + ': ' + text + '\r\n';
  }
  return lines;
}
function toBuffer(data, encoding) {
  if (typeof data === 'string') return Buffer.from(data, encoding);
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const received = data == null ? String(data) : typeof data === 'object' ?
    'an instance of ' + data.constructor?.name : 'type ' + typeof data + ' (' + String(data) + ')';
  throw error('ERR_INVALID_ARG_TYPE', 'The "chunk" argument must be of type string or an instance of ' +
    'Buffer or Uint8Array. Received ' + received, TypeError);
}

const kIncomingMessage = Symbol('IncomingMessage');
const kServerResponse = Symbol('ServerResponse');
const kConnectionsCheckingInterval = Symbol('http.server.connectionsCheckingInterval');
const kPath = Symbol('kPath');
const kHeadersCount = Symbol('kHeadersCount');
const kHighWaterMark = Symbol('kHighWaterMark');
const kUniqueHeaders = Symbol('kUniqueHeaders');
const kDetachAbortSignal = Symbol('kDetachAbortSignal');
const signalListener = Symbol('socket close listener');
const signalFinished = Symbol('finished exchange');
function finishSignal(message) {
  message[signalFinished] = true;
  message[signalListener]?.();
  message[signalListener] = undefined;
}
function parseUniqueHeadersOption(headers) {
  return Array.isArray(headers) ? new Set(headers.map(value => value.toLowerCase())) : null;
}
function getRawHeader(message, lowerName, joinDuplicates) {
  const values = [];
  for (let index = 0; index < message[kHeadersCount]; index += 2) {
    if (codec.asciiMatch(message.rawHeaders[index], lowerName)) {
      const value = message.rawHeaders[index + 1];
      if (!joinDuplicates) return value;
      values.push(value);
    }
  }
  if (values.length) return values.join(', ');
}
function readStart(socket) {
  if (socket?.readable && !socket._paused) socket.resume();
}
function readStop(socket) {
  socket?.pause();
}
function IncomingMessage(socket) {
  Readable.call(this, { highWaterMark: socket?.readableHighWaterMark, autoDestroy: true });
  this.socket = this.client = socket;
  this.httpVersion = this.httpVersionMajor = this.httpVersionMinor = null;
  this.complete = this.aborted = false;
  this.headers = {};
  this.trailers = {};
  this.headersDistinct = Object.create(null);
  this.trailersDistinct = Object.create(null);
  this.rawHeaders = [];
  this[kHeadersCount] = 0;
  this.rawTrailers = [];
  this.joinDuplicateHeaders = this._dumped = this._consuming = false;
  this.upgrade = this.method = this.statusCode = this.statusMessage = null;
  this.url = '';
}
inherit(IncomingMessage, Readable);
Object.defineProperties(IncomingMessage.prototype, {
  connection: { get() { return this.socket; }, set(s) { this.socket = s; } },
  signal: { get() {
    if (!this._abortController) {
      if (typeof AbortController !== 'function') R.unsupported('IncomingMessage.signal');
      this._abortController = new AbortController();
      const abort = () => this._abortController.abort();
      const socket = this.socket;
      if (this.aborted || (!this[signalFinished] && socket?.destroyed)) abort();
      else if (socket && !this[signalFinished]) {
        socket.once('close', abort);
        // The request body's 'close' may precede a delayed response. Remain
        // attached until the exchange finishes or the peer disconnects.
        this[signalListener] = () => socket.removeListener('close', abort);
      }
    }
    return this._abortController.signal;
  } },
});
IncomingMessage.prototype.setTimeout = function (ms, cb) {
  if (cb) this.on('timeout', cb);
  this.socket.setTimeout(ms);
  return this;
};
IncomingMessage.prototype._read = function () {
  this._consuming = true;
  if (!this.complete) readStart(this.socket);
};
IncomingMessage.prototype[kDetachAbortSignal] = function () { finishSignal(this); };
IncomingMessage.prototype._destroy = function (err, done) {
  if (!this.complete || !this.readableEnded) {
    this.aborted = true;
    this.emit('aborted');
    this._abortController?.abort();
  }
  if (!this.complete && !this.upgrade && this.socket && !this.socket.destroyed) {
    this.socket.destroy();
  }
  done(this.listenerCount('error') ? err : null);
};
IncomingMessage.prototype._dump = function () {
  this._dumped = true;
  this.removeAllListeners('data');
  this.resume();
};
function addHeaderField(dest, name, value, mode) {
  const previous = Object.hasOwn(dest, name) ? dest[name] : undefined;
  if (previous === undefined) {
    Object.defineProperty(dest, name, {
      value: mode === 'array' ? [value] : value, writable: true, enumerable: true, configurable: true,
    });
  } else if (mode === 'array') previous.push(value);
  else if (mode !== 'first') dest[name] = previous + mode + value;
}
IncomingMessage.prototype._addHeaderLine = function (name, value, dest) {
  const field = name.toLowerCase();
  addHeaderField(dest, field, value, codec.fieldJoin(field, !!this.joinDuplicateHeaders));
};
IncomingMessage.prototype._addHeaderLineDistinct = function (name, value, dest) {
  addHeaderField(dest, name.toLowerCase(), value, 'array');
};
IncomingMessage.prototype._addHeaderLines = function (raw, count) {
  if (!raw?.length) return;
  const fields = this.complete ? this.trailers : this.headers;
  const distinct = this.complete ? this.trailersDistinct : this.headersDistinct;
  if (this.complete) this.rawTrailers = raw;
  else {
    this.rawHeaders = raw;
    this[kHeadersCount] = count;
  }
  for (let i = 0; i < count; i += 2) {
    this._addHeaderLine(raw[i], raw[i + 1], fields);
    this._addHeaderLineDistinct(raw[i], raw[i + 1], distinct);
  }
};

function incoming(Ctor, socket, meta, join) {
  const msg = new Ctor(socket);
  msg.httpVersion = meta.version;
  msg.httpVersionMajor = +meta.version[0];
  msg.httpVersionMinor = +meta.version.slice(2);
  msg.headers = meta.fields.headers;
  msg.rawHeaders = meta.fields.raw;
  msg[kHeadersCount] = msg.rawHeaders.length;
  msg.headersDistinct = Object.assign(Object.create(null), meta.fields.distinct);
  msg.joinDuplicateHeaders = !!join;
  msg.upgrade = meta.upgrade;
  if (meta.method) {
    msg.method = meta.method;
    msg.url = meta.url;
  } else {
    msg.statusCode = meta.status;
    msg.statusMessage = meta.reason;
  }
  return msg;
}

// The parser never holds a Buffer past this invocation. In particular, once an
// upgrade succeeds the remaining octets belong to the new protocol.
function receive(state, bytes, eof = false) {
  const parser = state.parser;
  let pos = 0;
  while (!state.stopped && !state.socket.destroyed) {
    // A pipelined request can begin in the same read that finished its
    // predecessor. Idle keep-alive time is excluded from request deadlines.
    if (state.startedAt === null && pos < bytes.length) state.startedAt = H.now();
    pos = codec.advance(parser, bytes, pos, eof);
    switch (codec.event(parser)) {
      case 'headers': {
        const head = JSON.parse(codec.payload(parser));
        state.onHead(head, bytes.subarray(pos));
        break;
      }
      case 'body': {
        const m = state.message;
        if (m && !m._dumped && !m.push(bytes.subarray(codec.bodyStart(parser), pos))) {
          state.paused = m;
          readStop(state.socket);
        }
        break;
      }
      case 'complete': {
        const m = state.message;
        state.message = null;
        if (!m) continue; // informational response
        m.complete = true;
        const payload = codec.payload(parser);
        if (payload) {
          const fields = JSON.parse(payload);
          m.rawTrailers = fields.raw;
          m.trailers = fields.headers;
          m.trailersDistinct = Object.assign(Object.create(null), fields.distinct);
        }
        m.push(null);
        state.onComplete(m);
        // If the last input chunk filled the Readable, _read will never ask
        // for more once EOF is pushed. Release this message's pause so the
        // next keep-alive request can use the transport.
        if (state.paused === m) {
          state.paused = null;
          if (!state.socket.destroyed) state.socket.resume();
        }
        break;
      }
      case 'error': {
        const code = codec.payload(parser);
        const err = error(code, 'Parse Error: ' + code);
        err.bytesParsed = pos;
        err.rawPacket = bytes;
        state.onError(err);
        return;
      }
      default: return;
    }
  }
}

function OutgoingMessage(options = {}) {
  Stream.call(this);
  this.writable = true;
  this.finished = this.destroyed = this.chunkedEncoding = false;
  this.shouldKeepAlive = this.useChunkedEncodingByDefault = true;
  this.sendDate = false;
  this.strictContentLength = false;
  this.socket = null;
  this._header = null;
  this._headerSent = this._closed = this._done = this._needDrain = false;
  this._messageHeaders = new Map();
  this._removed = new Set();
  this[kHighWaterMark] = options.highWaterMark ?? R.builtins.stream.getDefaultHighWaterMark(false);
  this._queue = [];
  this._queued = this._written = this._corked = this._stringBytes = 0;
  this._trailer = '';
  this._hasBody = true;
  this._error = null;
  this._drain = () => {
    if (this._needDrain && !this._stringBytes && !this.finished && !this.destroyed) {
      this._needDrain = false;
      this.emit('drain');
    }
  };
}
inherit(OutgoingMessage, Stream);
Object.defineProperties(OutgoingMessage.prototype, {
  connection: { get() { return this.socket; }, set(s) { this.socket = s; } },
  headersSent: { get() { return this._header !== null; } },
  writableEnded: { get() { return this.finished; } },
  writableFinished: { get() { return this._done; } },
  writableNeedDrain: { get() { return this._needDrain && !this.finished; } },
  writableObjectMode: { get() { return false; } },
  writableLength: { get() { return this._queued + this._stringBytes + (this.socket?.writableLength || 0); } },
  writableHighWaterMark: { get() { return this.socket?.writableHighWaterMark ?? this[kHighWaterMark]; } },
  writableCorked: { get() { return this.socket?.writableCorked || this._corked; } },
  outputSize: { get() { return this._queued; } },
  outputData: { get() { return this._queue.map(([data, callback]) => ({ data, callback, encoding: null })); } },
  closed: { get() { return this._closed; } },
  errored: { get() { return this._error; } },
});

function editable(msg, action) {
  if (msg._header != null) {
    throw error('ERR_HTTP_HEADERS_SENT', 'Cannot ' + action + ' headers after they are sent to the client');
  }
}
function lower(name) {
  if (typeof name !== 'string') throw error('ERR_INVALID_ARG_TYPE', 'Header name must be a string', TypeError);
  return name.toLowerCase();
}
OutgoingMessage.prototype.setHeader = function (name, value) {
  editable(this, 'set');
  validateHeaderName(name);
  validateHeaderValue(name, value);
  this._messageHeaders.set(name.toLowerCase(), [name, value]);
  return this;
};
function appendHeaderValue(current, value) {
  const result = Array.isArray(current) ? current : [current];
  if (Array.isArray(value)) {
    // Save the source length in case the caller appends the same array.
    for (let i = 0, size = value.length; i < size; ++i) result.push(value[i]);
  } else result.push(value);
  return result;
}
OutgoingMessage.prototype.appendHeader = function (name, value) {
  editable(this, 'append');
  const current = this._messageHeaders.get(lower(name));
  if (!current) return this.setHeader(name, value);
  validateHeaderValue(name, value);
  current[1] = appendHeaderValue(current[1], value);
  return this;
};
OutgoingMessage.prototype.setHeaders = function (headers) {
  editable(this, 'set');
  if (!headers || typeof headers.entries !== 'function') {
    throw error('ERR_INVALID_ARG_TYPE', 'Expected Map or Headers', TypeError);
  }
  for (const [name, value] of headers.entries()) this.setHeader(name, value);
  return this;
};
OutgoingMessage.prototype.getHeader = function (name) {
  return this._messageHeaders.get(lower(name))?.[1];
};
OutgoingMessage.prototype.hasHeader = function (name) {
  return this._messageHeaders.has(lower(name));
};
OutgoingMessage.prototype.removeHeader = function (name) {
  editable(this, 'remove');
  const key = lower(name);
  this._messageHeaders.delete(key);
  this._removed.add(key);
  if (key === 'date') this.sendDate = false;
};
OutgoingMessage.prototype.getHeaderNames = function () {
  // Numeric field names follow the integer-index ordering of object keys.
  return Object.keys(this.getHeaders());
};
OutgoingMessage.prototype.getRawHeaderNames = function () {
  return this.getHeaderNames().map(key => this._messageHeaders.get(key)[0]);
};
OutgoingMessage.prototype.getHeaders = function () {
  const out = Object.create(null);
  for (const [key, pair] of this._messageHeaders) out[key] = pair[1];
  return out;
};
OutgoingMessage.prototype.addTrailers = function (headers) {
  this._trailer = pairs(headers).map(([name, value]) => fieldLines(name, value, false, true)).join('');
};
OutgoingMessage.prototype.setTimeout = function (ms, cb) {
  if (cb) this.on('timeout', cb);
  if (this.socket) this.socket.setTimeout(ms);
  else this.once('socket', socket => socket.setTimeout(ms));
  return this;
};
OutgoingMessage.prototype.cork = function () {
  if (this.socket) this.socket.cork();
  else this._corked++;
};
OutgoingMessage.prototype.uncork = function () {
  if (this.socket) this.socket.uncork();
  else if (this._corked) this._corked--;
};
OutgoingMessage.prototype.destroy = function (err) {
  if (this.destroyed) return this;
  this.destroyed = true;
  this._error = err;
  if (this.socket) this.socket.destroy(err);
  else {
    this.once('socket', socket => socket.destroy(err));
    process.nextTick(emitClose, this);
  }
  return this;
};
OutgoingMessage.prototype._implicitHeader = function () {
  throw error('ERR_METHOD_NOT_IMPLEMENTED', 'The _implicitHeader() method is not implemented');
};
OutgoingMessage.prototype._renderHeaders = function () {
  editable(this, 'render');
  return Object.fromEntries(this._messageHeaders.values());
};
OutgoingMessage.prototype.pipe = function () {
  this.emit('error', error('ERR_STREAM_CANNOT_PIPE', 'Cannot pipe, not readable'));
};

// Keep automatic wire headers separate from getHeaders(), which only reflects
// values explicitly staged by the caller.
function prepare(msg, start, headerPairs, knownSize) {
  let out = start;
  const fields = new Map();
  for (const [name, value] of headerPairs) {
    const key = lower(name);
    fields.set(key, value);
    out += fieldLines(name, value, msg[kUniqueHeaders]?.has(key));
  }
  const request = msg instanceof ClientRequest;
  const old = !request && msg.req?.httpVersionMinor === 0;
  const frame = codec.frame(
    request, request ? msg.method : (msg.req?.method || ''), msg.statusCode || 0,
    knownSize != null, fields.has('content-length'), String(fields.get('transfer-encoding') || ''),
    fields.has('trailer'), !msg._removed.has('content-length') && !old,
    !msg._removed.has('transfer-encoding'), msg.useChunkedEncodingByDefault,
  );
  msg._hasBody = frame !== 'none';
  msg.chunkedEncoding = frame === 'chunked' || frame === 'addChunked';
  if (fields.has('trailer') && !msg.chunkedEncoding) {
    throw error('ERR_HTTP_TRAILER_INVALID', 'Trailers are invalid with this transfer encoding');
  }
  msg._contentLength = frame === 'fixed' ? Number(fields.get('content-length')) : null;
  const connection = fields.get('connection');
  if (frame === 'untilClose' || /(?:^|,)\s*close\s*(?:,|$)/i.test(connection)) {
    msg.shouldKeepAlive = false;
  }
  if (msg.sendDate && !fields.has('date')) out += 'Date: ' + new Date().toUTCString() + '\r\n';
  if (!fields.has('connection') && !msg._removed.has('connection')) {
    out += codec.connection(!!msg.shouldKeepAlive, msg._keepAliveTimeout || 0, msg._maxRequests || 0,
      !fields.has('keep-alive'));
  }
  if (frame === 'addLength') out += 'Content-Length: ' + knownSize + '\r\n';
  if (frame === 'addChunked') out += 'Transfer-Encoding: chunked\r\n';
  msg._header = out + '\r\n';
}

function startTiming(request, server) {
  const stop = R.startPerformanceEntry?.('http', server ? 'HttpRequest' : 'HttpClient');
  if (!stop) return;
  const req = {
    method: request.method,
    url: server ? request.url : request.protocol + '//' + request[kAuthority] + request.path,
    headers: server ? request.headers : request.getHeaders(),
  };
  return response => {
    const res = {
      statusCode: response.statusCode, statusMessage: response.statusMessage,
      headers: server ? response.getHeaders() : response.headers,
    };
    stop({ req, res });
  };
}
function finishSending(msg) {
  if (msg instanceof ClientRequest) msg[kTiming] = startTiming(msg, false);
  else if (msg[kTiming]) {
    msg[kTiming](msg);
    msg[kTiming] = undefined;
  }
}
function bindSocket(msg, socket) {
  msg.socket = socket;
  socket.on('drain', msg._drain);
  for (let i = 0; i < msg._corked; i++) socket.cork();
  msg._corked = 0;
  msg.emit('socket', socket);
  if (msg instanceof ClientRequest && clientStart.hasSubscribers) clientStart.publish({ request: msg });
  const queue = msg._queue;
  msg._queue = [];
  msg._queued = 0;
  for (const [data, cb] of queue) send(msg, data, cb);
  if (msg.finished) finishSending(msg);
  // The message queue can fill before the socket is assigned. A socket with
  // more room (or a synchronous _write) then has no drain event of its own.
  if (queue.length && !msg.finished && !socket.writableNeedDrain) msg._drain();
}
function send(msg, data, cb) {
  if (!msg.socket) {
    msg._queue.push([data, cb]);
    msg._queued += data.length;
    if (msg._queued >= msg.writableHighWaterMark) msg._needDrain = true;
    return !msg._needDrain;
  }
  const ok = msg.socket.write(data, cb);
  if (!ok) msg._needDrain = true;
  return ok;
}
function sendTextChunk(msg, text, size, cb) {
  // A Duplex with decodeStrings=false measures UTF-16 code units, whereas the
  // HTTP high water mark and chunk size describe octets. Account for the
  // difference until the write callback, including the no-socket-drain case.
  const extra = size - text.length;
  msg._stringBytes += extra;
  const data = size.toString(16) + '\r\n' + text + '\r\n';
  const accepted = msg.socket.write(data, 'utf8', err => {
    msg._stringBytes -= extra;
    if (cb) cb(err);
    if (!err && !msg.writableLength && !msg.socket?.writableNeedDrain) msg._drain();
  });
  if (!accepted || msg.writableLength >= msg.writableHighWaterMark) msg._needDrain = true;
  return !msg._needDrain;
}
function transmit(msg, chunk, final, cb, text) {
  if (!msg.headersSent) msg._implicitHeader(final ? chunk.length : null);
  const parts = [];
  if (!msg._headerSent && msg._header != null) {
    parts.push(Buffer.from(msg._header, 'latin1'));
    msg._headerSent = true;
  }
  if (msg._hasBody) {
    const written = msg._written + chunk.length;
    if (msg.strictContentLength && msg._contentLength != null &&
        (written > msg._contentLength || (final && written !== msg._contentLength))) {
      throw error('ERR_HTTP_CONTENT_LENGTH_MISMATCH', 'Body size does not match Content-Length');
    }
    msg._written = written;
    if (chunk.length) {
      if (msg.chunkedEncoding && text !== undefined && msg.socket?._writableState?.decodeStrings === false) {
        if (parts.length) send(msg, parts[0]);
        return sendTextChunk(msg, text, chunk.length, cb);
      }
      if (msg.chunkedEncoding) parts.push(Buffer.from(chunk.length.toString(16) + '\r\n'));
      parts.push(chunk);
      if (msg.chunkedEncoding) parts.push(Buffer.from('\r\n'));
    }
    if (final && msg.chunkedEncoding) parts.push(Buffer.from('0\r\n' + msg._trailer + '\r\n', 'latin1'));
  } else if (chunk.length && msg._rejectBody) {
    throw error('ERR_HTTP_BODY_NOT_ALLOWED', 'Adding content for this request method or response status is not allowed');
  }
  const frame = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  if (final && msg._header == null && frame.length) {
    send(msg, frame);
    return send(msg, Buffer.alloc(0), cb);
  }
  return send(msg, frame, cb);
}
OutgoingMessage.prototype.flushHeaders = function () {
  if (!this._headerSent) transmit(this, Buffer.alloc(0), false);
};
function afterEnd(msg, cb) {
  const err = error('ERR_STREAM_WRITE_AFTER_END', 'write after end');
  process.nextTick(() => {
    if (cb) cb(err);
    if (!msg.destroyed) msg.emit('error', err);
  });
}
OutgoingMessage.prototype.write = function (data, encoding, cb) {
  if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
  if (this.destroyed) {
    if (cb) process.nextTick(cb, error('ERR_STREAM_DESTROYED', 'Cannot call write after a stream was destroyed'));
    return false;
  }
  if (this.finished) {
    afterEnd(this, cb);
    return false;
  }
  if (data === null) throw error('ERR_STREAM_NULL_VALUES', 'May not write null values to stream', TypeError);
  const text = typeof data === 'string' && (!encoding || /^utf-?8$/i.test(encoding)) ? data : undefined;
  return transmit(this, toBuffer(data, encoding), false, cb, text);
};
OutgoingMessage.prototype.end = function (data, encoding, cb) {
  if (typeof data === 'function') { cb = data; data = undefined; }
  if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
  if (this.destroyed) return this;
  if (this.finished) {
    if (data != null) afterEnd(this, cb);
    else if (cb) {
      if (this._done) process.nextTick(cb, error('ERR_STREAM_ALREADY_FINISHED', 'Already finished'));
      else this.once('finish', () => cb(null));
    }
    return this;
  }
  const chunk = data == null ? Buffer.alloc(0) : toBuffer(data, encoding);
  transmit(this, chunk, true, err => {
    if (err) {
      if (cb) cb(err);
      return;
    }
    if (this._done || this.destroyed) return;
    this._done = true;
    if (cb) cb.call(this, null);
    this.emit('finish');
  });
  this.finished = true;
  if (this.socket) finishSending(this);
  this._corked = 0;
  if (this.socket?.writableCorked) this.socket.uncork();
  this.emit('prefinish');
  return this;
};

function ServerResponse(req, options = {}) {
  OutgoingMessage.call(this, options);
  this.req = req;
  this.sendDate = true;
  this._rejectBody = !!options.rejectNonStandardBodyWrites;
  this._sent100 = false;
  this.shouldKeepAlive = req.httpVersionMinor === 1;
  this[kTiming] = startTiming(req, true);
  this.useChunkedEncodingByDefault = this.shouldKeepAlive || codec.hasToken(req.headers?.te || '', 'chunked');
  if (serverCreated.hasSubscribers) serverCreated.publish({ request: req, response: this });
}
inherit(ServerResponse, OutgoingMessage);
ServerResponse.prototype.statusCode = 200;
ServerResponse.prototype.statusMessage = undefined;
ServerResponse.prototype.assignSocket = function (socket) {
  if (socket._httpMessage) throw error('ERR_HTTP_SOCKET_ASSIGNED', 'Socket already assigned');
  socket._httpMessage = this;
  bindSocket(this, socket);
};
ServerResponse.prototype.detachSocket = function (socket) {
  socket.removeListener('drain', this._drain);
  socket._httpMessage = null;
  this.socket = null;
};
function responseHead(res, code, reason, headers, knownSize) {
  editable(res, 'write');
  const n = Number(code);
  if (!Number.isInteger(n) || n < 100 || n > 999) {
    throw error('ERR_HTTP_INVALID_STATUS_CODE', 'Invalid status code: ' + code, RangeError);
  }
  if (typeof reason !== 'string') {
    if (reason != null) headers = reason;
    reason = res.statusMessage || STATUS_CODES[n] || 'unknown';
  }
  if (!codec.value(reason)) throw error('ERR_INVALID_CHAR', 'Invalid character in statusMessage', TypeError);
  res.statusCode = n;
  res.statusMessage = reason;
  let fields;
  if (headers && !res._messageHeaders.size) {
    fields = pairs(headers);
  } else {
    if (headers) {
      const supplied = new Set();
      for (const [name, value] of pairs(headers)) {
        const key = lower(name);
        if (supplied.has(key)) res.appendHeader(name, value);
        else res.setHeader(name, value);
        supplied.add(key);
      }
    }
    fields = res._messageHeaders.values();
  }
  prepare(res, 'HTTP/1.1 ' + n + ' ' + reason + '\r\n', fields, knownSize);
  return res;
}
ServerResponse.prototype.writeHead = function (code, reason, headers) {
  return responseHead(this, code, reason, headers, this._knownSize);
};
ServerResponse.prototype._implicitHeader = function (size) {
  this._knownSize = size;
  return this.writeHead(this.statusCode);
};
function earlyHints(hints, http2 = false) {
  if (!hints || typeof hints !== 'object' || Array.isArray(hints)) {
    throw error('ERR_INVALID_ARG_TYPE', 'The "hints" argument must be an object', TypeError);
  }
  const { link, ...rest } = hints;
  if (!http2 && link == null) return;
  const links = Array.isArray(link) ? link : [link];
  if (!links.length) return;
  for (const value of links) {
    if (typeof value !== 'string' || !codec.link(value)) {
      throw error('ERR_INVALID_ARG_VALUE', 'Invalid hints.link value', TypeError);
    }
  }
  const Link = links.join(', ');
  return http2 ? { ...rest, Link } : { Link, ...rest };
}
ServerResponse.prototype.writeInformation = function (status, headers, cb) {
  editable(this, 'write');
  if (typeof headers === 'function') { cb = headers; headers = undefined; }
  if (integer('statusCode', status) < 100 || status > 199) {
    throw error('ERR_OUT_OF_RANGE', 'Expected an informational status code from 100 to 199', RangeError);
  }
  if (status === 101) {
    throw error('ERR_HTTP_INVALID_STATUS_CODE', 'Invalid informational status: ' + status, RangeError);
  }
  let text = 'HTTP/1.1 ' + status + ' ' + (STATUS_CODES[status] || 'unknown') + '\r\n';
  if (headers != null) {
    if (typeof headers !== 'object') throw error('ERR_INVALID_ARG_TYPE', 'Invalid headers', TypeError);
    for (const [name, value] of pairs(headers)) {
      text += fieldLines(name, Array.isArray(value) ? value.join(',') : value);
    }
  }
  return send(this, Buffer.from(text + '\r\n', 'latin1'), cb);
};
ServerResponse.prototype.writeContinue = function (cb) {
  this._sent100 = true;
  this.writeInformation(100, cb);
};
ServerResponse.prototype.writeProcessing = function (cb) {
  this.writeInformation(102, cb);
};
ServerResponse.prototype.writeEarlyHints = function (hints, cb) {
  const headers = earlyHints(hints);
  if (headers) this.writeInformation(103, headers, cb);
};

function emitClose(msg) {
  if (msg._closed) return;
  msg.destroyed = msg._closed = true;
  msg.emit('close');
}
function resetError() {
  return error('ECONNRESET', 'aborted');
}

function Server(options, listener) {
  if (!(this instanceof Server)) return new Server(options, listener);
  if (typeof options === 'function') { listener = options; options = {}; }
  options ??= {};
  net.Server.call(this, { ...options, allowHalfOpen: true, noDelay: options.noDelay !== false });
  configureServer.call(this, options, listener, 'connection');
}
function storeHTTPOptions(options) {
  parserOptions(options);
  checkedOption(options, 'requireHostHeader', 'boolean');
  checkedOption(options, 'rejectNonStandardBodyWrites', 'boolean');
  checkedOption(options, 'shouldUpgradeCallback', 'function');
  checkedOption(options, 'highWaterMark', 'number');
  const numeric = (key, fallback) => integer(key, options[key] === undefined ? fallback : options[key]);
  this._httpSockets = new Map();
  this[kIncomingMessage] = options.IncomingMessage || IncomingMessage;
  this[kServerResponse] = options.ServerResponse || ServerResponse;
  this[kUniqueHeaders] = parseUniqueHeadersOption(options.uniqueHeaders);
  this._httpClosing = false;
  this.httpAllowHalfOpen = false;
  this.timeout = 0;
  this.maxHeaderSize = options.maxHeaderSize;
  this.maxHeadersCount = null;
  this.maxRequestsPerSocket = 0;
  this.requestTimeout = numeric('requestTimeout', 300000);
  this.headersTimeout = numeric('headersTimeout', Math.min(60000, this.requestTimeout));
  if (this.requestTimeout > 0 && this.headersTimeout > this.requestTimeout) {
    throw error('ERR_OUT_OF_RANGE', 'headersTimeout must not exceed requestTimeout', RangeError);
  }
  this.keepAliveTimeout = numeric('keepAliveTimeout', 5000);
  this.keepAliveTimeoutBuffer = numeric('keepAliveTimeoutBuffer', 1000);
  this.connectionsCheckingInterval = numeric('connectionsCheckingInterval', 30000);
  this.requireHostHeader = options.requireHostHeader !== false;
  this.joinDuplicateHeaders = options.joinDuplicateHeaders;
  this.rejectNonStandardBodyWrites = !!options.rejectNonStandardBodyWrites;
  this.shouldUpgradeCallback = options.shouldUpgradeCallback || (() => this.listenerCount('upgrade') > 0);
}
function setupConnectionsTracking() {
  this._httpClosing = false;
  clearInterval(this[kConnectionsCheckingInterval]);
  this[kConnectionsCheckingInterval] = setInterval(() => {
    const now = H.now();
    for (const state of this._httpSockets.values()) {
      if (state.startedAt === null || state.stopped || state.socket.destroyed) continue;
      if (codec.expired(now - state.startedAt, !!state.message,
          Number(this.headersTimeout), Number(this.requestTimeout))) {
        state.onError(error('ERR_HTTP_REQUEST_TIMEOUT', 'Request timeout'));
      }
    }
  }, this.connectionsCheckingInterval).unref();
}
function configureServer(options, listener, event) {
  storeHTTPOptions.call(this, options);
  if (event) this.on(event, connectionListener);
  this.on('listening', setupConnectionsTracking);
  if (listener) this.on('request', listener);
}
inherit(Server, net.Server);
Server.prototype.setTimeout = function (ms, cb) {
  this.timeout = integer('timeout', ms);
  if (cb) this.on('timeout', cb);
  return this;
};
Server.prototype.closeIdleConnections = function () {
  for (const [socket, s] of this._httpSockets) {
    if (!s.responses.length && !s.message && codec.idle(s.parser)) socket.destroy();
  }
};
Server.prototype.closeAllConnections = function () {
  for (const socket of this._httpSockets.keys()) socket.destroy();
};
function httpServerPreClose(server) {
  server._httpClosing = true;
  server.closeIdleConnections();
  if (!server._httpSockets.size) clearInterval(server[kConnectionsCheckingInterval]);
}
Server.prototype.close = function (cb) {
  httpServerPreClose(this);
  return net.Server.prototype.close.call(this, cb);
};

function connectionListener(socket) {
  const server = this;
  const resource = R.createAsyncResource('HTTPINCOMINGMESSAGE', { type: 'HTTPINCOMINGMESSAGE', socket });
  const state = {
    socket, responses: [], stopped: false, message: null, count: 0, startedAt: H.now(),
    parser: codec.make('', server.maxHeaderSize || maxHeaderSize,
      server.maxHeadersCount ?? 2000, !!server.joinDuplicateHeaders),
    onHead, onComplete, onError,
  };
  server._httpSockets.set(socket, state);
  let ended = false;
  socket.on('data', onData);
  socket.on('end', onEnd);
  socket.on('close', onClose);
  socket.on('error', onError);
  socket.on('timeout', onTimeout);
  socket.setTimeout?.(server.timeout);
  function onData(bytes) {
    if (state.stopped) return;
    if (codec.idle(state.parser)) socket.setTimeout?.(server.timeout);
    resource.runInAsyncScope(receive, null, state, bytes);
  }
  function onTimeout() {
    const reqHandled = state.message?.emit('timeout');
    const resHandled = state.responses[0]?.emit('timeout');
    if (!server.emit('timeout', socket) && !reqHandled && !resHandled) socket.destroy();
  }
  function onError(err) {
    if (state.stopped) return;
    state.stopped = true;
    if (server.emit('clientError', err, socket)) return;
    if (!socket.writable || state.responses[0]?.headersSent || err.code === 'ECONNRESET') {
      socket.destroy();
      return;
    }
    const status = err.code === 'HPE_HEADER_OVERFLOW' ? 431 :
      err.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400;
    socket.end('HTTP/1.1 ' + status + ' ' + STATUS_CODES[status] + '\r\nConnection: close\r\n\r\n');
  }
  function onEnd() {
    ended = true;
    resource.runInAsyncScope(receive, null, state, Buffer.alloc(0), true);
    if (!state.stopped && !state.responses.length && !server.httpAllowHalfOpen) socket.end();
  }
  function detach() {
    state.stopped = true;
    returnParser(state);
    resource.emitDestroy();
    server._httpSockets.delete(socket);
    if (server._httpClosing && !server._httpSockets.size) clearInterval(server[kConnectionsCheckingInterval]);
    socket.removeListener('data', onData);
    socket.removeListener('end', onEnd);
    socket.removeListener('close', onClose);
    socket.removeListener('error', onError);
    socket.removeListener('timeout', onTimeout);
  }
  function onClose() {
    detach();
    if (state.message && !state.message.complete) state.message.destroy(resetError());
    for (const res of state.responses) {
      if (res.socket === socket) res.detachSocket(socket);
      emitClose(res);
    }
    state.responses.length = 0;
  }
  function onComplete(req) {
    state.startedAt = null;
    if (req._dumped) socket.resume();
  }
  function onHead(meta, head) {
    const req = state.message = incoming(server[kIncomingMessage],
      socket, meta, server.joinDuplicateHeaders);
    if (meta.upgrade && (meta.connect || server.shouldUpgradeCallback(req))) {
      detach();
      req.complete = true;
      req.push(null);
      socket.setTimeout?.(0);
      if (!server.emit(meta.connect ? 'connect' : 'upgrade', req, socket, head)) socket.destroy();
      return;
    }
    req.upgrade = false;
    const Response = server[kServerResponse];
    // The connected Duplex may use a different mark from the server default.
    // Pass only response options here, never the HTTPS listener's credentials.
    const res = new Response(req, {
      highWaterMark: socket.writableHighWaterMark,
      rejectNonStandardBodyWrites: server.rejectNonStandardBodyWrites,
    });
    res[kUniqueHeaders] = server[kUniqueHeaders];
    const max = server.maxRequestsPerSocket;
    state.count++;
    res.shouldKeepAlive = meta.keepAlive && (!max || state.count < max);
    res._keepAliveTimeout = server.keepAliveTimeout;
    res._maxRequests = max;
    res._rejectBody = server.rejectNonStandardBodyWrites;
    state.responses.push(res);
    res.once('finish', () => finished(req, res));
    if (state.responses.length === 1) res.assignSocket(socket);
    if (serverStart.hasSubscribers) serverStart.publish({ request: req, response: res, socket, server });
    const action = codec.dispatch(meta.version, server.requireHostHeader, !!req.headers.host,
      req.headers.expect || '', state.count, max);
    if (action === 'badRequest') {
      res.shouldKeepAlive = false;
      res.statusCode = 400;
      res.end();
    } else if (action === 'dropRequest') {
      server.emit('dropRequest', req, socket);
      res.statusCode = 503;
      res.end();
    } else if (action === 'checkContinue') {
      if (!server.emit('checkContinue', req, res)) {
        res.writeContinue();
        server.emit('request', req, res);
      }
    } else if (action === 'checkExpectation') {
      if (!server.emit('checkExpectation', req, res)) {
        res.statusCode = 417;
        res.end();
      }
    } else {
      server.emit('request', req, res);
    }
  }
  // Pipelined handlers can run concurrently, but the socket belongs to the
  // earliest unfinished response until the last write callback arrives.
  function finished(req, res) {
    if (state.responses[0] !== res) return;
    finishSignal(req);
    if (serverFinish.hasSubscribers) serverFinish.publish({ request: req, response: res, socket, server });
    state.responses.shift();
    if (!req._consuming && !req.readableFlowing && !req.readableEnded) req._dump();
    res.detachSocket(socket);
    process.nextTick(emitClose, res);
    if (!res.shouldKeepAlive || (!state.responses.length && (ended || server._httpClosing))) {
      state.stopped = true;
      if (socket.destroySoon) socket.destroySoon();
      else if (socket.writable) socket.end();
    } else if (state.responses.length) {
      state.responses[0].assignSocket(socket);
    } else if (!state.message && server.keepAliveTimeout) {
      socket.setTimeout?.(server.keepAliveTimeout + server.keepAliveTimeoutBuffer);
    }
  }
}

// A free socket is unreferenced and has no request parser attached. Keep pools
// per connection key so that client credentials and local addresses stay scoped.
function Agent(options = {}) {
  if (!(this instanceof Agent)) return new Agent(options);
  EventEmitter.call(this);
  if (options.proxyEnv !== undefined) {
    const env = options.proxyEnv;
    if (!env || typeof env !== 'object' || Array.isArray(env)) {
      throw error('ERR_INVALID_ARG_TYPE', 'options.proxyEnv must be an object', TypeError);
    }
    // Never quietly route a request directly when a proxy is required.
    if (env.http_proxy || env.HTTP_PROXY || env.https_proxy || env.HTTPS_PROXY) {
      R.unsupported('http.Agent.proxyEnv (only direct connections are supported)');
    }
  }
  this.defaultPort = 80;
  this.protocol = 'http:';
  this.options = { ...options, noDelay: options.noDelay !== false, path: null };
  this.keepAlive = !!options.keepAlive;
  this.keepAliveMsecs = options.keepAliveMsecs || 1000;
  const margin = options.agentKeepAliveTimeoutBuffer;
  this.agentKeepAliveTimeoutBuffer = Number.isSafeInteger(margin) && margin >= 0 ? margin : 1000;
  this.maxSockets = options.maxSockets || Agent.defaultMaxSockets;
  this.maxTotalSockets = options.maxTotalSockets === undefined ? Infinity : options.maxTotalSockets;
  if (typeof this.maxTotalSockets !== 'number') {
    throw error('ERR_INVALID_ARG_TYPE', 'maxTotalSockets must be a number', TypeError);
  }
  if (!(this.maxTotalSockets >= 1)) throw error('ERR_OUT_OF_RANGE', 'Invalid maxTotalSockets', RangeError);
  this.maxFreeSockets = options.maxFreeSockets || 256;
  this.scheduling = options.scheduling || 'lifo';
  if (this.scheduling !== 'fifo' && this.scheduling !== 'lifo') {
    throw error('ERR_INVALID_ARG_VALUE', 'Expected fifo or lifo scheduling', TypeError);
  }
  this.totalSocketCount = 0;
  this.sockets = Object.create(null);
  this.freeSockets = Object.create(null);
  this.requests = Object.create(null);
}
inherit(Agent, EventEmitter);
Agent.defaultMaxSockets = Infinity;
Agent.prototype.getName = function (options = {}) {
  let name = [options.host || 'localhost', options.port || '', options.localAddress || ''].join(':');
  if (options.family === 4 || options.family === 6) name += ':' + options.family;
  if (options.socketPath) name += ':' + options.socketPath;
  return name;
};
Agent.prototype.createConnection = function (options, cb) {
  return net.createConnection(options, cb);
};
function removeFrom(table, key, value) {
  const list = table[key];
  if (!list) return;
  const index = list.indexOf(value);
  if (index >= 0) list.splice(index, 1);
  if (!list.length) delete table[key];
}
function createSocket(factory, options, ready) {
  let called = false;
  const done = (err, socket) => {
    if (called) return;
    called = true;
    ready(err, socket);
  };
  try {
    const socket = factory(options, done);
    if (socket) done(null, socket);
  } catch (err) {
    if (called) throw err;
    done(err);
  }
}
function poolOptions(agent, options) {
  const config = { ...options, ...agent.options, path: options.socketPath };
  if (agent.keepAlive) {
    config.keepAlive = true;
    config.keepAliveInitialDelay = agent.keepAliveMsecs;
  }
  return config;
}
// Freeze the partition chosen for this particular request. A later change to
// agent defaults must not place a live TLS connection in a different pool.
const poolAssignments = new WeakMap();
const captureConnection = Symbol('captureConnection');
function assignment(agent, options, req) {
  const existing = poolAssignments.get(options);
  if (existing && existing.agent === agent) return existing;
  const config = poolOptions(agent, options);
  if (req && config.servername == null) {
    const header = req.getHeader?.('host') || '';
    if (typeof header !== 'string') {
      throw error('ERR_INVALID_ARG_TYPE', 'options.headers.host must be a string', TypeError);
    }
    const name = codec.authority(config.host || 'localhost', header);
    config.servername = net.isIP(name) ? '' : name;
  }
  const item = { agent, config, key: agent.getName(config) };
  if (agent[captureConnection]) agent[captureConnection](config);
  poolAssignments.set(options, item);
  return item;
}
const idleSockets = new WeakSet();
const queuedRequests = new WeakMap();
function resumeRequest(req, fn, receiver, ...args) {
  const resource = queuedRequests.get(req);
  if (!resource) return Reflect.apply(fn, receiver, args);
  queuedRequests.delete(req);
  return resource.runInAsyncScope(fn, receiver, ...args);
}
function idleTimeout() { if (idleSockets.has(this)) this.destroy(); }
function idleError() { this.destroy(); }
function idleInput() { this.destroy(); }
function clearIdle(socket) {
  idleSockets.delete(socket);
  socket.removeListener('error', idleError);
  socket.removeListener('data', idleInput);
}
Agent.prototype.reuseSocket = function (socket, req) {
  clearIdle(socket);
  socket.ref?.();
  req.reusedSocket = true;
};
Agent.prototype.keepSocketAlive = function (socket, response = socket._httpMessage?.res) {
  const configured = this.options.timeout || 0;
  const hint = response?.headers?.['keep-alive'] || '';
  const timeout = codec.idleTimeout(configured, String(hint), this.agentKeepAliveTimeoutBuffer);
  socket.setKeepAlive?.(true, this.keepAliveMsecs);
  socket.unref?.();
  socket.setTimeout?.(timeout < 0 ? configured : timeout);
  return timeout >= 0;
};
Agent.prototype.removeSocket = function (socket, options) {
  const { key } = assignment(this, options);
  removeFrom(this.sockets, key, socket);
  removeFrom(this.freeSockets, key, socket);
};
Agent.prototype.createSocket = function (req, options, cb) {
  const { key, config } = assignment(this, options, req);
  createSocket(this.createConnection.bind(this), config, (err, socket) => {
    if (err) {
      cb(err);
      return;
    }
    this.totalSocketCount++;
    const free = () => {
      this._release(socket, options, socket._httpMessage?.res);
      this.emit('free', socket, options);
    };
    const remove = () => {
      socket.removeListener('close', remove);
      socket.removeListener('agentRemove', remove);
      socket.removeListener('free', free);
      if (!socket.destroyed) socket.removeListener('timeout', idleTimeout);
      clearIdle(socket);
      this.removeSocket(socket, options);
      this.totalSocketCount--;
      this._dispatch();
    };
    socket.once('close', remove);
    socket.once('agentRemove', remove);
    socket.on('free', free);
    socket.on('timeout', idleTimeout);
    (this.sockets[key] ||= []).push(socket);
    cb(null, socket);
  });
};
Agent.prototype.addRequest = function (req, options, port, localAddress) {
  if (typeof options === 'string') options = { host: options, port, localAddress };
  const { key } = assignment(this, options, req);
  const free = this.freeSockets[key];
  while (free?.length) {
    const socket = this.scheduling === 'fifo' ? free.shift() : free.pop();
    if (!free.length) delete this.freeSockets[key];
    if (socket.destroyed || !socket.writable || socket.readableEnded) continue;
    if (hasPendingRead(socket)) {
      socket.destroy();
      continue;
    }
    this.reuseSocket(socket, req);
    (this.sockets[key] ||= []).push(socket);
    req.onSocket(socket);
    return;
  }
  if ((this.sockets[key]?.length || 0) >= this.maxSockets || this.totalSocketCount >= this.maxTotalSockets) {
    req._pendingOptions = options;
    queuedRequests.set(req, new R.builtins.async_hooks.AsyncResource('QueuedRequest'));
    (this.requests[key] ||= []).push(req);
    return;
  }
  this.createSocket(req, options, (err, socket) => req.onSocket(socket, err));
};
Agent.prototype._dispatch = function () {
  for (const key of Object.keys(this.requests)) {
    if (!this.freeSockets[key]?.length &&
        (this.totalSocketCount >= this.maxTotalSockets || (this.sockets[key]?.length || 0) >= this.maxSockets)) continue;
    if (!this.freeSockets[key]?.length) {
      const req = this.requests[key][0];
      if (!req || req.destroyed) continue;
      // A replacement socket belongs to the queue until ready. The oldest
      // request can be cancelled while createConnection is still pending.
      this.createSocket(req, req._pendingOptions, (err, socket) => {
        if (err) {
          removeFrom(this.requests, key, req);
          resumeRequest(req, req.onSocket, req, null, err);
          process.nextTick(() => this._dispatch());
        } else socket.emit('free');
      });
      continue;
    }
    const req = this.requests[key].shift();
    if (!this.requests[key].length) delete this.requests[key];
    if (!req.destroyed) resumeRequest(req, this.addRequest, this, req, req._pendingOptions);
  }
};
Agent.prototype._release = function (socket, options, response) {
  const { key } = assignment(this, options);
  const queue = this.requests[key];
  while (queue?.length && queue[0].destroyed) queue.shift();
  if (queue && !queue.length) delete this.requests[key];
  const action = codec.releaseAction(!socket.destroyed && socket.writable && !socket.readableEnded,
    !!queue?.length, this.keepAlive, this.sockets[key]?.length || 0, this.freeSockets[key]?.length || 0,
    this.totalSocketCount, this.maxSockets, this.maxFreeSockets, this.maxTotalSockets);
  if (action === 'handoff') {
    if (hasPendingRead(socket)) {
      // Keep the queue intact. The close listener will dispatch the pending
      // request on a new connection.
      socket.destroy();
      return;
    }
    const next = queue.shift();
    if (!queue.length) delete this.requests[key];
    socket.setTimeout?.(this.options.timeout || 0);
    resumeRequest(next, next.onSocket, next, socket);
    return;
  }
  removeFrom(this.sockets, key, socket);
  if (action === 'close' || !this.keepSocketAlive(socket, response)) {
    socket.destroy();
    return;
  }
  socket._httpMessage = null;
  idleSockets.add(socket);
  socket.on('error', idleError);
  socket.on('data', idleInput);
  (this.freeSockets[key] ||= []).push(socket);
  this._dispatch();
};
Agent.prototype.destroy = function () {
  for (const group of [this.sockets, this.freeSockets]) {
    for (const sockets of Object.values(group)) {
      for (const socket of sockets.slice()) socket.destroy();
    }
  }
};

function clientOptions(input, opts, callback) {
  if (typeof opts === 'function') { callback = opts; opts = undefined; }
  let options;
  const URL = globalThis.URL || R.builtins.url?.URL;
  if (typeof input === 'string' || (URL && input instanceof URL)) {
    if (!URL) R.unsupported('http.request(URL)');
    const url = typeof input === 'string' ? new URL(input) : input;
    options = R.builtins.url.urlToHttpOptions(url);
  } else {
    options = { ...input };
  }
  return [{ ...options, ...opts }, callback];
}
function ClientRequest(input, opts, callback) {
  const [options, listener] = clientOptions(input, opts, callback);
  parserOptions(options);
  for (const key of ['method', 'hostname', 'host']) {
    if (options[key] != null) checkedOption(options, key, 'string');
  }
  if (options.timeout !== undefined) this.timeout = options.timeout = timeoutValue(options.timeout);
  if (options.signal && (typeof options.signal.addEventListener !== 'function' ||
      typeof options.signal.removeEventListener !== 'function')) {
    throw error('ERR_INVALID_ARG_TYPE', 'Expected an AbortSignal for signal', TypeError);
  }
  OutgoingMessage.call(this, options);
  this[kUniqueHeaders] = parseUniqueHeadersOption(options.uniqueHeaders);
  const defaults = options._defaultAgent || http.globalAgent;
  let agent = options.agent;
  if (agent === false) agent = new defaults.constructor();
  else if (!agent && !options.createConnection) agent = defaults;
  if (agent && typeof agent.addRequest !== 'function') {
    throw error('ERR_INVALID_ARG_TYPE', 'Expected an Agent, undefined or false', TypeError);
  }
  const protocol = options.protocol || defaults.protocol;
  if (protocol !== (agent?.protocol || defaults.protocol)) {
    throw error('ERR_INVALID_PROTOCOL', 'Protocol "' + protocol + '" not supported', TypeError);
  }
  this.protocol = protocol;
  this.agent = agent;
  const defaultPort = options.defaultPort || agent?.defaultPort;
  this.host = options.host = options.hostname || options.host || 'localhost';
  this.port = options.port = Number(options.port || defaultPort || defaults.defaultPort);
  this.path = options.path || '/';
  this.timeoutCb = null;
  if (options.method != null && options.method !== '') validateHeaderName(options.method, 'Method');
  this.method = (options.method || 'GET').toUpperCase();
  this.useChunkedEncodingByDefault = codec.bodyDefault(this.method);
  this.shouldKeepAlive = !!agent && (agent.keepAlive || agent.maxSockets !== Infinity);
  this.maxHeaderSize = options.maxHeaderSize;
  this.maxHeadersCount = null;
  this.joinDuplicateHeaders = options.joinDuplicateHeaders;
  this.aborted = this.reusedSocket = false;
  this.upgradeOrConnect = false;
  this.res = null;
  this._options = options;
  if (listener) this.once('response', listener);
  if (options.headers) {
    for (const [name, value] of pairs(options.headers)) this.appendHeader(name, value);
  }
  const name = this.host.includes(':') && this.host[0] !== '[' ? '[' + this.host + ']' : this.host;
  this[kAuthority] = name + (this.port === defaultPort ? '' : ':' + this.port);
  if (options.setHost !== false && options.setDefaultHeaders !== false && !this.hasHeader('host')) {
    this.setHeader('Host', this[kAuthority]);
  }
  if (options.auth && !this.hasHeader('authorization')) {
    this.setHeader('Authorization', 'Basic ' + Buffer.from(options.auth).toString('base64'));
  }
  if (clientCreated.hasSubscribers) clientCreated.publish({ request: this });
  if (options.signal) {
    const signal = options.signal;
    // A pooled socket can outlive several ClientRequests. Do not install a
    // second stream abort handler on the transport for this request's signal.
    delete options.signal;
    const abort = () => {
      // A completed exchange may already have given the socket to another
      // request. The signal only belongs to this request's lifetime.
      if (this.res?.complete && this.writableFinished) return;
      const err = error('ABORT_ERR', 'The operation was aborted');
      err.name = 'AbortError';
      err.cause = signal.reason;
      this.destroy(err);
    };
    if (signal.aborted) { process.nextTick(abort); return; }
    signal.addEventListener('abort', abort, { once: true });
    this.once('close', () => signal.removeEventListener('abort', abort));
  }
  if (agent) agent.addRequest(this, options);
  else createSocket(options.createConnection, { ...options, path: options.socketPath },
    (err, socket) => this.onSocket(socket, err));
}
inherit(ClientRequest, OutgoingMessage);
Object.defineProperty(ClientRequest.prototype, 'path', {
  configurable: true, enumerable: true,
  get() { return this[kPath]; },
  set(value) {
    const path = '' + value;
    if (!codec.validTarget(path)) {
      throw error('ERR_UNESCAPED_CHARACTERS', 'Request path contains unescaped characters', TypeError);
    }
    this[kPath] = path;
  },
});
ClientRequest.prototype._implicitHeader = function (size) {
  prepare(this, this.method + ' ' + this.path + ' HTTP/1.1\r\n', this._messageHeaders.values(), size);
};
ClientRequest.prototype.abort = function () {
  if (!this.aborted) {
    this.aborted = true;
    process.nextTick(() => this.emit('abort'));
    this.destroy();
  }
};
ClientRequest.prototype.destroy = function (err) {
  if (this.destroyed) return this;
  this.destroyed = true;
  this._error = err || null;
  if (this.res?.complete && this.writableFinished && !this.upgradeOrConnect) {
    // The response may still have buffered bytes. Finish draining it before
    // returning the transport to the pool, even for an early iterator return.
    if (!this.res.readableEnded) this.res._dump();
    return this;
  }
  if (this.socket) {
    // Its close listener delivers the request error first and then aborts
    // an incomplete response. Avoid a second, later error on this request.
    this.socket.destroy();
    return this;
  }
  if (this.agent && this._pendingOptions) {
    queuedRequests.delete(this);
    removeFrom(this.agent.requests, assignment(this.agent, this._pendingOptions).key, this);
  }
  process.nextTick(() => {
    if (err) requestError(this, err);
    if (!this.socket) emitClose(this);
  });
  return this;
};
ClientRequest.prototype.setNoDelay = function (on = true) {
  if (this.socket) this.socket.setNoDelay(on);
  else this.once('socket', socket => socket.setNoDelay(on));
  return this;
};
ClientRequest.prototype.setSocketKeepAlive = function (on = false, delay = 0) {
  if (this.socket) this.socket.setKeepAlive(on, delay);
  else this.once('socket', socket => socket.setKeepAlive(on, delay));
  return this;
};
ClientRequest.prototype.clearTimeout = function (cb) { return this.setTimeout(0, cb); };
function forwardTimeout(req, socket) {
  if (req.timeoutCb) return;
  req.timeoutCb = () => req.emit('timeout');
  socket.once('timeout', req.timeoutCb);
}
ClientRequest.prototype.setTimeout = function (ms, cb) {
  ms = timeoutValue(ms);
  if (cb) this.once('timeout', cb);
  const set = socket => {
    forwardTimeout(this, socket);
    if (socket.connecting) socket.once('connect', () => {
      if (!this.destroyed) socket.setTimeout(ms);
    });
    else socket.setTimeout(ms);
  };
  if (this.socket) set(this.socket);
  else this.once('socket', set);
  return this;
};
function requestError(req, err) {
  if (req._reported) return;
  req._reported = true;
  req._error = err;
  if (clientError.hasSubscribers) clientError.publish({ request: req, error: err });
  req.emit('error', err);
}
function reportClose(req, cause) {
  if (req._reported) return;
  const action = codec.clientClose(!!req.socket, req.aborted, !!req.res, !!cause);
  if (action === 'report') requestError(req, cause);
  if (action === 'hangup') requestError(req, error('ECONNRESET', 'socket hang up'));
}
ClientRequest.prototype.onSocket = function (socket, err) {
  const earlyError = cause => { err ||= cause; };
  if (socket && !err) {
    socket._httpMessage = this;
    socket.on('error', earlyError);
  }
  process.nextTick(() => {
    socket?.removeListener('error', earlyError);
    // A transport can become readable between pool selection and this tick.
    // No bytes can belong to the new request before its first write.
    if (!err && !this.destroyed && socket && hasPendingRead(socket)) {
      err = error('ECONNRESET', 'socket hang up');
    }
    if (err || this.destroyed) {
      if (socket) {
        if (!err && !this._error && this.agent?._release && !socket.destroyed) socket.emit('free');
        else socket.destroy();
      }
      reportClose(this, err || this._error);
      emitClose(this);
      return;
    }
    attachClient(this, socket);
    bindSocket(this, socket);
  });
};

function attachClient(req, socket) {
  const resource = R.createAsyncResource('HTTPCLIENTREQUEST', { type: 'HTTPINCOMINGMESSAGE', req });
  const state = {
    socket, stopped: false, message: null,
    parser: codec.make(req.method, req.maxHeaderSize || maxHeaderSize,
      req.maxHeadersCount ?? 2000, !!req.joinDuplicateHeaders),
    onHead, onComplete, onError,
  };
  let responseEnded = false;
  let reusable = false;
  let released = false;
  socket.on('data', onData);
  socket.on('end', onEnd);
  socket.on('close', onClose);
  if (req.timeout !== undefined || req.agent?.options?.timeout) forwardTimeout(req, socket);
  socket.on('error', onError);
  if (req.timeout !== undefined && req.timeout !== (req.agent?.options?.timeout || 0)) {
    socket.setTimeout(req.timeout);
  }
  req.once('finish', release);
  function onData(bytes) { resource.runInAsyncScope(receive, null, state, bytes); }
  function detach() {
    state.stopped = true;
    returnParser(state);
    resource.emitDestroy();
    socket.removeListener('data', onData);
    socket.removeListener('end', onEnd);
    socket.removeListener('close', onClose);
    if (req.timeoutCb) socket.removeListener('timeout', req.timeoutCb);
    socket.removeListener('error', onError);
    socket.removeListener('drain', req._drain);
    req.removeListener('finish', release);
  }
  function onError(err) {
    state.stopped = true;
    if (req.res && !req.res.complete) req.res.destroy(err);
    else if (!req.destroyed) requestError(req, err);
    socket.destroy();
  }
  function onEnd() {
    resource.runInAsyncScope(receive, null, state, Buffer.alloc(0), true);
    if (!req.res && !req.destroyed) requestError(req, error('ECONNRESET', 'socket hang up'));
    if (socket.writable) socket.end();
  }
  function onClose() {
    detach();
    reportClose(req, req._error);
    if (req.res && !req.res.complete) req.res.destroy(resetError());
    emitClose(req);
  }
  function release() {
    if (!responseEnded || !req.writableFinished || req._closed || released) return;
    released = true;
    detach();
    if (reusable && !socket.readableEnded && req.agent?._release) {
      // Detach before user 'end' listeners can destroy the response. Defer
      // allocation to the next tick, after all of those listeners have run.
      req.destroyed = true;
      req.res.socket = null;
      socket.on('error', idleError);
      socket.on('data', idleInput);
      process.nextTick(() => {
        emitClose(req);
        clearIdle(socket);
        socket.emit('free');
      });
    } else {
      socket.destroy();
      process.nextTick(emitClose, req);
    }
  }
  function onComplete() {
    state.stopped = true;
  }
  function onHead(meta, head) {
    if (meta.status < 200 && !meta.upgrade) {
      if (meta.status === 100) req.emit('continue');
      req.emit('information', {
        statusCode: meta.status, statusMessage: meta.reason,
        httpVersion: meta.version, httpVersionMajor: 1, httpVersionMinor: +meta.version.slice(2),
        headers: meta.fields.headers, rawHeaders: meta.fields.raw,
      });
      return;
    }
    const res = state.message = req.res = incoming(IncomingMessage, socket, meta, req.joinDuplicateHeaders);
    if (meta.upgrade) {
      req.upgradeOrConnect = true;
      detach();
      res.complete = true;
      res.push(null);
      socket.emit('agentRemove');
      socket.setTimeout(0);
      if (!req.emit(meta.connect ? 'connect' : 'upgrade', res, socket, head)) socket.destroy();
      emitClose(req);
      return;
    }
    res.req = req;
    reusable = meta.keepAlive && req.shouldKeepAlive;
    const completed = () => {
      finishSignal(res);
      responseEnded = true;
      release();
    };
    res.once('end', completed);
    res.once('close', () => {
      if (res.complete && !responseEnded) completed();
    });
    if (req[kTiming]) {
      req[kTiming](res);
      req[kTiming] = undefined;
    }
    if (clientFinish.hasSubscribers) clientFinish.publish({ request: req, response: res });
    if (!req.emit('response', res)) res._dump();
  }
}

function createServer(options, listener) { return new Server(options, listener); }
function request(input, options, callback) { return new ClientRequest(input, options, callback); }
function get(input, options, callback) {
  const req = request(input, options, callback);
  req.end();
  return req;
}

function frameView(value, name, writable) {
  if (!ArrayBuffer.isView(value)) {
    throw error('ERR_INVALID_ARG_TYPE', name + ' must be an ArrayBuffer view', TypeError);
  }
  if (writable && value.buffer.immutable) {
    throw error('ERR_INVALID_ARG_VALUE', "'" + name + "' must not be backed by an immutable ArrayBuffer", TypeError);
  }
  return value.byteLength ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(0);
}
function maskView(value) {
  const key = frameView(value, 'mask', false);
  if (key.length !== 4) throw error('ERR_INVALID_ARG_VALUE', 'Expected four mask bytes', TypeError);
  return key;
}
function websocketMask(source, mask, output, offset, length) {
  const bytes = frameView(source, 'source', false);
  const key = maskView(mask);
  const target = frameView(output, 'output', true);
  integer('offset', offset);
  integer('length', length);
  if (length > bytes.length || offset + length > target.length) {
    throw error('ERR_OUT_OF_RANGE', 'Offset or length outside the supplied views', RangeError);
  }
  const delta = target.byteOffset + offset - bytes.byteOffset;
  codec.mask(bytes, key, target, offset, length, bytes.buffer === target.buffer && delta > 0 && delta < length);
}
function websocketUnmask(buffer, mask) {
  const bytes = frameView(buffer, 'buffer', true);
  codec.mask(bytes, maskView(mask), bytes, 0, bytes.length, false);
}

// Standalone parsers use the same MoonBit framing state as HTTP sockets. The
// binding exposes callback slots and coalesces body fragments per execute().
const parserStates = new WeakMap();
const parserReasons = {
  HPE_PAUSED: 'Paused',
  HPE_HEADER_OVERFLOW: 'Header overflow',
  HPE_INVALID_EOF_STATE: 'Invalid EOF state',
  HPE_INVALID_HEADER_TOKEN: 'Invalid header token',
  HPE_INVALID_METHOD: 'Invalid method encountered',
  HPE_INVALID_URL: 'Invalid URL',
  HPE_INVALID_CONTENT_LENGTH: 'Invalid character in Content-Length',
  HPE_INVALID_CHUNK_SIZE: 'Invalid character in chunk size',
};
function parserFailure(code, bytesParsed) {
  const reason = parserReasons[code] || code;
  return Object.assign(error(code, 'Parse Error: ' + reason), { reason, bytesParsed });
}
function retireParser(instance) {
  const state = parserStates.get(instance);
  if (!state) return;
  parserStates.delete(instance);
  state.retired = true;
  if (!state.running) codec.release(state.parser);
}
function driveParser(instance, bytes, eof) {
  const state = parserStates.get(instance);
  if (!state) throw new TypeError('HTTPParser must be initialized before use');
  if (state.running) throw new TypeError('HTTPParser is already executing');
  if (state.paused) return parserFailure('HPE_PAUSED', 0);
  if (state.failed && eof) return;
  const parser = state.parser;
  const fragments = [];
  let size = 0;
  let pos = 0;
  const notify = (slot, ...args) => {
    if (state.retired) return;
    const fn = instance[slot];
    if (typeof fn === 'function') return fn.call(instance, ...args);
  };
  const flush = () => {
    if (size) {
      notify(HTTPParser.kOnBody, Buffer.concat(fragments, size));
      fragments.length = size = 0;
    }
  };
  const fields = raw => {
    // llhttp's JS interface flushes a block after 31 name-value pairs.
    // Once the parser enters this mode, later messages expose their URL and
    // headers through the same callback until the next initialize().
    state.flushed = true;
    for (let start = 0; (start === 0 || start < raw.length) && !state.retired; start += 62) {
      notify(HTTPParser.kOnHeaders, raw.slice(start, start + 62), state.url);
      state.url = '';
    }
  };
  state.current = bytes;
  state.running = true;
  try {
    while (!state.retired) {
      if (pos < bytes.length && codec.idle(parser)) {
        notify(HTTPParser.kOnMessageBegin);
        if (state.retired) break;
      }
      pos = codec.advance(parser, bytes, pos, eof);
      const event = codec.event(parser);
      if (event === 'body') {
        const part = bytes.subarray(codec.bodyStart(parser), pos);
        if (size + part.length > 65536) flush();
        fragments.push(part);
        size += part.length;
        continue;
      }
      flush();
      if (state.retired || !event) break;
      if (event === 'pairLimit') {
        const limit = instance.maxHeaderPairs;
        codec.pairLimit(parser, typeof limit === 'number' && limit > 0 ?
          Math.min(2147483647, Math.trunc(limit)) : 0);
      } else if (event === 'headers') {
        const head = JSON.parse(codec.payload(parser));
        const request = state.request;
        state.url = head.url;
        let raw = head.fields.raw;
        if (raw.length > 62 || state.flushed) {
          fields(raw);
          raw = undefined;
        }
        const result = notify(HTTPParser.kOnHeadersComplete,
          +head.version[0], +head.version.slice(2), raw,
          request ? codec.methods.indexOf(head.method) : undefined,
          request && raw ? head.url : undefined,
          request ? undefined : head.status, request ? undefined : head.reason,
          head.upgrade, head.keepAlive);
        state.upgrade = head.upgrade || result === 2;
        if (state.upgrade || result === 1) codec.skipBody(parser);
      } else if (event === 'complete') {
        const trailers = codec.payload(parser);
        if (trailers) fields(JSON.parse(trailers).raw);
        notify(HTTPParser.kOnMessageComplete);
        if (state.upgrade) break;
      } else if (event === 'error') {
        state.failed = true;
        return parserFailure(codec.payload(parser), pos);
      }
    }
    return eof ? undefined : pos;
  } finally {
    state.current = null;
    state.running = false;
    // A callback may have freed or reinitialized its parser. Never recycle
    // the frame's state while the callback can still reference it.
    if (state.retired) codec.release(parser);
  }
}
class HTTPParser {
  initialize(type, resource, size = 0, lenientFlags = 0) {
    if (type !== HTTPParser.REQUEST && type !== HTTPParser.RESPONSE) {
      throw error('ERR_INVALID_ARG_VALUE', 'Invalid HTTP parser type', TypeError);
    }
    if (lenientFlags) R.unsupported('_http_common.HTTPParser.initialize (strict parsing only)');
    integer('maxHeaderSize', size);
    retireParser(this);
    const request = type === HTTPParser.REQUEST;
    const parser = codec.make(request ? '' : 'GET', size || maxHeaderSize, 0, false);
    if (request) codec.pairLimit(parser, -1);
    parserStates.set(this, { parser, request, paused: false, current: null });
  }
  execute(input) {
    if (!(input instanceof Uint8Array)) throw error('ERR_INVALID_ARG_TYPE', 'Expected a Buffer', TypeError);
    return driveParser(this, input, false);
  }
  finish() { return driveParser(this, Buffer.alloc(0), true); }
  getCurrentBuffer() { return Buffer.from(parserStates.get(this)?.current || []); }
  pause() { parserStates.get(this).paused = true; }
  resume() { parserStates.get(this).paused = false; }
  close() { retireParser(this); }
  free() { retireParser(this); }
  remove() { retireParser(this); }
  consume() { R.unsupported('_http_common.HTTPParser.consume (native stream handles are unavailable)'); }
  unconsume() { R.unsupported('_http_common.HTTPParser.unconsume (native stream handles are unavailable)'); }
}
Object.assign(HTTPParser, {
  REQUEST: 1, RESPONSE: 2, kOnMessageBegin: 0, kOnHeaders: 1, kOnHeadersComplete: 2,
  kOnBody: 3, kOnMessageComplete: 4, kOnExecute: 5, kOnTimeout: 6, HPE_PAUSED: 21, kLenientNone: 0,
});
function freeParser(parser, request, socket) {
  if (!parser) return;
  retireParser(parser);
  if (request?.parser === parser) request.parser = null;
  if (socket?.parser === parser) socket.parser = null;
  for (let i = HTTPParser.kOnMessageBegin; i <= HTTPParser.kOnTimeout; i++) delete parser[i];
}
function hasPendingRead(socket) {
  if (socket.connecting) return false;
  const handle = socket._handle;
  return typeof handle?.hasPendingRead === 'function' && handle.hasPendingRead() === true;
}
const agentModule = {
  Agent, hasPendingRead,
  globalAgent: new Agent({ keepAlive: true, scheduling: 'lifo', timeout: 5000 }),
};
const http = {
  Agent, Server, ServerResponse, ClientRequest, IncomingMessage, OutgoingMessage,
  createServer, request, get, validateHeaderName, validateHeaderValue, isValidHeaderName,
  isValidHeaderValue, setMaxIdleHTTPParsers, websocketMask, websocketUnmask, STATUS_CODES,
  METHODS: codec.methods.slice().sort(), maxHeaderSize,
  setGlobalProxyFromEnv() {
    R.unsupported('http.setGlobalProxyFromEnv (only direct connections are supported)');
  },
  _connectionListener: connectionListener,
  get globalAgent() { return agentModule.globalAgent; },
  set globalAgent(agent) { agentModule.globalAgent = agent; },
};
for (const name of ['WebSocket', 'CloseEvent', 'MessageEvent']) {
  Object.defineProperty(http, name, { enumerable: true, configurable: true, get() { return globalThis[name]; } });
}
R.builtins.http = http;
// Legacy entry points share the actual constructors, symbols and agent. This
// preserves instanceof checks and custom IncomingMessage implementations.
R.builtins._http_agent = agentModule;
R.builtins._http_client = { ClientRequest };
R.builtins._http_server = {
  STATUS_CODES, Server, ServerResponse, _connectionListener: connectionListener,
  kServerResponse, httpServerPreClose, kConnectionsCheckingInterval,
  setupConnectionsTracking, storeHTTPOptions,
};
R.builtins._http_incoming = {
  IncomingMessage, kDetachAbortSignal, kHeadersCount, asciiEqualIgnoreCase: codec.asciiMatch,
  getRawHeader, readStart, readStop,
};
R.builtins._http_outgoing = {
  OutgoingMessage, kHighWaterMark, kUniqueHeaders, parseUniqueHeadersOption,
  isValidHeaderName, isValidHeaderValue, validateHeaderName, validateHeaderValue,
};
R.builtins._http_common = {
  HTTPParser, freeParser, kIncomingMessage,
  chunkExpression: /(?:^|\W)chunked(?:$|\W)/i,
  continueExpression: /(?:^|\W)100-continue(?:$|\W)/i,
  _checkIsHttpToken: value => codec.token('' + value),
  _checkInvalidHeaderChar: (value, fetchMode) => !(fetchMode ? codec.fetchValue : codec.value)('' + value),
  methods: codec.methods, CRLF: '\r\n',
  parsers: { get max() { return codec.capacity(); } },
};
R.httpInternals = { clientOptions, configureServer, captureConnection, pairs, appendHeaderValue, earlyHints };
