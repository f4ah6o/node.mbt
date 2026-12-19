// Each realm gets fresh EventTargets and listeners. Only the serialized
// message graph and the native endpoint ownership cross the thread boundary.
const core = R.workerCore;
const { events: EventEmitter, path, stream } = R.builtins;
const token = Symbol('MessagePort');
const ports = new WeakMap();
const handlers = new WeakMap();
const broadcasts = new WeakMap();
const rawMessages = new WeakMap();
const resources = new Map();
const customInspect = Symbol.for('nodejs.util.inspect.custom');
const SHARE_ENV = Symbol('nodejs.worker_threads.SHARE_ENV');
const threadId = H.threadId || 0;
const isMainThread = threadId === 0;
let startupOptions = process.env.NODE_OPTIONS || '';
const errorKinds = { Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError };

function coded(error, code) {
  error.code = code;
  return Object.defineProperty(error, 'toString', {
    value() { return this.name + ' [' + this.code + ']: ' + this.message; },
    writable: true, configurable: true,
  });
}
function invalid(code, message) {
  throw coded(new TypeError(message), code);
}
function cloneError(message) {
  if (typeof DOMException === 'function') throw new DOMException(message, 'DataCloneError');
  throw Object.assign(new Error(message), { name: 'DataCloneError', code: 25 });
}
const received = R.received;
function exception(name, message, stack, realm = errorKinds) {
  const Kind = Object.hasOwn(errorKinds, name) ? realm[name] : realm.Error;
  const error = new Kind(message);
  if (name) error.name = name;
  // A failing stack getter in the sender leaves the stack absent. Never
  // attach the receiving thread's deserialization frames in its place.
  Object.defineProperty(error, 'stack', { value: typeof stack === 'string' ? stack : undefined,
    writable: true, configurable: true });
  return error;
}

function register(id, referenced, deliver, scope) {
  let finished = false;
  const resource = scope || R.createAsyncResource('MESSAGEPORT', {
    hasRef() { return finished ? undefined : core.hasRef(id); },
  });
  resources.set(id, resource);
  core.open(id, referenced, (kind, data, ids) => {
    try {
      resource.runInAsyncScope(deliver, undefined, kind, data, ids);
    } finally {
      if (kind === 'close' || kind === 'exit') {
        finished = true;
        resources.delete(id);
        resource.emitDestroy();
      }
    }
  });
}
function release(id, close) {
  core.release(id, close);
  resources.get(id)?.emitDestroy();
  resources.delete(id);
}

// QuickJS maintains object identities and shared stores in its native writer.
// Encode collections and views that aren't part of that writer's format.
// User objects, including sparse arrays, are always separate from these tags.
function pack(value, markers) {
  const seen = new Map();
  function encode(v) {
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v)) return seen.get(v);
    // QuickJS writes an explicit element count, losing length tracking
    // when a resizable buffer grows in the destination thread.
    if (ArrayBuffer.isView(v) && (H.viewFlags(v) & 1)) {
      const out = ['tracking', H.objectKind(v), v.buffer, v.byteOffset];
      seen.set(v, out);
      return out;
    }
    if (v instanceof ArrayBuffer || v instanceof SharedArrayBuffer ||
        (ArrayBuffer.isView(v) && !(v instanceof DataView)) || v instanceof Date) return v;
    const out = [];
    seen.set(v, out);
    const transfer = markers.get(v);
    let quota, address;
    if (transfer) {
      out.push(transfer.kind, transfer.index);
      if (transfer.kind === 'signal') out.push(encode(transfer.reason));
      if (transfer.kind === 'stream') out.push(transfer.link.kind);
    } else if (R.isWasmModule?.(v)) out.push('wasm', R.wasmModuleBytes(v));
    else if (R.isSharedWasmMemory?.(v)) out.push('wasm-memory', R.packWasmMemory(v));
    else if (R.isHistogram?.(v)) out.push('histogram', R.packHistogram(v));
    else if ((address = R.packNetAddress?.(v))) out.push('net-address', address);
    else if (v instanceof DataView) out.push('view', v.buffer, v.byteOffset, v.byteLength);
    else if (v instanceof RegExp) out.push('regexp', v.source, v.flags);
    else if (v instanceof Map) out.push('map', [...v].map(([k, x]) => [encode(k), encode(x)]));
    else if (v instanceof Set) out.push('set', [...v].map(encode));
    else if (v instanceof File) out.push('file', R.blobBytes(v), v.type, v.name, v.lastModified);
    else if (v instanceof Blob) out.push('blob', R.blobBytes(v), v.type);
    else if ((quota = R.packQuotaExceededError?.(v))) out.push('quota', quota);
    else if (typeof DOMException === 'function' && v instanceof DOMException)
      out.push('dom', v.message, v.name, v.stack);
    else if (v instanceof Error) {
      out.push('error', v.name, v.message, v.stack);
      if (Object.hasOwn(v, 'cause')) out.push(encode(v.cause));
    } else if (v instanceof String || v instanceof Number || v instanceof Boolean || v instanceof BigInt) {
      out.push('boxed', v.valueOf());
    } else {
      out.push('record', Array.isArray(v) ? v.length : -1,
               Object.keys(v).map(k => [k, encode(v[k])]));
    }
    return out;
  }
  return encode(value);
}

function unpack(wire, ids, realm, localPorts) {
  const types = realm || globalThis;
  const transferred = localPorts || new types.Array(ids.length);
  for (let i = 0; !localPorts && i < ids.length; i++) {
    transferred[i] = realm ? realmPort(realm, ids[i]) : new MessagePort(token, ids[i]);
  }
  const files = Object.hasOwn(ids, 'files')
    ? ids.files.map(([fd, lease]) => R.fileHandleAdopt(fd, lease)) : [];
  const seen = new Map();
  function contextMismatch() {
    const error = new realm.Error('A message object could not be deserialized successfully in the target vm.Context');
    error.code = 'ERR_MESSAGE_TARGET_CONTEXT_UNAVAILABLE';
    throw error;
  }
  function decode(v) {
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v)) return seen.get(v);
    if (!Array.isArray(v)) {
      // Native deserialization already created fresh wrappers. Adopt them
      // into the destination realm while retaining backing-store identity.
      if (realm) {
        const kind = H.objectKind(v);
        if (ArrayBuffer.isView(v)) decode(v.buffer);
        if (realm[kind]) Object.setPrototypeOf(v, realm[kind].prototype);
        seen.set(v, v);
      }
      return v;
    }
    let out;
    if (realm && (v[0] === 'signal' || v[0] === 'stream' || v[0] === 'histogram' ||
                  v[0] === 'wasm' || v[0] === 'wasm-memory' || v[0] === 'quota' || v[0] === 'net-address' ||
                  v[0] === 'blob' || v[0] === 'file' || v[0] === 'dom'))
      contextMismatch();
    switch (v[0]) {
      case 'port': out = transferred[v[1]]; break;
      case 'fileHandle': out = files[v[1]]; break;
      case 'histogram': out = R.unpackHistogram(v[1]); break;
      case 'net-address': out = R.unpackNetAddress(v[1]); break;
      case 'wasm': out = new WebAssembly.Module(v[1]); break;
      case 'wasm-memory': out = R.unpackWasmMemory(decode(v[1])); break;
      case 'quota': out = R.unpackQuotaExceededError(v[1]); break;
      case 'signal':
        out = R.receiveSignal({ port: transferred[v[1]], already: v[1] < 0, reason: decode(v[2]) });
        break;
      case 'stream':
        out = R.receiveStream({ port: transferred[v[1]], kind: v[2] });
        break;
      case 'tracking': out = new types[v[1]](decode(v[2]), v[3]); break;
      case 'view': out = new types.DataView(decode(v[1]), v[2], v[3]); break;
      case 'regexp': out = new types.RegExp(v[1], v[2]); break;
      case 'map':
        out = new types.Map();
        seen.set(v, out);
        for (const [k, x] of v[1]) out.set(decode(k), decode(x));
        break;
      case 'set':
        out = new types.Set();
        seen.set(v, out);
        for (const x of v[1]) out.add(decode(x));
        break;
      case 'file': out = new File([v[1]], v[3], { type: v[2], lastModified: v[4] }); break;
      case 'blob': out = new Blob([v[1]], { type: v[2] }); break;
      case 'dom':
        out = new types.DOMException(v[1], v[2]);
        if (typeof v[3] === 'string') out.stack = v[3];
        break;
      case 'error':
        out = exception(v[1], v[2], v[3], realm);
        seen.set(v, out);
        if (v.length > 4) Object.defineProperty(out, 'cause',
          { value: decode(v[4]), writable: true, configurable: true });
        break;
      case 'boxed': out = types.Object(v[1]); break;
      case 'record':
        out = v[1] < 0 ? new types.Object() : new types.Array(v[1]);
        seen.set(v, out);
        for (const [k, x] of v[2]) Object.defineProperty(out, k,
          { value: decode(x), enumerable: true, writable: true, configurable: true });
        break;
      default: cloneError('Invalid worker message');
    }
    seen.set(v, out);
    return out;
  }
  try {
    if (realm && files.length) contextMismatch();
    return { data: decode(wire), ports: transferred };
  } catch (error) {
    // No wrapper escaped. Release resources from this message before
    // delivering the next message to a port moved into a vm.Context.
    for (const port of transferred) port.close();
    for (const handle of files) handle.close().catch(err => process.emitWarning(err));
    throw error;
  }
}

function transferList(options) {
  if (options == null) return [];
  if (typeof options !== 'object')
    invalid('ERR_INVALID_ARG_TYPE', 'Optional transferList argument must be an iterable');
  const direct = typeof options[Symbol.iterator] === 'function';
  const list = direct ? options : options.transfer;
  if (list === undefined) return [];
  const iterator = typeof list?.[Symbol.iterator] === 'function' ? list[Symbol.iterator]() : null;
  if (typeof iterator?.next !== 'function')
    invalid('ERR_INVALID_ARG_TYPE', 'Optional ' + (direct ? 'transferList' : 'options.transfer') +
            ' argument must be an iterable');
  return { [Symbol.iterator]: () => iterator };
}

function prepare(value, list, source, local = false) {
  const links = [];
  const rollback = () => { for (const entry of links) entry.link.rollback(); };
  try {
    const packet = prepareTransfers(value, list, source, local, links);
    packet.rollback = rollback;
    return packet;
  } catch (error) {
    rollback();
    throw error;
  }
}

function prepareTransfers(value, list, source, local, links) {
  const aliases = new Map(), markers = new Map();
  const ids = [], buffers = [], movedPorts = [], files = [], handles = [];
  function addPort(port) {
    const info = ports.get(port);
    if (port === source) cloneError('Transfer list contains source port');
    if (aliases.has(port)) cloneError('Transfer list contains duplicate MessagePort');
    if (!info.id) cloneError('MessagePort in transfer list is already detached');
    if (info.control || R.isMarkedAsUntransferable(port))
      cloneError('Cannot transfer object of unsupported type.');
    const marker = local ? new MessagePort(token, 0) : {};
    aliases.set(port, marker);
    markers.set(marker, { kind: 'port', index: ids.length });
    movedPorts.push([port, marker]);
    ids.push(info.id);
    return ids.length - 1;
  }
  for (const x of list) {
    if (ports.has(x)) { addPort(x); continue; }
    if (R.isMarkedAsUntransferable(x)) cloneError('Cannot transfer object of unsupported type.');
    if (R.isFileHandle?.(x)) {
      if (aliases.has(x)) cloneError('Transfer list contains duplicate FileHandle');
      const marker = {};
      aliases.set(x, marker);
      markers.set(marker, { kind: 'fileHandle', index: files.length });
      handles.push(x);
      files.push(R.fileHandlePrepare(x));
    } else if (R.isTransferableSignal?.(x)) {
      if (aliases.has(x)) cloneError('Transfer list contains duplicate AbortSignal');
      const marker = {};
      const link = R.prepareSignal(x);
      const entry = { kind: 'signal', index: -1, link };
      links.push(entry);
      if (!link.already) entry.index = addPort(link.port);
      aliases.set(x, marker);
      markers.set(marker, entry);
    } else if (R.isTransferableStream?.(x)) {
      if (aliases.has(x)) cloneError('Transfer list contains duplicate ' + x[Symbol.toStringTag]);
      const marker = {};
      const entry = { kind: 'stream', index: -1, link: R.prepareStream(x) };
      links.push(entry);
      entry.index = addPort(entry.link.port);
      aliases.set(x, marker);
      markers.set(marker, entry);
    } else buffers.push(x);
  }
  // Clone reasons alongside the payload to preserve repeated references.
  const signals = links.filter(entry => entry.kind === 'signal');
  const graph = signals.length ? [value, signals.map(s => s.link.reason)] : value;
  const copy = R.prepareClone(graph, buffers, aliases);
  const payload = signals.length ? copy.value[0] : copy.value;
  for (let i = 0; i < signals.length; ++i) signals[i].reason = copy.value[1][i];
  const useWire = !local || handles.length || links.length;
  const data = useWire ? pack(payload, markers) : payload;
  // Property getters may close a port or start I/O while cloning.
  for (let i = 0; i < movedPorts.length; ++i) {
    if (ports.get(movedPorts[i][0]).id !== ids[i])
      cloneError('MessagePort in transfer list is already detached');
  }
  for (let i = 0; i < handles.length; ++i) {
    const [fd, lease] = R.fileHandlePrepare(handles[i]);
    if (files[i][0] !== fd || files[i][1] !== lease)
      cloneError('Cannot clone object of unsupported type.');
  }
  return {
    data, ids, files,
    commit() {
      if (local && files.length) ids.files = H.workerMoveFiles(files);
      for (const handle of handles) R.fileHandleDetach(handle);
      copy.commit();
      for (const [oldPort, marker] of movedPorts) {
        const info = ports.get(oldPort);
        if (local) {
          core.changeRef(info.id, false);
          H.workerPort(info.id, 4);
        }
        release(info.id, false);
        if (local) attach(marker, info.id);
        info.id = 0;
        if (info.realm) setImmediate(() => oldPort.onclose?.());
        else setImmediate(() => oldPort.dispatchEvent(new Event('close')));
      }
      if (local && useWire) {
        this.data = unpack(data, ids, undefined, movedPorts.map(pair => pair[1])).data;
      }
      for (const entry of links) entry.link.commit();
    },
  };
}
R.isMessagePort = x => ports.has(x);
R.cloneWithPorts = (value, transfer) => {
  const pending = prepare(value, transfer, null, true);
  try { pending.commit(); }
  catch (error) { pending.rollback(); throw error; }
  return pending.data;
};
function send(id, value, transfer, source) {
  const packet = prepare(value, transferList(transfer), source);
  let sent;
  try { sent = H.workerSend(id, [0, packet.data], packet.ids, packet.files); }
  catch (error) { packet.rollback(); throw error; }
  packet.commit();
  if (sent === 2) {
    process.emitWarning('The target port was posted to itself, and the communication channel was lost');
    return true;
  }
  return sent;
}

function checkedPort(value, property) {
  if (!ports.has(value)) {
    throw new TypeError('MessageEvent constructor: Expected eventInitDict.' + property +
      ' ("' + JSON.stringify(value) + '") to be an instance of MessagePort.');
  }
  return value;
}
function messageString(value, property) {
  if (typeof value === 'symbol') {
    throw new TypeError('MessageEvent constructor: ' + property +
      ' is a symbol, which cannot be converted to a DOMString.');
  }
  return String(value);
}
class MessageEvent extends Event {
  #data;
  #origin;
  #last;
  #source;
  #ports;
  constructor(type, init = {}) {
    if (!arguments.length)
      throw new TypeError('MessageEvent constructor: 1 argument required, but 0 found.');
    const name = messageString(type, 'type');
    if (init != null && typeof init !== 'object' && typeof init !== 'function')
      throw new TypeError('MessageEvent constructor: Expected ' + init +
        ' to be one of: Null, Undefined, Object.');
    // Read each Web IDL dictionary member once in name order, including
    // when an accessor returns undefined or modifies the next member.
    super(name, { bubbles: init?.bubbles, cancelable: init?.cancelable, composed: init?.composed });
    const data = init?.data;
    this.#data = data ?? null;
    const last = init?.lastEventId;
    this.#last = last === undefined ? '' : messageString(last, 'eventInitDict.lastEventId');
    const origin = init?.origin;
    this.#origin = origin === undefined ? '' : ('' + origin).toWellFormed();
    const members = init?.ports;
    const list = members === undefined ? [] : members;
    if (typeof list?.[Symbol.iterator] !== 'function') {
      const label = typeof list === 'symbol' ? 'Symbol(' + list.description + ')' : String(list);
      throw new TypeError('MessageEvent constructor: eventInitDict.ports (' + label + ') is not iterable.');
    }
    this.#ports = Object.freeze(Array.from(list, (item, i) => checkedPort(item, 'ports[' + i + ']')));
    const source = init?.source;
    this.#source = source == null ? null : checkedPort(source, 'source');
    rawMessages.set(this, data);
  }
  static #check(value) {
    if (!rawMessages.has(value) || !(#data in value))
      invalid('ERR_INVALID_THIS', 'Illegal invocation');
  }
  get data() { MessageEvent.#check(this); return this.#data; }
  get origin() { MessageEvent.#check(this); return this.#origin; }
  get lastEventId() { MessageEvent.#check(this); return this.#last; }
  get source() { MessageEvent.#check(this); return this.#source; }
  get ports() { MessageEvent.#check(this); return this.#ports; }
  initMessageEvent(type, bubbles = false, cancelable = false, data = null, origin = '',
                   lastEventId = '', source = null, ports = []) {
    MessageEvent.#check(this);
    if (!arguments.length)
      throw new TypeError('MessageEvent.initMessageEvent: 1 argument required, but 0 found.');
    // Node returns a new event and leaves the receiving event unchanged.
    return new MessageEvent(type, { bubbles, cancelable, data, origin, lastEventId, source, ports });
  }
  get [Symbol.toStringTag]() { return 'MessageEvent'; }
}
function updateHandler(target, key, value) {
  const callbacks = handlers.get(target);
  if (callbacks[key]) target.removeEventListener(key, callbacks[key]);
  callbacks[key] = typeof value === 'function' ? value : null;
  if (callbacks[key]) target.addEventListener(key, callbacks[key]);
}
function attach(port, id, control = false) {
  const state = ports.get(port);
  state.id = id;
  state.control = control;
  register(id, false, (kind, data, ids) => {
    if (kind === 'close') {
      state.id = 0;
      port.dispatchEvent(new Event('close'));
      return;
    }
    state.delivering = true;
    try { deliverToPort(port, data, ids); }
    finally { state.delivering = false; }
  }, R.createAsyncResource('MESSAGEPORT', port));
}
function deliverToPort(port, data, ids) {
  let message;
  try { message = unpack(data[1], ids); }
  catch (error) {
    port.dispatchEvent(new MessageEvent('messageerror', { data: error }));
    return;
  }
  port.dispatchEvent(new MessageEvent('message', message));
}

function listeners(port, name) {
  return ports.get(port).listeners.get(String(name)) || [];
}
function add(port, name, fn, options, raw) {
  name = String(name);
  const capture = typeof options === 'boolean' ? options : !!options?.capture;
  const current = listeners(port, name);
  if (current.some(x => x.fn === fn && x.capture === capture)) return;
  const wrapper = raw && typeof fn === 'function'
    ? event => fn.call(port, rawMessages.has(event) ? rawMessages.get(event) : event)
    : fn;
  EventTarget.prototype.addEventListener.call(port, name, wrapper, options);
  if (fn == null || options?.signal?.aborted) return;
  current.push({ fn, wrapper, capture });
  const state = ports.get(port);
  state.listeners.set(name, current);
  if (name === 'message') core.listening(state.id, true);
}

class NodeEventTarget extends EventTarget {
  addEventListener(name, fn, options) { add(this, name, fn, options, false); }
  removeEventListener(name, fn, options) {
    name = String(name);
    const capture = typeof options === 'boolean' ? options : !!options?.capture;
    const list = listeners(this, name);
    const i = list.findIndex(x => (x.fn === fn || x.wrapper === fn) && x.capture === capture);
    if (i === -1) return;
    super.removeEventListener(name, list[i].wrapper, capture);
    list.splice(i, 1);
    if (list.length) return;
    const state = ports.get(this);
    state.listeners.delete(name);
    if (name === 'message') core.listening(state.id, false);
  }
  on(name, fn) { add(this, name, fn, undefined, true); return this; }
  addListener(name, fn) { return this.on(name, fn); }
  once(name, fn) { add(this, name, fn, { once: true }, true); return this; }
  off(name, fn) { this.removeEventListener(name, fn); return this; }
  removeListener(name, fn) { return this.off(name, fn); }
  removeAllListeners(name) {
    const names = name === undefined ? this.eventNames() : [name];
    for (const n of names) {
      for (const x of listeners(this, n).slice()) this.removeEventListener(n, x.fn, x.capture);
    }
    return this;
  }
  emit(name, data) {
    if (!this.listenerCount(name)) return false;
    const event = new CustomEvent(name, { detail: data });
    rawMessages.set(event, data);
    this.dispatchEvent(event);
    return true;
  }
  eventNames() { return [...ports.get(this).listeners.keys()]; }
  listenerCount(name) { return listeners(this, name).length; }
  listeners(name) { return listeners(this, name).map(x => x.fn); }
  getMaxListeners() { return ports.get(this).max ?? EventEmitter.defaultMaxListeners; }
  setMaxListeners(max) {
    if (typeof max !== 'number' || !(max >= 0))
      throw Object.assign(new RangeError('Invalid listener limit'), { code: 'ERR_OUT_OF_RANGE' });
    ports.get(this).max = max;
    return this;
  }
}

class PortImpl extends NodeEventTarget {
  constructor(key, id, control) {
    super();
    if (key !== token) invalid('ERR_CONSTRUCT_CALL_INVALID', 'Constructor cannot be called');
    ports.set(this, { id: 0, listeners: new Map(), max: undefined });
    handlers.set(this, { message: null, messageerror: null });
    if (id) attach(this, id, control);
  }
  postMessage(value = undefined, transfer) {
    if (!arguments.length) invalid('ERR_MISSING_ARGS', 'Not enough arguments to MessagePort.postMessage');
    const { id } = ports.get(this);
    const sent = send(id, value, transfer, this);
    if (id) return sent;
  }
  start() { core.start(ports.get(this).id); }
  ref() { core.changeRef(ports.get(this).id, true); }
  unref() { core.changeRef(ports.get(this).id, false); }
  hasRef() { return core.hasRef(ports.get(this).id); }
  get onmessage() { return handlers.get(this).message; }
  set onmessage(fn) { updateHandler(this, 'message', fn); }
  get onmessageerror() { return handlers.get(this).messageerror; }
  set onmessageerror(fn) { updateHandler(this, 'messageerror', fn); }
  close(callback) {
    if (typeof callback === 'function') this.once('close', callback);
    const state = ports.get(this);
    if (!state.id) return;
    const queued = [];
    if (state.delivering) {
      H.workerPort(state.id, 5);
      for (let message; (message = H.workerRead(state.id));) queued.push(message);
    }
    release(state.id, true);
    state.id = 0;
    for (const event of queued) process.nextTick(() => deliverToPort(this, event[2], event[3]));
    setImmediate(() => {
      this.dispatchEvent(new Event('close'));
      poll();
    });
  }
  [customInspect]() {
    return 'MessagePort { active: ' + !!ports.get(this)?.id + ', refed: ' + this.hasRef() + ' }';
  }
  get [Symbol.toStringTag]() { return 'MessagePort'; }
}
function MessagePort(key = undefined, id, control) {
  if (!new.target || key !== token) invalid('ERR_CONSTRUCT_CALL_INVALID', 'Constructor cannot be called');
  return Reflect.construct(PortImpl, [key, id, control], new.target);
}
MessagePort.prototype = PortImpl.prototype;
Object.defineProperty(MessagePort.prototype, 'constructor', { value: MessagePort, configurable: true, writable: true });
Object.setPrototypeOf(MessagePort, NodeEventTarget);
if (Symbol.dispose) MessagePort.prototype[Symbol.dispose] = MessagePort.prototype.close;

function MessageChannel() {
  if (!new.target) invalid('ERR_CONSTRUCT_CALL_REQUIRED', "Cannot call constructor without `new`");
  const [a, b] = H.workerChannel();
  this.port1 = new MessagePort(token, a);
  this.port2 = new MessagePort(token, b);
}
function channelState(channel) {
  const state = broadcasts.get(channel);
  if (!state) invalid('ERR_INVALID_THIS', 'Value of "this" must be of type BroadcastChannel');
  return state;
}

class BroadcastChannel extends EventTarget {
  constructor(name) {
    super();
    if (!arguments.length) invalid('ERR_MISSING_ARGS', 'The "name" argument must be specified');
    if (typeof name === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    name = '' + name;
    const id = H.workerSubscribe(name);
    broadcasts.set(this, { id, name });
    handlers.set(this, { message: null, messageerror: null });
    register(id, true, (kind, data, ids) => {
      let message;
      try { message = unpack(data[1], ids); }
      catch (err) {
        this.dispatchEvent(new MessageEvent('messageerror', { data: err }));
        return;
      }
      this.dispatchEvent(new MessageEvent('message', message));
    });
  }
  get name() { return channelState(this).name; }
  [customInspect]() {
    return 'BroadcastChannel { name: ' + R.builtins.util.inspect(this.name) +
      ', active: ' + !!channelState(this).id + ' }';
  }
  close() {
    const state = channelState(this);
    if (state.id) {
      release(state.id, true);
      state.id = 0;
    }
  }
  postMessage(value) {
    const state = channelState(this);
    if (!arguments.length) invalid('ERR_MISSING_ARGS', 'The "message" argument must be specified');
    if (!state.id) throw new DOMException('BroadcastChannel is closed.', 'InvalidStateError');
    const packet = prepare(value, []);
    H.workerBroadcast(state.id, [0, packet.data]);
    packet.commit();
  }
  ref() { core.changeRef(channelState(this).id, true); return this; }
  unref() { core.changeRef(channelState(this).id, false); return this; }
  get onmessage() { return handlers.get(this).message; }
  set onmessage(fn) { updateHandler(this, 'message', fn); }
  get onmessageerror() { return handlers.get(this).messageerror; }
  set onmessageerror(fn) { updateHandler(this, 'messageerror', fn); }
  get [Symbol.toStringTag]() { return 'BroadcastChannel'; }
}

for (const ctor of [MessageEvent, MessagePort, BroadcastChannel]) {
  for (const name of Object.getOwnPropertyNames(ctor.prototype)) {
    if (name === 'constructor' || (ctor === BroadcastChannel && (name === 'ref' || name === 'unref')))
      continue;
    Object.defineProperty(ctor.prototype, name, { enumerable: true });
  }
}

function receiveMessageOnPort(port) {
  const info = ports.get(port) || broadcasts.get(port);
  if (!info || (!info.id && broadcasts.has(port))) invalid('ERR_INVALID_ARG_TYPE', 'The "port" argument must be a MessagePort instance');
  if (!info.id) return;
  const event = H.workerRead(info.id);
  if (event) return { message: unpack(event[2][1], event[3], info.realm).data };
}

let parentPort = null, workerData = null, threadName = '';
let environment = new Map(), resourceLimits = {};
let environmentView;

// Hold a local map until this specific environment is passed with SHARE_ENV.
// A stable proxy also keeps references captured before worker creation live.
function wrapEnvironment(initial, shared) {
  let local = shared ? null : new Map(Object.entries(initial));
  function read(name) {
    if (typeof name !== 'string') return;
    name = name.split('\0', 1)[0];
    return local ? local.get(name) : H.workerEnv(1, name);
  }
  function write(name, value) {
    if (typeof name === 'symbol' || typeof value === 'symbol')
      throw new TypeError('Cannot convert a Symbol value to a string');
    name = name.split('\0', 1)[0];
    value = String(value).split('\0', 1)[0];
    if (!name || name.includes('=')) return true;
    if (local) local.set(name, value);
    else H.workerEnv(2, name, value);
    return true;
  }
  const proxy = new Proxy({}, {
    get(target, name, receiver) { return read(name) ?? Reflect.get(target, name, receiver); },
    set(target, name, value) { return write(name, value); },
    has(target, name) { return read(name) !== undefined || Reflect.has(target, name); },
    ownKeys() { return local ? [...local.keys()] : H.workerEnv(4); },
    getOwnPropertyDescriptor(target, name) {
      const value = read(name);
      if (value !== undefined) return { value, enumerable: true, writable: true, configurable: true };
    },
    defineProperty(target, name, descriptor) {
      if ('get' in descriptor || 'set' in descriptor)
        invalid('ERR_INVALID_OBJECT_DEFINE_PROPERTY',
          "'process.env' does not accept an accessor(getter/setter) descriptor");
      if (!descriptor.configurable || !descriptor.writable || !descriptor.enumerable)
        invalid('ERR_INVALID_OBJECT_DEFINE_PROPERTY',
          "'process.env' only accepts a configurable, writable, and enumerable data descriptor");
      return write(name, descriptor.value);
    },
    deleteProperty(target, name) {
      if (typeof name !== 'string') return true;
      name = name.split('\0', 1)[0];
      if (local) local.delete(name);
      else H.workerEnv(3, name);
      return true;
    },
    preventExtensions() { return false; },
  });
  return {
    proxy,
    share() {
      if (!local) return;
      H.workerEnv(0);
      for (const [name, value] of local) H.workerEnv(2, name, value);
      local = null;
    },
  };
}
function getEnvironmentData(key) { return environment.get(key); }
function setEnvironmentData(key, value) {
  if (value === undefined) environment.delete(key);
  else environment.set(key, value);
}
const MiB = 1024 * 1024;
function checkedLimits(value) {
  // QuickJS uses one heap. The young-generation request bounds growth
  // between collections, the old-generation request caps the whole heap.
  // There is no JIT code range to configure on this engine.
  const limits = {
    maxYoungGenerationSizeMb: -1, maxOldGenerationSizeMb: -1,
    codeRangeSizeMb: -1, stackSizeMb: 4,
  };
  if (value == null) return limits;
  if (typeof value !== 'object')
    invalid('ERR_INVALID_ARG_TYPE', 'The "options.resourceLimits" property must be an object');
  for (const key of Object.keys(limits)) {
    const amount = value[key];
    if (amount === undefined || amount === -1) continue;
    if (typeof amount !== 'number')
      invalid('ERR_INVALID_ARG_TYPE', 'The "options.resourceLimits.' + key + '" property must be a number');
    const bytes = Math.floor(amount * MiB);
    if (!Number.isSafeInteger(bytes) || bytes < 1)
      throw Object.assign(new RangeError('The value of "options.resourceLimits.' +
        key + '" is out of range'), { code: 'ERR_OUT_OF_RANGE' });
    if (key === 'codeRangeSizeMb') R.unsupported('Worker codeRangeSizeMb');
    limits[key] = amount;
  }
  return limits;
}
function checkedOptions(filename, options) {
  if (options.eval && typeof filename !== 'string') {
    invalid('ERR_INVALID_ARG_VALUE',
      "The property 'options.eval' must be false when 'filename' is not a string. Received true");
  }
  for (const name of ['argv', 'execArgv']) {
    if (options[name] !== undefined && !Array.isArray(options[name]))
      invalid('ERR_INVALID_ARG_TYPE', 'The "options.' + name +
        '" property must be an instance of Array. Received ' + received(options[name]));
  }
  const shared = options.env === SHARE_ENV;
  if (!shared && options.env != null && typeof options.env !== 'object')
    invalid('ERR_INVALID_ARG_TYPE', 'The "options.env" property must be of type object or ' +
      'one of undefined, null, or worker_threads.SHARE_ENV. Received ' + received(options.env));
  const limits = checkedLimits(options.resourceLimits);
  const args = options.argv?.map(String) || [];
  const inherited = options.execArgv === undefined;
  const env = shared ? undefined :
    Object.fromEntries(Object.entries(options.env ?? process.env).map(([k, v]) => [k, String(v)]));
  // Setting env or execArgv explicitly asks Node to re-parse NODE_OPTIONS.
  // Otherwise a later mutation of process.env is visible as ordinary data
  // but must not silently add new preloads to the worker.
  const nodeOptions = (shared || options.env == null) && inherited
    ? startupOptions : ((shared ? process.env : env).NODE_OPTIONS || '');
  const rejectEnvironment = message => {
    if (message.startsWith('invalid value for NODE_OPTIONS')) message += '\n';
    throw coded(new Error('Initiated Worker with invalid NODE_OPTIONS env variable: ' + message),
                'ERR_WORKER_INVALID_EXEC_ARGV');
  };
  const flags = Array.from(inherited ? process.execArgv : options.execArgv, String);
  const cli = [process.execPath];
  let entryURL;
  const errors = [];
  const heapLimit = raw => {
    const size = Number(raw);
    if (Number.isSafeInteger(size * MiB) && size > 0 &&
        (limits.maxOldGenerationSizeMb < 0 || size < limits.maxOldGenerationSizeMb))
      limits.maxOldGenerationSizeMb = size;
  };
  const environmentFlags = [];
  const collect = (target, reject) => arg => {
    if (arg.startsWith('--unhandled-rejections=') &&
        !R.rejectionPolicy.valid(arg.slice('--unhandled-rejections='.length))) {
      reject('invalid value for --unhandled-rejections');
      return;
    }
    target.push(arg);
  };
  if (nodeOptions) {
    const parsed = R.environmentOptions(nodeOptions, rejectEnvironment);
    if (nodeOptions !== startupOptions) {
      for (const arg of parsed) {
        if (/^--(?:no-)?zero-fill-buffers$|^--no-node-snapshot$|^--trace-events-enabled$/.test(arg))
          rejectEnvironment(arg + ' is not allowed in NODE_OPTIONS');
        if (/^--trace-event-(?:categories|file-pattern)(?:=|$)/.test(arg))
          rejectEnvironment(arg.split('=', 1)[0] + (arg.includes('=') ? '=' : '') + ' is not allowed in NODE_OPTIONS');
      }
    }
    core.flags(parsed, true, collect(environmentFlags, rejectEnvironment), rejectEnvironment, heapLimit);
  }
  const rejectFlag = error => errors.push(error);
  const visible = core.flags(flags, inherited, collect(cli, rejectFlag), rejectFlag, heapLimit);
  if (errors.length) {
    throw coded(new Error('Initiated Worker with invalid execArgv flags: ' + errors.join(', ')),
                'ERR_WORKER_INVALID_EXEC_ARGV');
  }
  const execArgv = inherited ? flags : flags.slice(0, visible);
  // The process-wide GC switch also applies to workers with execArgv: [].
  // Explicitly passing --expose-gc in a worker's options is still invalid.
  if (R.exposeGC) cli.push('--expose-gc');
  if (R.jitless) cli.push('--jitless');
  if (R.zeroFillBuffers) cli.push('--zero-fill-buffers');
  if (options.eval) {
    let stripTypes = true, inputType;
    for (const arg of [...environmentFlags, ...cli]) {
      if (/^--(?:no-)?(?:experimental-)?strip-types$/.test(arg)) stripTypes = !arg.startsWith('--no-');
      if (arg.startsWith('--input-type=')) inputType = arg.slice('--input-type='.length);
    }
    if (!stripTypes && inputType?.endsWith('-typescript')) cli.push('--input-type=commonjs');
    cli.push('-e', filename, '[worker eval]');
  } else if (typeof URL === 'function' && filename instanceof URL) {
    if (filename.protocol === 'data:') {
      // Preserve the URL as the ESM entry so import.meta has the actual
      // module identity and the regular loader validates the media type.
      entryURL = filename.href;
      cli.push('--');
    } else cli.push(R.builtins.url.fileURLToPath(filename));
  } else {
    if (typeof filename !== 'string')
      invalid('ERR_INVALID_ARG_TYPE', 'The "filename" argument must be of type string or an instance of URL. Received ' + received(filename));
    if (!path.isAbsolute(filename) && !/^\.\.?\//.test(filename)) {
      const prefix = /^(?:file:\/\/|data:)/.exec(filename)?.[0];
      const hint = prefix ? ' Wrap ' + prefix + ' URLs with `new URL`.' : '';
      invalid('ERR_WORKER_PATH', "The worker script or module filename must be an absolute path or a relative path starting with './' or '../'." + hint + ' Received ' + JSON.stringify(filename));
    }
    cli.push(path.resolve(filename));
  }
  return {
    argv: JSON.stringify([...cli, ...args]),
    startup: {
      env, shared, execArgv, entryURL, environment, nodeOptions, environmentFlags, workerData: options.workerData,
      threadName: options.name?.trim() || 'WorkerThread',
      debugPort: process.debugPort ?? 9229,
      trackUnmanagedFds: options.trackUnmanagedFds !== false,
      resourceLimits: limits,
    },
  };
}

function validateUsage(previous, name) {
  if (!previous) return { user: 0, system: 0 };
  if (typeof previous !== 'object' || Array.isArray(previous))
    invalid('ERR_INVALID_ARG_TYPE', 'The "' + name + '" argument must be of type object. Received ' + received(previous));
  const result = {};
  for (const key of ['user', 'system']) {
    const value = previous[key];
    const property = name + '.' + key;
    if (typeof value !== 'number')
      invalid('ERR_INVALID_ARG_TYPE', 'The "' + property + '" property must be of type number. Received ' + received(value));
    if (!R.cpuCore.valid(value)) {
      const worker = name === 'prev';
      const message = worker
        ? 'The value of "' + property + '" is out of range. It must be >= 0 && <= 9007199254740991. Received ' + value
        : "The property '" + property + "' is invalid. Received " + value;
      throw coded(new RangeError(message), worker ? 'ERR_OUT_OF_RANGE' : 'ERR_INVALID_ARG_VALUE');
    }
    result[key] = value;
  }
  return result;
}

function cpuDelta(current, previous) {
  if (typeof current === 'number')
    throw Object.assign(new Error('Unable to read thread CPU usage'), { code: 'ERR_OPERATION_FAILED', errno: current });
  return R.cpuCore.delta(current.user, current.system, previous.user, previous.system);
}

process.threadCpuUsage = function threadCpuUsage(previous) {
  const before = validateUsage(previous, 'prevValue');
  return cpuDelta(H.threadCpuUsage(), before);
};

function notRunning() {
  return coded(new Error('Worker instance not running'), 'ERR_WORKER_NOT_RUNNING');
}

const heapStatistics = R.builtins.v8.getHeapStatistics;
const controlPort = H.workerState?.[1];
R.loopStart = () => H.workerLoop()?.start ?? -1;
R.eventLoopUtilization = function eventLoopUtilization(id, first, second) {
  const now = H.workerLoop(id);
  if (!now) return { idle: 0, active: 0, utilization: 0 };
  const current = second ? first : now;
  const base = second || first;
  return R.cpuCore.utilization(current.idle, current.active,
    base ? base.idle : 0, base ? base.active : 0);
};
class Worker extends EventEmitter {
  #threadId;
  #threadName;
  #port;
  #messages;
  #limits;
  #online = false;
  #requests = new Map();
  performance = {
    eventLoopUtilization: (first, second) =>
      R.eventLoopUtilization(this.#online ? this.#threadId : -1, first, second),
  };
  #stdout;
  #stderr;
  #stdin = null;
  constructor(filename, options = {}) {
    super();
    const { argv, startup } = checkedOptions(filename, options);
    this.#threadName = startup.threadName;
    this.#limits = startup.resourceLimits;
    this.#stdout = new stream.Readable({ read() {} });
    this.#stderr = new stream.Readable({ read() {} });
    const transfer = [...transferList(options.transferList)];
    let control;
    const lifecycle = R.createAsyncResource('WORKER', {
      hasRef() { return control === null ? undefined : !!control && core.hasRef(control); },
    });
    // The worker's lifetime, stdout and errors travel over a private
    // endpoint. Transferring an ordinary MessagePort for user data lets
    // either end close or unref it independently from that endpoint.
    const channel = new MessageChannel();
    this.#messages = channel.port1;
    startup.parentPort = channel.port2;
    transfer.push(channel.port2);
    if (options.stdin) {
      const { port1, port2 } = new MessageChannel();
      startup.input = port2;
      transfer.push(port2);
      this.#stdin = new stream.Writable({
        write(chunk, encoding, done) { port1.postMessage(chunk); done(); },
        final(done) { port1.postMessage(null); port1.close(); done(); },
        destroy(err, done) { port1.close(); done(err); },
      });
    }
    let packet;
    try {
      packet = prepare(startup, transfer);
      if (startup.shared) environmentView.share();
      const bytes = value => Math.max(0, Math.floor(value * MiB));
      [this.#threadId, this.#port] = H.workerSpawn(argv, packet.data, packet.ids, startup.shared,
        bytes(this.#limits.stackSizeMb), bytes(this.#limits.maxYoungGenerationSizeMb),
        bytes(this.#limits.maxOldGenerationSizeMb), packet.files);
      control = this.#port;
    } catch (error) {
      packet?.rollback();
      channel.port1.close();
      channel.port2.close();
      this.#stdin?.destroy();
      startup.input?.close();
      lifecycle.emitDestroy();
      throw error;
    }
    packet.commit();
    if (!options.stdout) this.#stdout.on('data', data => process.stdout.write(data));
    if (!options.stderr) this.#stderr.on('data', data => process.stderr.write(data));
    this.#messages.on('message', value => this.emit('message', value));
    this.#messages.on('messageerror', error => this.emit('messageerror', error));
    this.#messages.unref();
    this.on('newListener', name => {
      if (name === 'message' && !this.listenerCount(name)) this.#messages.ref();
    });
    this.on('removeListener', name => {
      if (name === 'message' && !this.listenerCount(name)) this.#messages.unref();
    });
    register(this.#port, true, (kind, data) => {
      if (kind === 'message') {
        if (data[0] === 3) {
          this.#finish('heap', data[1]);
          return;
        }
        if (data[0] === 1 || data[0] === 2) {
          const output = data[0] === 1 ? this.#stdout : this.#stderr;
          output.push(Buffer.from(data[1]));
          return;
        }
      } else if (kind === 'cpu') {
        this.#finish('cpu', data);
      } else if (kind === 'oom') {
        const error = new Error('Worker terminated due to reaching memory limit: JS heap out of memory');
        error.code = 'ERR_WORKER_OUT_OF_MEMORY';
        this.emit('error', error);
      } else if (kind === 'error') {
        if (Object.hasOwn(data, 'value')) this.emit('error', data.value);
        else if (Object.hasOwn(data, 'symbol')) this.emit('error', Symbol.for(data.symbol));
        else {
          const error = exception(data.name, data.message, data.stack);
          if (data.code !== undefined) error.code = data.code;
          this.emit('error', error);
        }
      } else if (kind === 'exit') {
        this.#online = false;
        for (const pending of this.#requests.values()) pending.reject(notRunning());
        this.#requests.clear();
        this.#threadId = -1;
        this.#port = 0;
        this.#threadName = null;
        this.#limits = {};
        this.#stdout.push(null);
        this.#stderr.push(null);
        this.#stdin?.destroy();
        this.#messages.close();
        this.removeAllListeners('message');
        this.removeAllListeners('messageerror');
        try { this.emit('exit', data); }
        finally {
          control = null;
          this.removeAllListeners();
        }
      } else if (kind === 'online') {
        this.#online = true;
        this.emit('online');
      }
    }, lifecycle);
    process.nextTick(() => process.emit('worker', this));
  }
  get threadId() { return this.#threadId; }
  get threadName() { return this.#threadName; }
  get resourceLimits() { return { ...this.#limits }; }
  get stdout() { return this.#stdout; }
  get stderr() { return this.#stderr; }
  get stdin() { return this.#stdin; }
  postMessage(value, transfer) {
    if (this.#port) this.#messages.postMessage(value, transfer);
  }
  ref() { core.changeRef(this.#port, true); this.#messages.ref(); }
  unref() { core.changeRef(this.#port, false); this.#messages.unref(); }
  terminate() {
    if (!this.#port) return Promise.resolve();
    this.ref();
    H.workerTerminate(this.#threadId);
    return new Promise(resolve => this.once('exit', resolve));
  }
  getHeapSnapshot() { return R.unsupported('Worker.getHeapSnapshot'); }
  #measure(kind) {
    if (!this.#online) return Promise.reject(notRunning());
    const previous = this.#requests.get(kind);
    if (previous) return previous.promise;
    if (!H.workerMeasure(this.#threadId, kind === 'heap')) return Promise.reject(notRunning());
    const pending = {};
    pending.promise = new Promise((resolve, reject) => {
      pending.resolve = resolve;
      pending.reject = reject;
    });
    this.#requests.set(kind, pending);
    return pending.promise;
  }
  #finish(kind, data) {
    const pending = this.#requests.get(kind);
    this.#requests.delete(kind);
    pending?.resolve(data);
  }
  getHeapStatistics() {
    return this.#measure('heap').then(snapshot => ({ ...snapshot }));
  }
  cpuUsage(previous) {
    const before = validateUsage(previous, 'prev');
    return this.#measure('cpu').then(usage => cpuDelta(usage, before));
  }
  startCpuProfile() { return R.unsupported('Worker.startCpuProfile'); }
  startHeapProfile() { return R.unsupported('Worker.startHeapProfile'); }
}
if (Symbol.asyncDispose) Worker.prototype[Symbol.asyncDispose] = async function() { await this.terminate(); };

if (!isMainThread) {
  const [, id, data, ids] = H.workerState;
  delete H.workerState;
  const startup = unpack(data, ids).data;
  parentPort = startup.parentPort;
  workerData = startup.workerData;
  threadName = startup.threadName;
  environment = startup.environment;
  resourceLimits = startup.resourceLimits;
  H.fsTrackDescriptors?.(startup.trackUnmanagedFds);
  R.workerExecArgv = startup.execArgv;
  R.workerEntryURL = startup.entryURL;
  startupOptions = startup.nodeOptions;
  R.workerEnvironmentFlags = startup.environmentFlags;
  environmentView = wrapEnvironment(startup.env, startup.shared);
  process.env = environmentView.proxy;
  process.debugPort = startup.debugPort;
  // Workers share the same OS process. Disable process-wide changes and
  // prevent a child from inheriting its parent's IPC connection.
  const disabled = ['abort', 'chdir', 'setuid', 'seteuid', 'setgid', 'setegid', 'setgroups', 'initgroups'];
  const unavailable = operation => {
    throw coded(new Error('process.' + operation + ' is not supported in workers'),
      'ERR_WORKER_UNSUPPORTED_OPERATION');
  };
  if (process.env.NODE_CHANNEL_FD !== undefined) {
    disabled.push('send', 'disconnect');
    for (const property of ['channel', 'connected']) {
      Object.defineProperty(process, property, {
        get() { return unavailable(property); }, configurable: true,
      });
    }
  }
  for (const name of disabled) {
    const fn = () => unavailable(name + '()');
    fn.disabled = true;
    process[name] = fn;
  }
  for (const output of [process.stdout, process.stderr]) {
    output.write = (chunk, encoding, callback) => {
      if (typeof encoding === 'function') { callback = encoding; encoding = undefined; }
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk;
      H.workerSend(id, [output === process.stdout ? 1 : 2, new Uint8Array(bytes)], []);
      if (callback) process.nextTick(callback);
      return true;
    };
  }
  const input = startup.input;
  const stdin = new stream.Readable({
    read() {
      if (!input) this.push(null);
      else input.ref();
    },
    destroy(error, done) { input?.close(); done(error); },
  });
  Object.defineProperty(process, "stdin", { value: stdin, enumerable: true, configurable: true });
  if (input) {
    input.on('message', bytes => {
      if (bytes === null) { stdin.push(null); input.close(); }
      else if (!stdin.push(Buffer.from(bytes))) input.unref();
    });
    input.unref();
  }
} else {
  environmentView = wrapEnvironment(process.env, false);
  process.env = environmentView.proxy;
}

function poll() {
  const event = H.workerPoll();
  if (!event) return;
  if (event[0] === 'terminate') return H.exit(1);
  if (event[0] === 'heap') {
    // Expose the same measured QuickJS fields as node:v8, without
    // synthesizing V8-specific counters for JIT code or global handles.
    H.workerSend(controlPort, [3, heapStatistics()], []);
    return;
  }
  if (event[0] === 'lock') {
    R.lockCore.dispatch(event[2]);
    return;
  }
  if (event[0] === 'ack') {
    core.acknowledge(event[5], event[2]);
  } else if (event[0] === 'direct') {
    const [, , data, ids, sender, sequence] = event;
    let status;
    try {
      const message = unpack(data, ids);
      status = process.emit('workerMessage', message.data, sender) ? 0 : 1;
    } catch {
      status = 2;
    }
    H.workerAck(sender, sequence, status);
  } else core.receive(...event);
}
H.workerListen(poll);

// A moved port uses the destination's intrinsics and has no EventTarget
// methods. Keep its host connection in a closure, off the context global.
const portRealms = new WeakMap();
const portRealmFactory = `
  "use strict";
  const key = Symbol();
  class DOMException extends Error {
    constructor(message, name) {
      super(message);
      this.name = name;
      this.code = name === 'DataCloneError' ? 25 : 0;
    }
  }
  class Handle {
    close() { host.close(this); }
    ref() { host.ref(this, true); }
    unref() { host.ref(this, false); }
    hasRef() { return host.hasRef(this); }
  }
  class MessagePort extends Handle {
    constructor(token) {
      super();
      if (token !== key) throw new TypeError("Illegal constructor");
    }
    postMessage(value, transfer) {
      if (value === globalThis)
        throw new DOMException("Global object could not be cloned.", "DataCloneError");
      try { return host.post(this, value, transfer); }
      catch (error) {
        if (error.name === 'DataCloneError') throw new DOMException(error.message, error.name);
        throw error;
      }
    }
    start() { host.start(this); }
  }
  return {
    create: () => new MessagePort(key),
    Object, Array, Map, Set, Date, RegExp, Error, TypeError, RangeError, SyntaxError,
    ReferenceError, EvalError, URIError, DOMException, ArrayBuffer, SharedArrayBuffer,
    DataView, Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array,
    Int8Array, Int16Array, Int32Array, Float16Array: globalThis.Float16Array,
    Float32Array, Float64Array, BigInt64Array, BigUint64Array,
  };`;

const realmBridge = {
  post(port, value, transfer) { return send(ports.get(port).id, value, transfer, port); },
  ref(port, referenced) { core.changeRef(ports.get(port).id, referenced); },
  hasRef(port) { return core.hasRef(ports.get(port).id); },
  start(port) { core.start(ports.get(port).id); },
  close(port) {
    const info = ports.get(port);
    if (!info.id) return;
    release(info.id, true);
    info.id = 0;
    setImmediate(() => { port.onclose?.(); poll(); });
  },
};

function realmPort(realm, id) {
  const port = realm.create();
  const state = { id, realm };
  ports.set(port, state);
  register(id, false, (kind, data, ids) => {
    if (kind === 'close') {
      state.id = 0;
      port.onclose?.();
      return;
    }
    const event = new realm.Object();
    try {
      Object.assign(event, unpack(data[1], ids, realm));
    } catch (error) {
      event.data = error;
      port.onmessageerror?.(event);
      return;
    }
    port.onmessage?.(event);
  });
  core.changeRef(id, true);
  return port;
}

function moveMessagePortToContext(port, context) {
  const state = ports.get(port);
  if (!state) invalid('ERR_INVALID_ARG_TYPE', 'The "port" argument must be a MessagePort instance');
  if (!state.id)
    throw Object.assign(new Error('Cannot send data on closed MessagePort'), { code: 'ERR_CLOSED_MESSAGE_PORT' });
  const vm = R.builtins.vm;
  if (!vm) return R.unsupported('moveMessagePortToContext without vm');
  if (!context || typeof context !== 'object' || !vm.isContext(context))
    invalid('ERR_INVALID_ARG_TYPE', 'Invalid context argument');
  if (state.control || R.isMarkedAsUntransferable(port))
    cloneError('Cannot move a detached or untransferable MessagePort');
  let realm = portRealms.get(context);
  if (!realm) {
    const factory = vm.compileFunction(portRealmFactory, ['host'], { parsingContext: context });
    realm = factory(realmBridge);
    portRealms.set(context, realm);
  }
  const id = state.id;
  H.workerPort(id, 4);
  core.changeRef(id, false);
  release(id, false);
  state.id = 0;
  return realmPort(realm, id);
}
const deliveryErrors = [
  null,
  ['ERR_WORKER_MESSAGING_FAILED', 'Cannot find the destination thread or listener'],
  ['ERR_WORKER_MESSAGING_ERRORED', 'The destination thread threw an error while processing the message'],
  ['ERR_WORKER_MESSAGING_TIMEOUT', 'Sending a message to another thread timed out'],
  ['ERR_WORKER_MESSAGING_SAME_THREAD', 'Cannot sent a message to the same thread'],
];
function deliveryError(status) {
  const [code, message] = deliveryErrors[status];
  return Object.assign(new Error(message), { code });
}
async function postMessageToThread(target, value, transfer, timeout) {
  if (target === threadId) throw deliveryError(4);
  if (!Number.isInteger(target) || target < 0 || target > 0xffffffff) throw deliveryError(1);
  if (typeof transfer === 'number') { timeout = transfer; transfer = []; }
  const packet = prepare(value, transferList(transfer));
  return new Promise((resolve, reject) => {
    let timer;
    const sequence = core.request(status => {
      if (timer) clearTimeout(timer);
      if (status === 0) resolve();
      else reject(deliveryError(status));
    });
    try {
      if (!H.workerPost(target, sequence, packet.data, packet.ids, packet.files)) {
        packet.rollback();
        core.acknowledge(sequence, 1);
        return;
      }
      packet.commit();
      if (timeout !== undefined)
        timer = setTimeout(() => core.acknowledge(sequence, 3), timeout);
    } catch (err) {
      packet.rollback();
      reject(err);
      core.acknowledge(sequence, 1);
    }
  });
}

const lockCore = R.lockCore;
const lockChannels = Object.fromEntries(['start', 'grant', 'miss', 'end'].map(name =>
  [name, R.builtins.diagnostics_channel.channel('locks.request.' + name)]));

class Lock {
  #name;
  #mode;
  constructor(key, name, mode) {
    if (key !== token) invalid('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
    this.#name = name;
    this.#mode = mode;
  }
  get name() { return this.#name; }
  get mode() { return this.#mode; }
}

class LockManager {
  constructor(key) {
    if (key !== token) invalid('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
  }
  request(name, options, ...args) {
    return new Promise((resolve, reject) => {
      if (this !== locks) invalid('ERR_INVALID_THIS', 'Value of "this" must be of type LockManager');
      const callback = args.length ? args[0] : options;
      if (!args.length || options == null) options = {};
      if (typeof callback !== 'function')
        invalid('ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function. Received ' + received(callback));
      name = '' + name;
      const selected = options.mode;
      const mode = selected === undefined ? 'exclusive' : '' + selected;
      if (mode !== 'exclusive' && mode !== 'shared')
        invalid('ERR_INVALID_ARG_VALUE', "mode '" + mode + "' is not a valid enum value of type LockMode.");
      const ifAvailable = !!options.ifAvailable;
      const steal = !!options.steal;
      const signal = options.signal;
      if (signal !== undefined && !(signal instanceof AbortSignal))
        invalid('ERR_INVALID_ARG_TYPE', signal === null || typeof signal !== 'object'
          ? 'signal is not an object.'
          : 'The "options.signal" property must be an instance of AbortSignal. Received ' + received(signal));
      if (signal?.aborted) { reject(signal.reason); return; }
      const problem = lockCore.problem(name, mode === 'shared', ifAvailable, steal, !!signal);
      if (problem) throw new DOMException(problem, 'NotSupportedError');
      const resource = new R.builtins.async_hooks.AsyncResource('LOCK');
      let settled = false, active = false;
      const id = lockCore.add(granted => {
        if (granted) invoke(true);
        else finish(true, aborted());
      });
      function aborted() { return new DOMException('The operation was aborted', 'AbortError'); }
      function onAbort() {
        // A concurrent grant may already be waiting in this agent's queue.
        if (settled || H.workerUnlock(id, true) !== 1) return;
        active = false;
        finish(true, signal.reason);
      }
      function finish(failed, value) {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        if (active && H.workerUnlock(id, false) < 0) {
          failed = true;
          value = aborted();
        }
        lockCore.remove(id);
        resource.emitDestroy();
        lockCore.drain(H.workerLockEvent);
        lockChannels.end.publish({ name, mode, ifAvailable, steal, error: failed ? value : undefined });
        if (failed) reject(value);
        else resolve(value);
      }
      function invoke(granted) {
        signal?.removeEventListener('abort', onAbort);
        const lock = granted ? new Lock(token, name, mode) : null;
        (granted ? lockChannels.grant : lockChannels.miss).publish({ name, mode });
        try {
          const result = resource.runInAsyncScope(callback, undefined, lock);
          if (typeof result?.then === 'function')
            Promise.resolve(result).then(value => finish(false, value), error => finish(true, error));
          else finish(false, result);
        } catch (error) { finish(true, error); }
      }
      lockChannels.start.publish({ name, mode });
      try {
        const status = H.workerLock(name, id, mode === 'shared', ifAvailable, steal);
        active = status >= 0;
        if (status) invoke(status > 0);
        else if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
        }
        if (steal) lockCore.drain(H.workerLockEvent);
      } catch (error) { finish(true, error); }
    });
  }
  async query() {
    if (this !== locks) invalid('ERR_INVALID_THIS', 'Value of "this" must be of type LockManager');
    const result = { held: [], pending: [] };
    const entries = H.workerLocks();
    for (let i = 0; i < entries.length; i += 4) {
      const name = entries[i], mode = entries[i + 1] ? 'shared' : 'exclusive';
      const clientId = 'node-' + process.pid + '-' + entries[i + 3];
      (entries[i + 2] ? result.pending : result.held).push({ name, mode, clientId });
    }
    return result;
  }
}
const locks = new LockManager(token);

class Navigator {
  #languages;
  constructor(key) {
    if (key !== token) invalid('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
  }
  get hardwareConcurrency() { return R.builtins.os.availableParallelism(); }
  get locks() { return locks; }
  get language() { return this.languages[0]; }
  get languages() {
    if (!this.#languages) {
      const locale = globalThis.Intl?.DateTimeFormat?.().resolvedOptions().locale;
      this.#languages = Object.freeze([locale || 'en-US']);
    }
    return this.#languages;
  }
  get userAgent() { return 'Node.js/' + process.versions.node.split('.')[0]; }
  get platform() { return R.builtins.os.type() + ' ' + R.builtins.os.machine(); }
}
for (const ctor of [Lock, LockManager, Navigator]) {
  const proto = ctor.prototype;
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name !== 'constructor') Object.defineProperty(proto, name, { enumerable: true });
  }
  Object.defineProperty(proto, Symbol.toStringTag, { value: ctor.name, configurable: true });
}
const navigator = new Navigator(token);
Object.defineProperties(globalThis, {
  Navigator: { value: Navigator, writable: true, configurable: true },
  navigator: { get: () => navigator, enumerable: true, configurable: true },
});

R.builtins.worker_threads = {
  isInternalThread: false, isMainThread, MessagePort, MessageChannel,
  markAsUncloneable: R.markAsUncloneable, markAsUntransferable: R.markAsUntransferable,
  isMarkedAsUntransferable: R.isMarkedAsUntransferable, moveMessagePortToContext,
  receiveMessageOnPort, resourceLimits, postMessageToThread, threadId, threadName, SHARE_ENV,
  Worker, parentPort, workerData, BroadcastChannel, setEnvironmentData, getEnvironmentData, locks,
};
for (const [key, value] of Object.entries({ MessagePort, MessageChannel, MessageEvent, BroadcastChannel })) {
  if (!(key in globalThis))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}
