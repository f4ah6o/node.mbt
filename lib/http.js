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
const kEndCallbacks = Symbol('http.endCallbacks');
const kEndError = Symbol('http.endError');
const kBatch = Symbol('http.chunkBatch');
const kSocket = Symbol('http.outgoing.socket');
const kConnecting = Symbol('http.client.connecting');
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
// Socket and standalone parser handles own the same kind of MoonBit state.
// A transport owns one handle until the last response, upgrade or close.
function attachParser(state, options, outgoing = null) {
  const parser = state.socket.parser = state.handle = new HTTPParser();
  parserStates.set(parser, {
    parser: state.parser, request: !outgoing, current: null, transport: state,
  });
  parser.socket = state.socket;
  parser.incoming = null;
  parser.outgoing = outgoing;
  parser.maxHeaderPairs = typeof options.maxHeadersCount === 'number' ?
    options.maxHeadersCount << 1 : 2000;
  parser.joinDuplicateHeaders = outgoing ? options.joinDuplicateHeaders : null;
  if (outgoing) outgoing.parser = parser;
}
function returnParser(state) {
  const parser = state.handle;
  state.handle = null;
  if (parser) freeParser(parser, parser.outgoing, state.socket);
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
    throw error('ERR_INVALID_HTTP_TOKEN', label + ' must be a valid HTTP token ["' + R.builtins.util.format('%s', name) + '"]', TypeError);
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
function validateChunk(data) {
  if (typeof data === 'string' || data instanceof Uint8Array) return;
  if (data === null) throw error('ERR_STREAM_NULL_VALUES', 'May not write null values to stream', TypeError);
  const received = data == null ? String(data) : typeof data === 'object' ?
    'an instance of ' + data.constructor?.name : 'type ' + typeof data + ' (' + String(data) + ')';
  throw error('ERR_INVALID_ARG_TYPE', 'The "chunk" argument must be of type string or an instance of ' +
    'Buffer or Uint8Array. Received ' + received, TypeError);
}
function toBuffer(data, encoding) {
  if (typeof data === 'string') return Buffer.from(data, encoding);
  if (Buffer.isBuffer(data)) return data;
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

const kIncomingMessage = Symbol('IncomingMessage');
const kOptimizeEmpty = Symbol('http.optimizeEmptyRequests');
const kServerResponse = Symbol('ServerResponse');
const kConnectionsCheckingInterval = Symbol('http.server.connectionsCheckingInterval');
const kPath = Symbol('kPath');
const kHeadersCount = Symbol('kHeadersCount');
const kTrailersCount = Symbol('http.trailersCount');
const kHeaders = Symbol('http.incoming.headers');
const kTrailers = Symbol('http.incoming.trailers');
const kHeadersDistinct = Symbol('http.incoming.headersDistinct');
const kTrailersDistinct = Symbol('http.incoming.trailersDistinct');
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
  this.rawHeaders = [];
  this[kHeadersCount] = this[kTrailersCount] = 0;
  this.rawTrailers = [];
  this.joinDuplicateHeaders = this._dumped = this._consuming = false;
  this.upgrade = this.method = this.statusCode = this.statusMessage = null;
  this.url = '';
}
inherit(IncomingMessage, Readable);
function fieldView(slot, trailer, distinct) {
  return {
    get() {
      if (this[slot]) return this[slot];
      const fields = this[slot] = distinct ? Object.create(null) : {};
      const raw = trailer ? this.rawTrailers : this.rawHeaders;
      const count = this[trailer ? kTrailersCount : kHeadersCount];
      const add = distinct ? this._addHeaderLineDistinct : this._addHeaderLine;
      for (let i = 0; i < count; i += 2) add.call(this, raw[i], raw[i + 1], fields);
      return fields;
    },
    set(value) { this[slot] = value; },
  };
}
Object.defineProperties(IncomingMessage.prototype, {
  headers: fieldView(kHeaders, false, false),
  headersDistinct: fieldView(kHeadersDistinct, false, true),
  trailers: fieldView(kTrailers, true, false),
  trailersDistinct: fieldView(kTrailersDistinct, true, true),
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
  // A listener installed immediately after destroy(err) still receives
  // the failure. Cleanly consumed messages complete synchronously.
  if (err == null && !this.aborted) done();
  else process.nextTick(() => done(this.listenerCount('error') ? err : null));
};
IncomingMessage.prototype._dump = function () {
  if (this._dumped) return;
  this._dumped = true;
  this.removeAllListeners('data');
  if (this.complete && !this.destroyed && !this.readableLength) this.read(0);
  else this.resume();
};
IncomingMessage.prototype._dumpAndCloseReadable = function () {
  // A bodyless message can skip Readable events without destroying the
  // underlying keep-alive socket or marking the request as aborted.
  this._dumped = true;
  const state = this._readableState;
  state.endEmitted = state.ended = true;
  state.destroyed = state.closed = state.closeEmitted = true;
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
  if (this.complete) {
    this.rawTrailers = raw;
    this[kTrailersCount] = count;
  } else {
    this.rawHeaders = raw;
    this[kHeadersCount] = count;
  }
  // The merged view is live if a listener captured it before the fields
  // arrived. A distinct view is a snapshot of the raw pairs at first access.
  const fields = this[this.complete ? kTrailers : kHeaders];
  if (fields) {
    for (let i = 0; i < count; i += 2) this._addHeaderLine(raw[i], raw[i + 1], fields);
  }
};

function incoming(Ctor, socket, meta, join) {
  const msg = new Ctor(socket);
  msg.httpVersion = meta.version;
  msg.httpVersionMajor = +meta.version[0];
  msg.httpVersionMinor = +meta.version.slice(2);
  msg.joinDuplicateHeaders = !!join;
  msg._addHeaderLines(meta.fields.raw, meta.fields.raw.length);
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
  if (state.stopped || !state.parser) return;
  const record = parserStates.get(state.handle);
  const previous = record.current;
  record.current = bytes;
  record.running = true;
  try {
    receivePacket(state, bytes, eof);
  } finally {
    record.current = previous;
    record.running = previous !== null;
    if (record.retired && !record.running) codec.release(record.parser);
  }
}
function receivePacket(state, bytes, eof) {
  const parser = state.parser;
  // As with the standalone HTTPParser, coalesce fragments within a read.
  // Never join payloads across different messages or socket reads.
  const fragments = [];
  let size = 0;
  function flush() {
    if (!size) return;
    const message = state.message;
    const body = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, size);
    fragments.length = size = 0;
    if (message && !message._dumped && !message.push(body)) {
      state.paused = message;
      readStop(state.socket);
    }
  }
  let pos = 0;
  while (!state.stopped && !state.socket.destroyed) {
    // A pipelined request can begin in the same read that finished its
    // predecessor. Idle keep-alive time is excluded from request deadlines.
    if (state.startedAt === null && pos < bytes.length) state.startedAt = H.now();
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
    if (state.stopped || state.socket.destroyed) return;
    switch (event) {
      case 'headers': {
        const head = JSON.parse(codec.payload(parser));
        state.onHead(head, bytes.subarray(pos));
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
          m._addHeaderLines(fields.raw, fields.raw.length);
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
  this.maxRequestsOnConnectionReached = false;
  this.sendDate = false;
  this.strictContentLength = false;
  this[kSocket] = null;
  this._header = null;
  this._headerSent = this._closed = this._done = this._needDrain = false;
  // writeHead can send its fields directly only until the first setHeader.
  // Removing the last staged header must preserve that distinction.
  this._messageHeaders = null;
  this._removed = new Set();
  this[kHighWaterMark] = options.highWaterMark ?? R.builtins.stream.getDefaultHighWaterMark(false);
  this.outputData = [];
  this.outputSize = this._written = this._corked = this._stringBytes = 0;
  this._trailer = '';
  this._hasBody = true;
  this._error = null;
  this._drain = () => {
    if (this._needDrain && !this._stringBytes && !this[kBatch] && !this.finished && !this.destroyed) {
      this._needDrain = false;
      this.emit('drain');
    }
  };
}
inherit(OutgoingMessage, Stream);
Object.defineProperties(OutgoingMessage.prototype, {
  socket: {
    get() { return this[kSocket]; },
    set(value) {
      const previous = this[kSocket];
      if (previous === value) return;
      for (let i = 0; i < this._corked; i++) {
        value?.cork();
        previous?.uncork();
      }
      this[kSocket] = value;
    },
  },
  connection: { get() { return this.socket; }, set(s) { this.socket = s; } },
  headersSent: { get() { return this._header !== null; } },
  writableEnded: { get() { return this.finished; } },
  writableFinished: { get() { return this._done; } },
  writableNeedDrain: { get() { return this._needDrain && !this.finished && !this.destroyed; } },
  writableObjectMode: { get() { return false; } },
  writableLength: { get() {
    const buffered = this[kBatch] ? codec.pendingChunkSize(
      this[kBatch].length, this._headerSent ? 0 : this._header?.length ?? 0) : 0;
    return this.outputSize + this._stringBytes + buffered + (this.socket?.writableLength || 0);
  } },
  writableHighWaterMark: { get() { return this.socket?.writableHighWaterMark ?? this[kHighWaterMark]; } },
  writableCorked: { get() { return this._corked; } },
  closed: { get() { return this._closed; } },
  errored: { get() { return this._error; } },
});

function editable(msg, action) {
  if (msg._header != null) {
    throw error('ERR_HTTP_HEADERS_SENT', 'Cannot ' + action + ' headers after they are sent to the client');
  }
}
function lower(name) {
  if (typeof name !== 'string') throw R.invalidArgType('name', 'string', name);
  return name.toLowerCase();
}
OutgoingMessage.prototype.setHeader = function (name, value) {
  editable(this, 'set');
  validateHeaderName(name);
  validateHeaderValue(name, value);
  (this._messageHeaders ??= new Map()).set(name.toLowerCase(), [name, value]);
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
  validateHeaderName(name);
  const key = name.toLowerCase();
  const current = this._messageHeaders?.get(key);
  if (!current) return this.setHeader(name, value);
  validateHeaderValue(name, value);
  current[1] = appendHeaderValue(current[1], value);
  return this;
};
OutgoingMessage.prototype.setHeaders = function (headers) {
  editable(this, 'set');
  if (!headers || Array.isArray(headers) ||
      typeof headers.keys !== 'function' || typeof headers.get !== 'function') {
    throw error('ERR_INVALID_ARG_TYPE',
      'The "headers" argument must be an instance of Headers or Map. Received ' + R.received(headers), TypeError);
  }
  // The Headers iterator yields one entry per Set-Cookie. Its get() joins
  // values with commas, which may also occur inside an Expires attribute.
  let cookies;
  for (const pair of headers) {
    const name = pair[0], value = pair[1];
    if (name === 'set-cookie') cookies = appendHeaderValue(cookies ?? [], value);
    else this.setHeader(name, value);
  }
  if (cookies) this.setHeader('set-cookie', cookies);
  return this;
};
OutgoingMessage.prototype.getHeader = function (name) {
  const key = lower(name);
  return this._messageHeaders?.get(key)?.[1];
};
OutgoingMessage.prototype.hasHeader = function (name) {
  const key = lower(name);
  return this._messageHeaders?.has(key) ?? false;
};
OutgoingMessage.prototype.removeHeader = function (name) {
  editable(this, 'remove');
  const key = lower(name);
  this._messageHeaders?.delete(key);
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
  for (const [key, pair] of this._messageHeaders || []) out[key] = pair[1];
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
  this._corked++;
  this.socket?.cork();
};
OutgoingMessage.prototype.uncork = function () {
  if (!this._corked) return;
  const socket = this.socket;
  try {
    if (--this._corked === 0 && this[kBatch]) flushBatch(this);
  } finally {
    socket?.uncork();
  }
  if (this.writableNeedDrain && !this.writableLength) this._drain();
};
function releaseCorks(msg) {
  for (let i = msg._corked; i > 0; i--) msg.uncork();
}
function cancelBatch(msg) {
  // For a fixed length body the corked bytes already belong to the socket.
  // Let socket.destroy() reject them instead of releasing them to the wire.
  if (msg[kBatch]) releaseCorks(msg);
}
OutgoingMessage.prototype[EventEmitter.captureRejectionSymbol] = function (err, event) {
  this.destroy(err);
};
OutgoingMessage.prototype.destroy = function (err) {
  if (this.destroyed) return this;
  this.destroyed = true;
  this._error = err;
  cancelBatch(this);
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
  return Object.fromEntries(this._messageHeaders?.values() || []);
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
    const advertiseKeepAlive = !!msg.shouldKeepAlive && !msg.maxRequestsOnConnectionReached;
    out += codec.connection(advertiseKeepAlive, msg._keepAliveTimeout || 0,
      msg._maxRequestsPerSocket | 0, !fields.has('keep-alive'));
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
  const finished = msg.finished;
  msg.socket = socket;
  socket.on('drain', msg._drain);
  msg.emit('socket', socket);
  if (msg instanceof ClientRequest && clientStart.hasSubscribers) clientStart.publish({ request: msg });
  if (!socket.writable || msg.destroyed) return;
  if (finished) finishSending(msg);
  msg._flush();
}
OutgoingMessage.prototype._finish = function () {
  this.emit('prefinish');
};
OutgoingMessage.prototype._flush = function () {
  if (!this.socket?.writable) return;
  const accepted = flushQueue(this);
  if (this.finished) this._finish();
  // The message queue can fill before the socket is assigned. A socket with
  // more room (or a synchronous _write) then has no drain event of its own.
  else if (accepted !== false) this._drain();
};
// A socket listener can write or end synchronously. Flush the pending prefix
// before *any* direct write, including those made inside that listener.
function flushQueue(msg) {
  const queue = msg.outputData;
  if (!queue.length) return;
  const socket = msg.socket;
  msg.outputData = [];
  msg.outputSize = 0;
  let accepted;
  socket.cork();
  try {
    for (const entry of queue) {
      const { data, encoding, callback } = entry;
      entry.data = null;
      accepted = socket.write(data, encoding, callback);
    }
  } finally {
    socket.uncork();
  }
  // A transport reaching its own high water mark cannot retroactively
  // change a previously successful OutgoingMessage.write() into false.
  return accepted;
}
function send(msg, data, cb, encoding) {
  if (!msg.socket) {
    msg.outputData.push({ data, encoding, callback: cb });
    msg.outputSize += data.length;
    if (msg.outputSize >= msg.writableHighWaterMark) msg._needDrain = true;
    return !msg._needDrain;
  }
  flushQueue(msg);
  const ok = encoding ? msg.socket.write(data, encoding, cb) : msg.socket.write(data, cb);
  if (!ok) msg._needDrain = true;
  return ok;
}
function sendTextChunk(msg, text, size, cb) {
  // A Duplex with decodeStrings=false measures UTF-16 code units, whereas the
  // HTTP high water mark and chunk size describe octets. Account for the
  // difference until the write callback, including the no-socket-drain case.
  const extra = size - text.length;
  msg._stringBytes += extra;
  const data = codec.chunkPrefix(size) + text + '\r\n';
  flushQueue(msg);
  const accepted = msg.socket.write(data, 'utf8', err => {
    msg._stringBytes -= extra;
    if (cb) cb(err);
    if (!err && !msg.writableLength && !msg.socket?.writableNeedDrain) msg._drain();
  });
  if (!accepted || msg.writableLength >= msg.writableHighWaterMark) msg._needDrain = true;
  return !msg._needDrain;
}
// One or more cork() calls keep writes in one HTTP/1.1 chunk. Preserve
// string chunks for sockets which implement decodeStrings=false, and retain
// callbacks in write order until the final CRLF is accepted by the socket.
function flushBatch(msg) {
  const batch = msg[kBatch];
  msg[kBatch] = null;
  const socket = msg.socket;
  if (msg.destroyed || socket?.destroyed) {
    const err = msg._error || socket?.errored ||
      error('ERR_STREAM_DESTROYED', 'Cannot call write after a stream was destroyed');
    for (const cb of batch.callbacks) process.nextTick(cb, err);
    return;
  }
  let prefix = codec.chunkPrefix(batch.length).slice(0, -2);
  if (!msg._headerSent && msg._header != null) {
    prefix = msg._header + prefix;
    msg._headerSent = true;
  }
  const crlf = Buffer.from('\r\n');
  send(msg, prefix, null, 'latin1');
  send(msg, crlf);
  for (const part of batch.parts) send(msg, part);
  send(msg, crlf, err => {
    for (const cb of batch.callbacks) cb(err);
    if (!err && msg.writableNeedDrain && !msg.writableLength) msg._drain();
  });
}
function automaticUncork(msg) {
  if (msg._corked) msg.uncork();
}
function queueBody(msg, chunk, final, cb, text) {
  let head = '';
  if (!msg._headerSent && msg._header != null) {
    head = msg._header;
    msg._headerSent = true;
  }
  if (msg.chunkedEncoding) {
    if (chunk.length) {
      const crlf = Buffer.from('\r\n');
      send(msg, head + codec.chunkPrefix(chunk.length).slice(0, -2), null, 'latin1');
      send(msg, crlf, null);
      send(msg, text ?? chunk, null);
      const ok = send(msg, crlf, final ? () => {} : cb);
      if (!final) return ok;
      head = '';
    }
    if (final) head += '0\r\n' + msg._trailer + '\r\n';
  } else if (chunk.length) {
    if (text !== undefined && !/[^\x00-\x7f]/.test(head)) return send(msg, head + text, cb);
    if (head) send(msg, head, null, 'latin1');
    return send(msg, text ?? chunk, cb);
  }
  return send(msg, head, cb, 'latin1');
}
function transmit(msg, chunk, final, cb, text, writing = false) {
  if (!msg.headersSent) msg._implicitHeader(final ? chunk.length : null);
  if (msg._hasBody) {
    const written = msg._written + chunk.length;
    if (msg.strictContentLength && msg._contentLength != null &&
        (written > msg._contentLength || (final && written !== msg._contentLength))) {
      throw error('ERR_HTTP_CONTENT_LENGTH_MISMATCH', 'Body size does not match Content-Length');
    }
    msg._written = written;
    if (writing && msg.socket && !msg.socket.writableCorked) {
      msg.cork();
      process.nextTick(automaticUncork, msg);
    }
    if (msg.chunkedEncoding && msg._corked > 0 && (chunk.length || msg[kBatch])) {
      const batch = msg[kBatch] ??= { length: 0, parts: [], callbacks: [] };
      batch.length += chunk.length;
      if (chunk.length) {
        const rawText = text !== undefined && msg.socket?._writableState?.decodeStrings === false;
        batch.parts.push(rawText ? text : chunk);
      }
      if (!final) {
        if (cb) batch.callbacks.push(cb);
        if (msg.writableLength >= msg.writableHighWaterMark) msg._needDrain = true;
        return !msg._needDrain;
      }
      // A final batch is one HTTP chunk. Cork the transport separately
      // while writing its size, delimiters and original data pieces.
      const socket = msg.socket;
      socket?.cork();
      try { flushBatch(msg); } finally { socket?.uncork(); }
      chunk = Buffer.alloc(0);
    }
    if (!msg.socket || (final && msg._header != null)) {
      return queueBody(msg, chunk, final, cb, text);
    }
  }
  const parts = [];
  if (!msg._headerSent && msg._header != null) {
    parts.push(Buffer.from(msg._header, 'latin1'));
    msg._headerSent = true;
  }
  if (msg._hasBody) {
    if (chunk.length) {
      if (!final && msg.chunkedEncoding && text !== undefined && msg.socket?._writableState?.decodeStrings === false) {
        if (parts.length) send(msg, parts[0]);
        return sendTextChunk(msg, text, chunk.length, cb);
      }
      if (msg.chunkedEncoding) parts.push(Buffer.from(codec.chunkPrefix(chunk.length)));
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
  if (typeof cb !== 'function') cb = undefined;
  validateChunk(data);
  // Even if the socket has already closed, an accepted end() takes
  // precedence over destruction when reporting a subsequent write().
  if (this.finished) {
    afterEnd(this, cb);
    return false;
  }
  if (this.destroyed) {
    if (cb) process.nextTick(cb, error('ERR_STREAM_DESTROYED', 'Cannot call write after a stream was destroyed'));
    return false;
  }
  const text = typeof data === 'string' && (!encoding || /^utf-?8$/i.test(encoding)) ? data : undefined;
  return transmit(this, toBuffer(data, encoding), false, cb, text, true);
};
function completedWrite(msg, err) {
  if (msg._done || msg[kEndError]) return;
  // close can race a completed transport write. Only an actual write
  // failure, including one supplied to destroy(error), cancels finish.
  const failure = err || msg._error || msg.socket?.errored ||
    (msg.socket?._hadError && error('ERR_STREAM_DESTROYED', 'Cannot call end after a stream was destroyed'));
  if (failure) msg[kEndError] = failure;
  else msg._done = true;
  const callbacks = msg[kEndCallbacks];
  msg[kEndCallbacks] = null;
  if (callbacks) {
    for (let i = 0; i < callbacks.length; i++) callbacks[i](failure || null);
  }
  if (!failure) msg.emit('finish');
}
OutgoingMessage.prototype.end = function (data, encoding, cb) {
  if (typeof data === 'function') { cb = data; data = undefined; }
  if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
  if (typeof cb !== 'function') cb = undefined;
  if (this.finished) {
    if (data) {
      if (!this.destroyed) afterEnd(this, cb);
    } else if (cb) {
      if (this._done) cb(error('ERR_STREAM_ALREADY_FINISHED', 'Cannot call end after a stream was finished'));
      else if (this[kEndError]) process.nextTick(cb, this[kEndError]);
      else (this[kEndCallbacks] ??= []).push(cb);
    }
    return this;
  }
  if (data) validateChunk(data);
  if (this.destroyed) {
    // A framework can close a response while retaining an open transport.
    // Complete outstanding writes without sending another payload.
    if (!data && !this.headersSent) this._implicitHeader(0);
    if (this.socket && !this.socket.destroyed) {
      if (cb) this[kEndCallbacks] = [cb];
      this.socket.write(Buffer.alloc(0), err => completedWrite(this, err));
    }
    this.finished = true;
    if (this.socket?._httpMessage === this) this._finish();
    return this;
  }
  const chunk = data ? toBuffer(data, encoding) : Buffer.alloc(0);
  if (cb) this[kEndCallbacks] = [cb];
  const text = typeof data === 'string' && (!encoding || /^utf-?8$/i.test(encoding)) ? data : undefined;
  const socket = (data || !this.headersSent) && this.socket;
  if (socket) socket.cork();
  try {
    transmit(this, chunk, true, err => completedWrite(this, err), text);
  } catch (err) {
    if (socket) socket.uncork();
    throw err;
  }
  this.finished = true;
  if (this.socket) finishSending(this);
  releaseCorks(this);
  if (this.socket?.writableCorked) this.socket.uncork();
  if (this.socket?._httpMessage === this) this._finish();
  return this;
};

const serverResponses = new WeakSet();
function ServerResponse(req, options = {}) {
  serverResponses.add(this);
  OutgoingMessage.call(this, options);
  this.req = req;
  this.sendDate = true;
  this._rejectBody = !!options.rejectNonStandardBodyWrites;
  this._sent100 = this._expect_continue = false;
  this.shouldKeepAlive = req.httpVersionMinor === 1;
  this[kTiming] = startTiming(req, true);
  this.useChunkedEncodingByDefault = this.shouldKeepAlive || codec.hasToken(req.headers?.te || '', 'chunked');
  if (serverCreated.hasSubscribers) serverCreated.publish({ request: req, response: this });
}
inherit(ServerResponse, OutgoingMessage);
ServerResponse.prototype.statusCode = 200;
ServerResponse.prototype.statusMessage = undefined;
function responseSocketClosed() {
  if (this._httpMessage) emitClose(this._httpMessage);
}
ServerResponse.prototype.assignSocket = function (socket) {
  if (socket._httpMessage) throw error('ERR_HTTP_SOCKET_ASSIGNED', 'Socket already assigned');
  socket._httpMessage = this;
  socket.on('close', responseSocketClosed);
  bindSocket(this, socket);
};
ServerResponse.prototype.detachSocket = function (socket) {
  socket.removeListener('drain', this._drain);
  socket.removeListener('close', responseSocketClosed);
  socket._httpMessage = null;
  this.socket = null;
};
function responseHead(res, code, reason, headers, knownSize) {
  editable(res, 'write');
  if (typeof code === 'symbol') throw new TypeError('Cannot convert a Symbol value to a number');
  if (typeof code === 'bigint') throw new TypeError('Cannot mix BigInt and other types, use explicit conversions');
  const n = code | 0;
  if (n < 100 || n > 999) {
    throw error('ERR_HTTP_INVALID_STATUS_CODE', R.builtins.util.format('Invalid status code: %s', code), RangeError);
  }
  if (typeof reason !== 'string') {
    if (reason != null) headers = reason;
    reason = res.statusMessage || STATUS_CODES[n] || 'unknown';
  }
  if (!codec.value(reason)) throw error('ERR_INVALID_CHAR', 'Invalid character in statusMessage', TypeError);
  res.statusCode = n;
  res.statusMessage = reason;
  let fields;
  if (headers && !res._messageHeaders) {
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
    fields = res._messageHeaders?.values() || [];
  }
  if (res._expect_continue && !res._sent100) res.shouldKeepAlive = false;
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
  cancelBatch(msg);
  msg.emit('close');
}
function resetError(cause) {
  const err = error('ECONNRESET', 'aborted');
  if (cause) Object.defineProperty(err, 'cause', {
    value: cause, configurable: true, writable: true,
  });
  return err;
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
  checkedOption(options, 'optimizeEmptyRequests', 'boolean');
  this[kOptimizeEmpty] = options.optimizeEmptyRequests === true;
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
Server.prototype[EventEmitter.captureRejectionSymbol] = function (err, event, req, res) {
  if (event !== 'request') {
    return Reflect.apply(net.Server.prototype[EventEmitter.captureRejectionSymbol], this, arguments);
  }
  if (res.headersSent || res.writableEnded) {
    res.destroy();
    return;
  }
  // No application headers or error details belong to the fallback response.
  for (const name of res.getHeaderNames()) res.removeHeader(name);
  res.statusCode = 500;
  res.end(STATUS_CODES[500]);
};
Server.prototype.setTimeout = function (ms, cb) {
  this.timeout = integer('timeout', ms);
  if (cb) this.on('timeout', cb);
  return this;
};
Server.prototype.closeIdleConnections = function () {
  for (const [socket, s] of this._httpSockets) {
    if (!s.responses.length && !s.message && (!s.parser || codec.idle(s.parser))) socket.destroy();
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
  attachParser(state, server);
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
    if (!state.stopped && !server.httpAllowHalfOpen) socket.end();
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
    const req = state.handle.incoming = state.message = incoming(server[kIncomingMessage],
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
    const configured = server.maxRequestsPerSocket;
    const max = typeof configured === 'number' && configured > 0 && meta.version === '1.1' ? configured : 0;
    // At the request limit advertise Connection: close, while keeping the
    // transport available for a 503 reply to subsequent pipelined requests.
    if (max) state.count++;
    res.shouldKeepAlive = meta.keepAlive;
    res.maxRequestsOnConnectionReached = max > 0 && state.count >= max;
    res._keepAliveTimeout = server.keepAliveTimeout;
    res._maxRequestsPerSocket = configured;
    res._rejectBody = server.rejectNonStandardBodyWrites;
    state.responses.push(res);
    res.once('finish', () => finished(req, res));
    if (state.responses.length === 1) res.assignSocket(socket);
    if (serverStart.hasSubscribers) serverStart.publish({ request: req, response: res, socket, server });
    if (server[kOptimizeEmpty] && !meta.bodyHeaders) {
      req._dumpAndCloseReadable();
      req._read();
    }
    const expectation = meta.fields.headers.expect;
    const action = codec.dispatch(meta.version, server.requireHostHeader, !!meta.fields.headers.host,
      expectation !== undefined, expectation ?? '', state.count, max);
    if (action === 'badRequest') {
      res.writeHead(400, { Connection: 'close' });
      res.end();
    } else if (action === 'dropRequest') {
      server.emit('dropRequest', req, socket);
      res.writeHead(503);
      res.end();
    } else if (action === 'checkContinue') {
      res._expect_continue = true;
      if (!server.emit('checkContinue', req, res)) {
        res.writeContinue();
        server.emit('request', req, res);
      }
    } else if (action === 'checkExpectation') {
      if (!server.emit('checkExpectation', req, res)) {
        res.writeHead(417);
        res.end();
      }
    } else {
      server.emit('request', req, res);
    }
  }
  function releaseIncoming() {
    const parser = this.socket?.parser;
    // A pipelined successor may already own the parser by the time the
    // previous response finishes. Only detach the matching, completed read.
    if (parser?.incoming !== this) return;
    if (this.readableEnded) parser.incoming = null;
    else this.once('end', releaseIncoming);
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
    releaseIncoming.call(req);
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
  options = this.options = { __proto__: null, ...options };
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
  this.defaultPort = options.defaultPort || 80;
  this.protocol = options.protocol || 'http:';
  if (options.noDelay === undefined) options.noDelay = true;
  options.path = null;
  this.keepAlive = options.keepAlive || false;
  this.keepAliveMsecs = options.keepAliveMsecs || 1000;
  const margin = options.agentKeepAliveTimeoutBuffer;
  this.agentKeepAliveTimeoutBuffer = Number.isFinite(margin) && margin >= 0 ? margin : 1000;
  this.maxSockets = options.maxSockets || Agent.defaultMaxSockets;
  this.maxFreeSockets = options.maxFreeSockets || 256;
  this.scheduling = options.scheduling || 'lifo';
  if (this.scheduling !== 'fifo' && this.scheduling !== 'lifo') {
    throw error('ERR_INVALID_ARG_VALUE',
      "The argument 'scheduling' must be one of: 'fifo', 'lifo'. Received " +
      R.builtins.util.inspect(this.scheduling), TypeError);
  }
  this.maxTotalSockets = options.maxTotalSockets === undefined ? Infinity : options.maxTotalSockets;
  if (typeof this.maxTotalSockets !== 'number') {
    throw R.invalidArgType('maxTotalSockets', 'number', this.maxTotalSockets);
  }
  if (!(this.maxTotalSockets >= 1)) {
    throw error('ERR_OUT_OF_RANGE', 'The value of "maxTotalSockets" is out of range. ' +
      'It must be >= 1. Received ' + R.builtins.util.inspect(this.maxTotalSockets), RangeError);
  }
  this.totalSocketCount = 0;
  this.sockets = Object.create(null);
  this.freeSockets = Object.create(null);
  this.requests = Object.create(null);
  this.on('free', (socket, options) => this._release(socket, options, socket._httpMessage?.res));
  this.on('newListener', enableSocketEvents);
}
inherit(Agent, EventEmitter);

// Subscribe lazily, including sockets that were pooled before the first
// listener was added. Forward the original event value and socket identity.
const agentKeylogHandlers = new WeakMap();
function enableSocketEvents(name) {
  if (name !== 'keylog') return;
  this.removeListener('newListener', enableSocketEvents);
  const agent = this;
  function forward(value) { agent.emit('keylog', value, this); }
  agentKeylogHandlers.set(agent, forward);
  for (const pool of [agent.freeSockets, agent.sockets]) {
    for (const bucket of Object.values(pool)) {
      for (const socket of bucket) socket.on('keylog', forward);
    }
  }
}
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
  const config = { __proto__: null, ...options, ...agent.options, path: options.socketPath };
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
const connectingRequests = new WeakSet();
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
  const next = timeout < 0 || timeout === Number(configured) ? configured : timeout;
  if (socket.timeout !== next) socket.setTimeout?.(next);
  return timeout >= 0;
};
Agent.prototype.removeSocket = function (socket, options) {
  const { key } = assignment(this, options);
  removeFrom(this.sockets, key, socket);
  removeFrom(this.freeSockets, key, socket);
  this._dispatch(key);
};
Agent.prototype.createSocket = function (req, options, cb) {
  const { key, config } = assignment(this, options, req);
  // The HTTP parser consumes octets even when a caller supplies an encoding.
  config.encoding = null;
  createSocket(this.createConnection.bind(this), config, (err, socket) => {
    if (err) {
      cb(err);
      return;
    }
    this.totalSocketCount++;
    const free = () => this.emit('free', socket, options);
    const forward = agentKeylogHandlers.get(this);
    if (forward) socket.on('keylog', forward);
    const remove = () => {
      socket.removeListener('close', remove);
      socket.removeListener('agentRemove', remove);
      socket.removeListener('free', free);
      if (!socket.destroyed) socket.removeListener('timeout', idleTimeout);
      clearIdle(socket);
      this.totalSocketCount--;
      this.removeSocket(socket, options);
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
  const { key, config } = assignment(this, options, req);
  const free = this.freeSockets[key];
  while (free?.length) {
    const socket = this.scheduling === 'fifo' ? free.shift() : free.pop();
    if (!free.length) delete this.freeSockets[key];
    if (socket.destroyed || !socket.writable || socket.readableEnded) continue;
    if (hasPendingRead(socket)) {
      socket.destroy();
      continue;
    }
    // An idle socket may have been created with a different request's
    // write limit. Preserve the transport's current limit when omitted.
    if (config.highWaterMark != null && socket._writableState &&
        config.highWaterMark !== socket.writableHighWaterMark) {
      socket._writableState.highWaterMark = config.highWaterMark;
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
Agent.prototype._dispatch = function (released) {
  // One active slot just became available. A connection moving into the idle
  // pool still counts towards totalSocketCount, but cannot serve another origin.
  // Give its own queue priority, then an origin with no active connection.
  const local = this.requests[released]?.length;
  const key = local ? released : Object.keys(this.requests)[0];
  if (key === undefined || (!local && this.sockets[key]?.length)) return;
  const req = this.requests[key].find(item => !item.destroyed && !connectingRequests.has(item));
  if (!req) return;
  // A queued request may be cancelled while a custom connector is pending.
  // On success let the free handler select the current head of the queue.
  connectingRequests.add(req);
  this.createSocket(req, req._pendingOptions, (err, socket) => {
    connectingRequests.delete(req);
    if (err) {
      removeFrom(this.requests, key, req);
      resumeRequest(req, req.onSocket, req, null, err);
      process.nextTick(() => this._dispatch(key));
    } else socket.emit('free');
  });
};
Agent.prototype._release = function (socket, options, response) {
  const { key } = assignment(this, options);
  const queue = this.requests[key];
  while (queue?.length && queue[0].destroyed) queue.shift();
  if (queue && !queue.length) delete this.requests[key];
  const action = codec.releaseAction(!socket.destroyed && socket.writable && !socket.readableEnded,
    !!queue?.length, !!this.keepAlive, this.sockets[key]?.length || 0, this.freeSockets[key]?.length || 0,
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
  if (action === 'close' || !this.keepSocketAlive(socket, response)) {
    socket.destroy();
    return;
  }
  socket._httpMessage = null;
  this.removeSocket(socket, options);
  idleSockets.add(socket);
  socket.on('error', idleError);
  socket.on('data', idleInput);
  (this.freeSockets[key] ||= []).push(socket);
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
  return [{ __proto__: null, ...options, ...opts }, callback];
}
function ClientRequest(input, opts, callback) {
  const [options, listener] = clientOptions(input, opts, callback);
  parserOptions(options);
  if (options.hostname != null && typeof options.hostname !== 'string') {
    throw R.invalidArgType('options.hostname', 'string or one of undefined or null', options.hostname);
  }
  if (!options.hostname && options.host != null && typeof options.host !== 'string') {
    throw R.invalidArgType('options.host', 'string or one of undefined or null', options.host);
  }
  if (options.method != null && typeof options.method !== 'string') {
    throw R.invalidArgType('options.method', 'string', options.method);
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
  this.shouldKeepAlive = !!agent && (!!agent.keepAlive || Number.isFinite(agent.maxSockets));
  this.maxHeaderSize = options.maxHeaderSize;
  this.maxHeadersCount = null;
  this.joinDuplicateHeaders = options.joinDuplicateHeaders;
  this.aborted = this.reusedSocket = false;
  this.upgradeOrConnect = false;
  this.res = null;
  this._options = options;
  if (listener) this.once('response', listener);
  const defaultsEnabled = options.setDefaultHeaders !== false;
  if (!defaultsEnabled) {
    this._removed.add('connection');
    this._removed.add('content-length');
    this._removed.add('transfer-encoding');
  }
  this[kAuthority] = codec.clientAuthority(this.host, this.port === defaultPort ? '' : String(this.port));
  if (Array.isArray(options.headers)) {
    // A raw list fixes the wire representation at construction, preserving
    // repeated fields, case and order. It does not populate getHeaders().
    const raw = pairs(options.headers);
    prepare(this, this.method + ' ' + this.path + ' HTTP/1.1\r\n', raw, null);
    if (raw.some(([name]) => name.toLowerCase() === 'expect')) this.flushHeaders();
  } else {
    if (options.headers) {
      for (const [name, value] of Object.entries(options.headers)) this.setHeader(name, value);
    }
    const enabled = options.setHost === undefined ? defaultsEnabled : !!options.setHost;
    const host = codec.clientHost(this[kAuthority], this.method, options.path ? this.path : '', enabled);
    if (host && !this.getHeader('host')) this.setHeader('Host', host);
    if (options.auth && !this.getHeader('authorization')) {
      this.setHeader('Authorization', 'Basic ' + Buffer.from(options.auth).toString('base64'));
    }
    // With 100-continue the caller can wait for the response before write()
    // or end(). Send the headers even when the socket is still queued.
    if (this.getHeader('expect')) this.flushHeaders();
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
  else {
    this[kConnecting] = true;
    createSocket(options.createConnection, { __proto__: null, ...options, path: options.socketPath }, (err, socket) => {
      this[kConnecting] = false;
      this.onSocket(socket, err);
    });
  }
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
  prepare(this, this.method + ' ' + this.path + ' HTTP/1.1\r\n', this._messageHeaders?.values() || [], size);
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
  cancelBatch(this);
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
  // A custom async connector owns the eventual socket. onSocket() will
  // report the error and close it when its callback runs.
  if (this[kConnecting]) return this;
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
  attachParser(state, req, req);
  let responseCause;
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
    // A short EOF aborts the incoming body at close. For a transport
    // error, deliver the original to the request first, even if a listener
    // destroys the request before close or the socket has no stored error.
    if (!(req.res && !req.res.complete && err.code === 'HPE_INVALID_EOF_STATE')) {
      responseCause ||= err;
      if (!req.destroyed) requestError(req, err);
    }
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
    req.destroyed = true;
    if (req.res && !req.res.complete) req.res.destroy(resetError(responseCause || req._error));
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
    returnParser(state);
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
    const res = state.handle.incoming = state.message = req.res =
      incoming(IncomingMessage, socket, meta, req.joinDuplicateHeaders);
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
  if (state.transport) {
    state.transport.stopped = true;
    state.transport.parser = null;
    state.transport = null;
  }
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
  const active = parserStates.has(parser);
  retireParser(parser);
  for (let i = HTTPParser.kOnMessageBegin; i <= HTTPParser.kOnTimeout; i++) delete parser[i];
  parser.socket = parser.incoming = parser.outgoing = parser.joinDuplicateHeaders = null;
  parser.maxHeaderPairs = 2000;
  // Clear the parser's references first. A free hook may defer its own close
  // or attach a replacement parser to the same socket.
  try {
    if (active) parser.free();
  } finally {
    if (request?.parser === parser) request.parser = null;
    if (socket?.parser === parser) socket.parser = null;
  }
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
  Object.defineProperty(http, name, {
    enumerable: true, configurable: true,
    get() { return R.webSocketAPI?.[name] ?? globalThis[name]; },
  });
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
R.httpInternals = {
  clientOptions, configureServer, captureConnection, pairs, appendHeaderValue, earlyHints,
  isServerResponse: stream => serverResponses.has(stream),
};
