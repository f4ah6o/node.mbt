// WebSocket events share EventTarget with AbortSignal and MessagePort.
const eventData = new WeakMap();
function convert(value) {
  if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
  return String(value);
}
function field(value) { return value === undefined ? '' : convert(value); }
class CloseEvent extends Event {
  constructor(type, init = {}) {
    if (arguments.length === 0) throw new TypeError('Expected an event type');
    super(type, init);
    eventData.set(this, {
      wasClean: !!init?.wasClean,
      code: Math.trunc(+init?.code || 0) % 65536 || 0,
      reason: field(init?.reason),
    });
  }
  get wasClean() { return eventData.get(this).wasClean; }
  get code() { return eventData.get(this).code; }
  get reason() { return eventData.get(this).reason; }
}
class ErrorEvent extends Event {
  constructor(type, init) {
    if (arguments.length === 0) throw new TypeError('Expected an event type');
    super(type, init);
    eventData.set(this, {
      message: field(init?.message), filename: field(init?.filename),
      lineno: Math.trunc(+init?.lineno || 0) % 4294967296 || 0,
      colno: Math.trunc(+init?.colno || 0) % 4294967296 || 0,
      error: init?.error,
    });
  }
  get message() { return eventData.get(this).message; }
  get filename() { return eventData.get(this).filename; }
  get lineno() { return eventData.get(this).lineno; }
  get colno() { return eventData.get(this).colno; }
  get error() { return eventData.get(this).error; }
}
function expose(Ctor) {
  Object.defineProperty(Ctor.prototype, Symbol.toStringTag, { value: Ctor.name, configurable: true });
  for (const name of Object.getOwnPropertyNames(Ctor.prototype)) {
    if (name !== 'constructor') Object.defineProperty(Ctor.prototype, name, { enumerable: true });
  }
  Object.defineProperty(globalThis, Ctor.name, { value: Ctor, writable: true, configurable: true });
}
expose(ErrorEvent);
expose(CloseEvent);

const protocol = R.webCore.socket;
const states = new WeakMap();
const CONNECTING = 0, OPEN = 1, CLOSING = 2, CLOSED = 3;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const channels = Object.create(null);
for (const type of ['open', 'close', 'socket_error', 'ping', 'pong'])
  channels[type] = R.builtins.diagnostics_channel.channel('undici:websocket:' + type);

function finish(state) {
  if (state.ready === CLOSED) return;
  state.ready = CLOSED;
  state.inflater?.destroy();
  state.inflater = null;
  clearTimeout(state.timer);
  const { code, reason } = state.received ?? { code: 1006, reason: '' };
  if (!state.received) {
    const error = state.unsupported ?? new TypeError(reason);
    state.target.dispatchEvent(new ErrorEvent('error', { error, message: error.message }));
  }
  state.target.dispatchEvent(new CloseEvent('close', {
    code, reason, wasClean: !!state.received && state.sent && !state.failed,
  }));
  if (channels.close.hasSubscribers) channels.close.publish({ websocket: state.target, code, reason });
  state.socket = state.request = null;
}
function fail(state, error) {
  if (state.failed || state.ready === CLOSED) return;
  if (error?.code === 'ERR_NOT_IMPLEMENTED') state.unsupported = error;
  state.failed = true;
  state.ready = CLOSING;
  state.request?.destroy();
  state.socket?.destroy();
  finish(state);
}
function write(state, opcode, data) {
  return new Promise((resolve, reject) => {
    const socket = state.socket;
    if (!socket || socket.destroyed) { reject(new Error('Connection closed')); return; }
    const prefix = protocol.frame(opcode, data.length);
    const mask = R.builtins.crypto.randomBytes(4);
    const output = Buffer.allocUnsafe(prefix.length + mask.length + data.length);
    output.set(prefix);
    output.set(mask, prefix.length);
    R.builtins.http.websocketMask(data, mask, output, prefix.length + mask.length, data.length);
    socket.write(output, error => error ? reject(error) : resolve());
  });
}
// Serialize Blob reads and writes to preserve the order of calls to send().
function queue(state, task) {
  state.pending = state.pending.then(() => {
    if (state.ready !== CLOSED) return task();
  }).catch(error => fail(state, error));
}
function closeFrame(state, data) {
  state.ready = CLOSING;
  state.sent = true;
  state.timer = setTimeout(() => state.socket?.destroy(), 30000);
  state.timer.unref?.();
  queue(state, () => write(state, 8, data));
}
function decode(data) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
}
// Each compressed WebSocket message omits the final sync-flush marker.
// Reuse the inflater when context takeover was negotiated, and enforce the
// message size limit on the decompressed bytes as well as the wire frames.
function inflate(state, data) {
  const zlib = R.builtins.zlib;
  const codec = state.inflater ??= zlib.createInflateRaw({ windowBits: state.compression.windowBits });
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0, done = false;
    function append(chunk) {
      length += chunk.length;
      if (length > state.maxMessage) complete(new RangeError('WebSocket message too large'));
      else chunks.push(chunk);
    }
    function complete(error) {
      if (done) return;
      done = true;
      codec.off('data', append);
      codec.off('error', complete);
      if (error || state.compression.reset) {
        codec.destroy();
        state.inflater = null;
      }
      if (error) reject(error);
      else resolve(Buffer.concat(chunks, length));
    }
    codec.on('data', append);
    codec.once('error', complete);
    codec.write(data);
    codec.write(Buffer.from([0, 0, 255, 255]));
    codec.flush(zlib.constants.Z_SYNC_FLUSH, complete);
  });
}
function receive(state, opcode, data) {
  if (state.ready === CLOSED || state.received) return;
  if (opcode === 8) {
    const code = data.length ? (data[0] << 8) | data[1] : 1005;
    if (data.length && !protocol.valid(code, true)) throw new Error('Invalid close code');
    state.received = { code, reason: decode(data.subarray(2)) };
    if (!state.sent) closeFrame(state, data);
    queue(state, () => state.socket.end());
    return;
  }
  if (state.ready !== OPEN) return;
  if (opcode === 9 || opcode === 10) {
    if (opcode === 9) queue(state, () => write(state, 10, data));
    const channel = opcode === 9 ? channels.ping : channels.pong;
    if (channel.hasSubscribers) channel.publish({ websocket: state.target, payload: Buffer.from(data) });
    return;
  }
  const value = opcode === 1 ? decode(data)
    : state.binaryType === 'blob' ? new Blob([data]) : new Uint8Array(data).buffer;
  state.target.dispatchEvent(new MessageEvent('message', { data: value, origin: state.url.origin }));
}
function onUpgrade(state, expected, response, socket, head) {
  state.request = null;
  if (state.ready !== CONNECTING) { socket.destroy(); return; }
  state.socket = socket;
  const fields = response.headers;
  const selected = fields['sec-websocket-protocol'] || '';
  const extensions = fields['sec-websocket-extensions'];
  const accepted = extensions == null || state.offeredCompression &&
    protocol.deflate(extensions, (windowBits, reset) => { state.compression = { windowBits, reset }; });
  if (!protocol.upgrade(response.statusCode, fields.upgrade || '', fields.connection || '') ||
      fields['sec-websocket-accept'] !== expected || !accepted ||
      (state.protocols.length ? !state.protocols.includes(selected) : !!selected)) {
    fail(state, new Error('Invalid WebSocket handshake'));
    return;
  }
  state.protocol = selected;
  state.extensions = extensions || '';
  state.ready = OPEN;
  if (!state.refed) socket.unref?.();
  const limits = state.dispatcher?.webSocketOptions;
  // A dispatcher may restrict messages further. Keep the runtime's own
  // allocation bounds in place even if that dispatcher has no limit.
  const limit = (n, max) => Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : max;
  state.maxMessage = limit(limits?.maxPayloadSize, protocol.maxMessage);
  const reader = protocol.make(!!state.compression, state.maxMessage,
    limit(limits?.maxFragments, protocol.maxFragments));
  // Compressed and uncompressed frames may share the same network read.
  // Keep their delivery order and pause input while inflation is pending.
  let pending;
  const emit = (op, data, compressed) => {
    if (!pending && !compressed) return receive(state, op, data);
    if (!pending) socket.pause();
    const current = pending = (pending ?? Promise.resolve()).then(async () => {
      if (state.ready === CLOSED || state.received) return;
      receive(state, op, compressed ? await inflate(state, data) : data);
    }).catch(error => fail(state, error));
    current.then(() => {
      if (pending !== current) return;
      pending = null;
      if (!socket.destroyed) socket.resume();
    });
  };
  const feed = bytes => {
    if (state.received || state.failed) return;
    try {
      const status = protocol.feed(reader, bytes, emit);
      if (status) fail(state, new Error('Invalid WebSocket frame (' + status + ')'));
    } catch (error) { fail(state, error); }
  };
  socket.on('error', error => {
    if (channels.socket_error.hasSubscribers) channels.socket_error.publish(error);
    fail(state, error);
  });
  socket.once('close', () => finish(state));
  socket.on('data', feed);
  state.target.dispatchEvent(new Event('open'));
  if (channels.open.hasSubscribers) channels.open.publish({
    address: socket.address?.() ?? null, protocol: selected, extensions: state.extensions,
    websocket: state.target, handshakeResponse: {
      status: response.statusCode, statusText: response.statusMessage, headers: fields,
    },
  });
  if (head.length) feed(head);
}
function connect(state) {
  if (state.ready !== CONNECTING) return;
  if (state.url.port && !R.webCore.allowedPort(Number(state.url.port)))
    throw new Error('Blocked WebSocket port');
  const crypto = R.builtins.crypto;
  const transport = state.url.protocol === 'wss:' ? R.builtins.https : R.builtins.http;
  if (!transport?.request || !crypto?.createHash || !crypto?.randomBytes)
    R.unsupported('WebSocket transport and crypto');
  const key = crypto.randomBytes(16).toString('base64');
  const expected = crypto.createHash('sha1').update(key + GUID).digest('base64');
  const supplied = state.headers;
  supplied.set('sec-websocket-key', key);
  supplied.set('sec-websocket-version', '13');
  supplied.delete('sec-websocket-protocol');
  if (state.protocols.length) supplied.set('sec-websocket-protocol', state.protocols.join(', '));
  state.offeredCompression = typeof R.builtins.zlib?.createInflateRaw === 'function';
  if (state.offeredCompression)
    supplied.set('sec-websocket-extensions', 'permessage-deflate; client_max_window_bits');
  else supplied.delete('sec-websocket-extensions');
  const address = new URL(state.url.href.replace(/^ws/, 'http'));
  const headers = R.webSocketHeaders(supplied, address.protocol === 'https:');
  if (state.dispatcher) {
    const cancellation = new AbortController();
    state.request = { destroy: () => cancellation.abort() };
    R.dispatchWebSocket(state.dispatcher, address, headers, cancellation.signal).then(response => {
      if (!response.socket) {
        response.destroy();
        throw new Error('WebSocket handshake failed with status ' + response.statusCode);
      }
      onUpgrade(state, expected, response, response.socket, Buffer.alloc(0));
    }).catch(error => fail(state, error));
    return;
  }
  headers.set('connection', 'Upgrade');
  headers.set('upgrade', 'websocket');
  const request = state.request = transport.request(address, { headers: Object.fromEntries(headers) });
  request.once('error', error => fail(state, error));
  request.once('response', response => {
    response.resume();
    fail(state, new Error('WebSocket handshake failed with status ' + response.statusCode));
  });
  request.once('upgrade', (response, socket, head) => onUpgrade(state, expected, response, socket, head));
  request.end();
}
function parseURL(input) {
  const text = convert(input);
  let url;
  try { url = new URL(text); } catch {}
  if (!url || !['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol) ||
      url.href.includes('#') || url.username || url.password)
    throw new DOMException('Invalid WebSocket URL', 'SyntaxError');
  return new URL(url.href.replace(/^http/, 'ws'));
}
function parseProtocols(input) {
  const values = typeof input === 'string' ? [input] : Array.from(input, convert);
  const seen = new Set();
  for (const name of values) {
    if (!R.webCore.headers.token(name) || seen.has(name.toLowerCase()))
      throw new DOMException('Invalid WebSocket protocol', 'SyntaxError');
    seen.add(name.toLowerCase());
  }
  return values;
}

class WebSocket extends EventTarget {
  constructor(url, options = []) {
    super();
    if (!arguments.length) throw new TypeError('Expected a WebSocket URL');
    const address = parseURL(url);
    const config = options && typeof options === 'object' && options[Symbol.iterator] == null
      ? options : { protocols: options };
    const state = {
      target: this, url: address, protocol: '', extensions: '', protocols: parseProtocols(config.protocols ?? []),
      headers: new Headers(config.headers), buffered: 0, binaryType: 'blob', ready: CONNECTING,
      handlers: Object.create(null), pending: Promise.resolve(), sent: false, failed: false,
      refed: true, dispatcher: R.dispatcherFor(config.dispatcher),
    };
    states.set(this, state);
    try { connect(state); }
    catch (error) { queueMicrotask(() => fail(state, error)); }
  }
  [Symbol.for('nodejs.ref')]() {
    const state = states.get(this);
    state.refed = true;
    state.socket?.ref?.();
  }
  [Symbol.for('nodejs.unref')]() {
    const state = states.get(this);
    state.refed = false;
    state.socket?.unref?.();
  }
  close(code = undefined, reason = '') {
    const state = states.get(this);
    if (code !== undefined) {
      code = +code & 65535;
      if (!protocol.valid(code, false))
        throw new DOMException('Invalid close code', 'InvalidAccessError');
    }
    const bytes = Buffer.from(convert(reason));
    if (bytes.length > 123) throw new DOMException('Close reason too long', 'SyntaxError');
    if (state.ready === CONNECTING) {
      state.ready = CLOSING;
      queueMicrotask(() => fail(state, new Error('WebSocket closed during connection')));
    } else if (state.ready === OPEN) {
      const data = Buffer.alloc(code === undefined && !bytes.length ? 0 : bytes.length + 2);
      if (data.length) {
        data.writeUInt16BE(code ?? 1000);
        data.set(bytes, 2);
      }
      closeFrame(state, data);
    }
  }
  send(value) {
    if (!arguments.length) throw new TypeError('Expected data to send');
    const state = states.get(this);
    if (state.ready === CONNECTING)
      throw new DOMException('Socket is not open', 'InvalidStateError');
    if (state.ready !== OPEN) return;
    const blob = value instanceof Blob;
    let data;
    let opcode = 2;
    if (value instanceof ArrayBuffer) data = Buffer.from(new Uint8Array(value));
    else if (ArrayBuffer.isView(value))
      data = Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    else if (!blob) { data = Buffer.from(convert(value)); opcode = 1; }
    const size = blob ? value.size : data.length;
    state.buffered += size;
    queue(state, async () => {
      await write(state, opcode, blob ? await value.bytes() : data);
      state.buffered -= size;
    });
  }
  get readyState() { return states.get(this).ready; }
  get bufferedAmount() { return states.get(this).buffered; }
  get url() { return states.get(this).url.href; }
  get extensions() { return states.get(this).extensions; }
  get protocol() { return states.get(this).protocol; }
  get binaryType() { return states.get(this).binaryType; }
  set binaryType(value) {
    states.get(this).binaryType = convert(value) === 'arraybuffer' ? 'arraybuffer' : 'blob';
  }
}
R.webEventHandlers = (prototype, types, stateOf) => {
  for (const type of types) {
    Object.defineProperty(prototype, 'on' + type, {
      configurable: true, enumerable: true,
      get() { return stateOf(this).handlers[type]?.fn ?? null; },
      set(fn) {
        const { handlers } = stateOf(this);
        if (typeof fn !== 'function') {
          if (handlers[type]) this.removeEventListener(type, handlers[type].listener);
          delete handlers[type];
        } else if (handlers[type]) handlers[type].fn = fn;
        else {
          const slot = handlers[type] = { fn, listener: event => slot.fn.call(this, event) };
          this.addEventListener(type, slot.listener);
        }
      },
    });
  }
};
const binaryType = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'binaryType');
delete WebSocket.prototype.binaryType;
R.webEventHandlers(WebSocket.prototype, ['open', 'error', 'close', 'message'], socket => states.get(socket));
Object.defineProperty(WebSocket.prototype, 'binaryType', binaryType);
for (const [key, value] of Object.entries({ CONNECTING, OPEN, CLOSING, CLOSED })) {
  Object.defineProperty(WebSocket, key, { value, enumerable: true });
  Object.defineProperty(WebSocket.prototype, key, { value, enumerable: true });
}
expose(WebSocket);
R.webSocketAPI = { WebSocket, CloseEvent, MessageEvent };
