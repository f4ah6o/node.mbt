// Each realm gets fresh EventTargets and listeners. Only the serialized
// message graph and the native endpoint ownership cross the thread boundary.
const core = R.workerCore;
const { events: EventEmitter, path, stream } = R.builtins;
const { transferableAbortController } = R.builtins.util;
const token = Symbol('MessagePort');
const ports = new WeakMap();
const receivingPorts = Symbol.for('nodejs.internal.kCurrentlyReceivingPorts');
const handleOnClose = Symbol('handle_onclose');
const broadcasts = new WeakMap();
const eventTarget = R.eventTarget;
const resources = new Map();
const customInspect = Symbol.for('nodejs.util.inspect.custom');
const SHARE_ENV = Symbol.for('nodejs.worker_threads.SHARE_ENV');
const threadId = H.threadId || 0;
const isMainThread = threadId === 0;
let startupOptions = process.env.NODE_OPTIONS || '';
R.captureStartupOptions = () => { startupOptions = process.env.NODE_OPTIONS || ''; };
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
  const error = new Kind();
  if (message !== undefined)
    Object.defineProperty(error, 'message', { value: message, writable: true, configurable: true });
  if (name && name !== error.name)
    Object.defineProperty(error, 'name', { value: name, writable: true, configurable: true });
  // A failing stack getter in the sender leaves the stack absent. Never
  // attach the receiving thread's deserialization frames in its place.
  error.stack = typeof stack === 'string' ? stack : undefined;
  return error;
}

// Uncaught worker errors preserve property descriptors. Ordinary message
// cloning only preserves the standard Error fields, so encode the descriptors
// as plain data and let the normal wire codec carry their values together.
const failureKinds = { ...errorKinds, AggregateError };
const failurePrototypes = new Map(Object.entries(failureKinds).map(([name, Ctor]) => [Ctor.prototype, name]));
function describeWorkerFailure(error) {
  const seen = new Set();
  const { inspect } = R.builtins.util;
  const clone = (value, aliases) => R.prepareClone(value, undefined, aliases, { workerFailure: true }).value;
  function describe(value) {
    if (typeof value === 'symbol') return ['symbol', value.description ?? ''];
    try {
      if (value instanceof Error && Object.prototype.toString.call(value) === '[object Error]')
        return describeError(value);
    } catch {
      // Descriptors can contain values that cannot cross a thread boundary.
    }
    return describeData(value);
  }
  function describeData(value) {
    try {
      if (objectLike(value) && customInspect in value) return ['inspected', inspect(value)];
    } catch {
      // A failed inspection does not rule out a successful data clone.
    }
    try { return ['value', clone(value)]; }
    catch { return ['value', inspect(value)]; }
  }
  function describeError(value) {
    if (seen.has(value)) return ['circular'];
    seen.add(value);

    const chain = [];
    let kind;
    for (let p = value; p && p !== Object.prototype && !chain.includes(p); p = Object.getPrototypeOf(p)) {
      kind ??= failurePrototypes.get(p);
      chain.push(p);
    }
    const fields = new Map();
    let cause;
    for (const p of chain.reverse()) {
      const keys = Object.getOwnPropertyNames(p);
      // QuickJS creates the stack accessor after cause and errors. The
      // sender's stack precedes both in Node's serialized descriptors.
      const stack = p === value ? keys.indexOf('stack') : -1;
      if (stack > 0) {
        keys.splice(stack, 1);
        keys.unshift('stack');
      }
      for (const key of keys) {
        let desc, item;
        try {
          desc = Object.getOwnPropertyDescriptor(p, key);
          if (Object.hasOwn(desc, 'value')) item = desc.value;
          else if (desc.get && key !== '__proto__') item = Reflect.apply(desc.get, value, []);
          else if (key === 'cause') return describeData(value);
          else continue;
        } catch {
          // A throwing getter (including stack) must not replace the error.
          if (key === 'cause') return describeData(value);
          continue;
        }
        if (key === 'cause') {
          cause = item = describe(item);
        } else if (typeof item === 'function' || typeof item === 'symbol') continue;
        fields.set(key, [item, desc.enumerable, !!desc.writable, desc.configurable]);
      }
    }
    // The cause is serialized separately. Keep its completed record out of
    // the clone that preserves aliases between the remaining properties.
    const aliases = cause && new Map([[cause, cause]]);
    return ['error', kind ?? 'Error', clone([...fields], aliases)];
  }
  return describe(error);
}

function reportWorkerFailure(error, status) {
  let record;
  try {
    record = { failure: pack(describeWorkerFailure(error), new Map()) };
  } catch {
    // Native error reporting still has the original value as a fallback.
  }
  H.workerFailure(status, record);
}

function restoreWorkerFailure([tag, value, fields]) {
  if (tag === 'value') return value;
  if (tag === 'symbol') return Symbol.for(value);
  if (tag === 'circular' || tag === 'inspected')
    return { __proto__: null, [customInspect]() { return tag === 'circular' ? '[Circular object]' : value; } };
  const Kind = Object.hasOwn(failureKinds, value) ? failureKinds[value] : Error;
  const error = Object.create(Kind.prototype);
  for (const [key, [item, enumerable, writable, configurable]] of fields) {
    Object.defineProperty(error, key, {
      __proto__: null, enumerable, writable, configurable,
      value: key === 'cause' ? restoreWorkerFailure(item) : item,
    });
  }
  Object.defineProperty(error, Symbol.toStringTag, { value: 'Error', configurable: true });
  return error;
}

// Module loader threads exchange the same error descriptors through
// their private request channel instead of an uncaught worker event.
R.describeWorkerFailure = describeWorkerFailure;
R.restoreWorkerFailure = restoreWorkerFailure;

function register(id, referenced, deliver, resource, onClose) {
  resources.set(id, resource);
  core.open(id, referenced, (kind, data, ids) => {
    if (kind === 'closing') return deliver(kind);
    try {
      if (kind === 'close' && onClose) onClose(resource);
      else resource.runInAsyncScope(deliver, undefined, kind, data, ids);
    } finally {
      if (kind === 'close' || kind === 'exit') {
        resources.delete(id);
        resource.emitDestroy();
      }
    }
  });
}
function detach(id) {
  core.release(id, false);
  const resource = resources.get(id);
  resources.delete(id);
  return resource;
}

// QuickJS maintains object identities and shared stores in its native writer.
// Encode collections and views that aren't part of that writer's format.
// User objects, including sparse arrays, are always separate from these tags.
function pack(value, markers, hosts) {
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
    if (transfer?.kind === 'js') {
      out.push('js', transfer.spec, encode(transfer.data));
    } else if (transfer?.kind === 'transform') {
      out.push('transform', encode(transfer.readable), encode(transfer.writable));
    } else if (transfer) {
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
    else if (v instanceof File) out.push('file', R.packBlob(v), v.type, v.name, v.lastModified);
    else if (v instanceof Blob) out.push('blob', R.packBlob(v), v.type);
    else if ((quota = R.packQuotaExceededError?.(v))) out.push('quota', quota);
    else if (typeof DOMException === 'function' && v instanceof DOMException)
      out.push('dom', encode(R.packDOMException(v)));
    else if (v instanceof Error) {
      out.push('error', v.name, Object.hasOwn(v, 'message') ? v.message : undefined, v.stack);
      if (Object.hasOwn(v, 'cause')) out.push(encode(v.cause));
    } else if (v instanceof String || v instanceof Number || v instanceof Boolean || v instanceof BigInt) {
      out.push('boxed', v.valueOf());
    } else {
      out.push('record', Array.isArray(v) ? v.length : -1,
               Object.keys(v).map(k => [k, encode(v[k])]));
    }
    return out;
  }
  const data = encode(value);
  // A transfer-list entry need not be reachable from the payload.
  return hosts?.length ? ['payload', data, hosts.map(entry => encode(entry.marker))] : data;
}

function unpack(wire, ids, realm, localPorts) {
  const types = realm || globalThis;
  const transferred = localPorts || new types.Array(ids.length);
  for (let i = 0; !localPorts && i < ids.length; i++) {
    transferred[i] = realm ? realmPort(realm, ids[i]) : new MessagePort(token, ids[i]);
  }
  const files = Object.hasOwn(ids, 'files') ? ids.files.map(entry =>
    Array.isArray(entry) ? R.fileHandleAdopt(...entry) : R.boundSocketAdopt(entry)) : [];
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
    if (realm && (v[0] === 'signal' || v[0] === 'stream' || v[0] === 'transform' || v[0] === 'histogram' ||
                  v[0] === 'wasm' || v[0] === 'wasm-memory' || v[0] === 'quota' || v[0] === 'net-address' ||
                  v[0] === 'blob' || v[0] === 'file' || v[0] === 'dom'))
      contextMismatch();
    switch (v[0]) {
      case 'payload':
        for (const entry of v[2]) decode(entry);
        return decode(v[1]);
      case 'js': {
        if (realm) contextMismatch();
        const factory = R.jsTransfer.registry.get(v[1]);
        if (!factory) {
          const [id] = v[1].split(':', 1);
          if (!Object.hasOwn(R.builtins, id)) throw new TypeError("Missing internal module '" + id + "'");
          throw new Error('Unknown deserialize spec ' + v[1]);
        }
        out = factory.create();
        seen.set(v, out);
        Reflect.apply(factory.restore, out, [decode(v[2])]);
        break;
      }
      case 'port': out = transferred[v[1]]; break;
      case 'boundSocket':
      case 'fileHandle': out = files[v[1]]; break;
      case 'histogram': out = R.unpackHistogram(v[1]); break;
      case 'net-address': out = R.unpackNetAddress(v[1]); break;
      case 'wasm': out = new WebAssembly.Module(v[1]); break;
      case 'wasm-memory': out = R.unpackWasmMemory(decode(v[1])); break;
      case 'quota': out = R.unpackQuotaExceededError(v[1]); break;
      case 'signal': {
        if (v[1] >= 0) out = R.receiveSignal({ port: transferred[v[1]] });
        else {
          // Reasons can point back to their own signal or to another
          // already-aborted signal in the same message.
          const controller = transferableAbortController();
          out = controller.signal;
          seen.set(v, out);
          R.abortWithReason(out, decode(v[2]));
        }
        break;
      }
      case 'stream':
        out = R.receiveStream({ port: transferred[v[1]], kind: v[2] });
        break;
      case 'transform':
        out = R.receiveStream({ kind: 'transform', readable: decode(v[1]), writable: decode(v[2]) });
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
      case 'file': out = new File(v[1], v[3], { type: v[2], lastModified: v[4] }); break;
      case 'blob': out = new Blob(v[1], { type: v[2] }); break;
      case 'dom':
        out = new types.DOMException();
        seen.set(v, out);
        R.unpackDOMException(out, decode(v[1]));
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
    for (const handle of files) {
      if (R.isBoundSocket?.(handle)) R.boundSocketDetach(handle);
      else handle.close().catch(err => process.emitWarning(err));
    }
    throw error;
  }
}

function objectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}
// postMessage reads the full list before validating any entries. Arrays
// use their initial length and indexed properties, even with a custom iterator.
function readTransferItems(list) {
  if (!objectLike(list)) return;
  const entries = [];
  if (H.objectKind(list) === 'Array') {
    const length = list.length;
    for (let i = 0; i < length; i++) entries.push(list[i]);
    return entries;
  }
  const method = list[Symbol.iterator];
  if (typeof method !== 'function') return;
  const iterator = Reflect.apply(method, list, []);
  if (!objectLike(iterator)) return;
  const next = iterator.next;
  if (typeof next !== 'function') return;
  for (;;) {
    const step = Reflect.apply(next, iterator, []);
    if (!objectLike(step)) return;
    if (step.done) return entries;
    entries.push(step.value);
  }
}
function transferList(options) {
  if (options == null) return [];
  if (!objectLike(options))
    invalid('ERR_INVALID_ARG_TYPE', 'Optional transferList argument must be an iterable');
  const direct = readTransferItems(options);
  if (direct) return direct;
  const list = options.transfer;
  if (list === undefined) return [];
  const nested = readTransferItems(list);
  if (!nested)
    invalid('ERR_INVALID_ARG_TYPE', 'Optional options.transfer argument must be an iterable');
  return nested;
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
  const ids = [], buffers = new Set(), movedPorts = [], files = [], handles = [];
  const pending = [];
  function queueTransfer(value, kind) {
    if (aliases.has(value)) cloneError('The transfer list is invalid.');
    const marker = {};
    const entry = { kind, index: -1, value };
    aliases.set(value, marker);
    markers.set(marker, entry);
    pending.push(entry);
    return marker;
  }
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
  const hosts = [];
  function host(value, transfer) {
    const marker = {};
    const entry = {kind:'js', marker, value, transfer};
    aliases.set(value, marker);
    markers.set(marker, entry);
    hosts.push(entry);
    if (transfer) pending.push(entry);
    return marker;
  }
  function addTransfer(x) {
    if (R.isMarkedAsUntransferable(x)) cloneError('Cannot transfer object of unsupported type.');
    if (ports.has(x)) { addPort(x); return; }
    if (R.jsTransfer.canMove(x)) {
      if (aliases.has(x)) cloneError('The transfer list is invalid.');
      host(x, true);
      return;
    }
    const bound = R.isBoundSocket?.(x);
    if (bound || R.isFileHandle?.(x)) {
      if (aliases.has(x)) cloneError('Transfer list contains duplicate ' + (bound ? 'BoundSocket' : 'FileHandle'));
      const marker = {};
      aliases.set(x, marker);
      markers.set(marker, { kind: bound ? 'boundSocket' : 'fileHandle', index: files.length });
      handles.push(x);
      files.push(bound ? R.boundSocketPrepare(x) : R.fileHandlePrepare(x));
    } else if (R.isTransferableSignal?.(x)) {
      if (aliases.has(x)) cloneError('Transfer list contains duplicate AbortSignal');
      queueTransfer(x, 'signal');
    } else if (R.isTransferableStream?.(x)) {
      if (aliases.has(x)) cloneError('Transfer list contains duplicate ' + x[Symbol.toStringTag]);
      queueTransfer(x, 'stream');
    } else {
      // Keep the first error in transfer-list order across buffers and ports.
      if (H.objectKind(x) !== 'ArrayBuffer') cloneError('Found invalid value in transferList.');
      if (x.detached) cloneError('Cannot transfer object of unsupported type.');
      if (buffers.has(x)) cloneError('Transfer list contains duplicate ArrayBuffer');
      buffers.add(x);
    }
  }
  for (const entry of list) addTransfer(entry);
  // MessageEvent.ports lists explicit ports first. Discover nested
  // transferables breadth-first, preserving aliases to each stream side.
  for (const entry of pending) {
    if (entry.kind === 'js') {
      const nested = entry.value[R.jsTransfer.kTransferList]?.();
      if (nested) {
        for (const value of nested) {
          if (!aliases.has(value) && !buffers.has(value)) addTransfer(value);
        }
      }
      continue;
    }
    const link = entry.kind === 'signal' ? R.prepareSignal(entry.value) : R.prepareStream(entry.value);
    if (link.kind === 'transform') {
      entry.kind = 'transform';
      entry.readable = queueTransfer(link.readable, 'stream');
      entry.writable = queueTransfer(link.writable, 'stream');
    } else {
      entry.link = link;
      links.push(entry);
      if (link.port) entry.index = addPort(link.port);
    }
  }
  const copy = R.prepareClone(value, buffers, aliases, { cloneHost:x => host(x, false) });
  // A failure while writing the main payload leaves buffers attached.
  // Once the payload succeeds, signal reasons and stream locks are
  // processed in list order and already see the detached buffers.
  if (links.length) {
    for (const buffer of buffers) {
      // Getters can modify a previously visited buffer. A transferred
      // buffer may also first occur in an abort reason.
      const target = copy.clone(buffer);
      if (target.byteLength !== buffer.byteLength) target.resize(buffer.byteLength);
      new Uint8Array(target).set(new Uint8Array(buffer));
    }
    copy.commit();
  }
  for (const entry of links) {
    if (entry.kind === 'stream') entry.link.reserve();
    else if (entry.link.already || entry.value.aborted) {
      entry.index = -1;
      entry.reason = copy.clone(entry.link.already ? entry.link.reason : entry.value.reason);
    }
  }
  for (const entry of hosts) {
    const key = entry.transfer ? R.jsTransfer.kTransfer : R.jsTransfer.kClone;
    const hook = entry.value[key];
    if (typeof hook !== 'function') cloneError('Cannot clone object of unsupported type.');
    const packet = Reflect.apply(hook, entry.value, []);
    if (!packet || typeof packet !== 'object') cloneError('Cannot clone object of unsupported type.');
    entry.data = copy.clone(packet.data);
    entry.spec = String(packet.deserializeInfo);
  }
  const useWire = !local || handles.length || links.length || hosts.length;
  const data = useWire ? pack(copy.value, markers, hosts) : copy.value;
  // Property getters may close a port or start I/O while cloning.
  for (let i = 0; i < movedPorts.length; ++i) {
    if (ports.get(movedPorts[i][0]).id !== ids[i])
      cloneError('MessagePort in transfer list is already detached');
  }
  for (let i = 0; i < handles.length; ++i) {
    const handle = handles[i];
    const current = R.isBoundSocket?.(handle) ? R.boundSocketPrepare(handle) : R.fileHandlePrepare(handle);
    if (files[i].some((field, index) => field !== current[index]))
      cloneError('Cannot clone object of unsupported type.');
  }
  return {
    data, ids, files,
    commit() {
      if (local && files.length) ids.files = H.workerMoveFiles(files);
      for (const handle of handles) {
        if (R.isBoundSocket?.(handle)) R.boundSocketDetach(handle);
        else R.fileHandleDetach(handle);
      }
      if (!links.length) copy.commit();
      for (const [oldPort, marker] of movedPorts) {
        const info = ports.get(oldPort);
        const id = info.id;
        info.detachedRef = core.hasRef(id);
        if (local) {
          core.changeRef(id, false);
          H.workerPort(id, 4);
        }
        const resource = detach(id);
        info.id = 0;
        // The endpoint can already have a new owner. Only close the old
        // JS wrapper, retaining its own async context and ref bit until then.
        queueWrapperClose(resource, oldPort, info);
        if (local) attach(marker, id);
      }
      if (local && useWire) {
        this.data = unpack(data, ids, undefined, movedPorts.map(pair => pair[1])).data;
      }
      for (const entry of links) {
        // A port reserved before a getter aborted its signal is still in
        // MessageEvent.ports. Its peer need not forward another notification.
        if (entry.kind === 'signal' && entry.index < 0) entry.link.rollback();
        else entry.link.commit();
      }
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

function stringValue(value) {
  if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
  return String(value);
}
function messageLabel(value) {
  if (typeof value === 'string') return '"' + value + '"';
  if (typeof value === 'symbol') return 'Symbol(' + value.description + ')';
  return R.builtins.util.inspect(value);
}
function checkedPort(value, property) {
  if (!ports.has(value)) {
    throw new TypeError('MessageEvent constructor: Expected eventInitDict.' + property +
      ' ("' + messageLabel(value) + '") to be an instance of MessagePort.');
  }
  return value;
}
function messagePorts(list) {
  if (list === undefined) return Object.freeze([]);
  const prefix = 'MessageEvent constructor: eventInitDict.ports';
  if (!objectLike(list))
    throw new TypeError(prefix + ' (' + messageLabel(list) + ') is not iterable.');
  const method = list[Symbol.iterator];
  const iterator = typeof method === 'function' && Reflect.apply(method, list, []);
  if (typeof iterator?.next !== 'function') throw new TypeError(prefix + ' is not iterable.');
  // Web IDL sequences validate each member before asking for the next one.
  // Unlike a postMessage transfer list, even an array uses its own iterator.
  const members = [];
  for (;;) {
    const { done, value } = iterator.next();
    if (done) return Object.freeze(members);
    members.push(checkedPort(value, 'ports[' + members.length + ']'));
  }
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
      throw new TypeError('MessageEvent constructor: Expected ' + stringValue(init) +
        ' to be one of: Null, Undefined, Object.');
    // Read each Web IDL dictionary member once in name order, including
    // when an accessor returns undefined or modifies the next member.
    super(name, { bubbles: init?.bubbles, cancelable: init?.cancelable, composed: init?.composed });
    const data = init?.data;
    this.#data = data ?? null;
    const last = init?.lastEventId;
    this.#last = last === undefined ? '' : messageString(last, 'eventInitDict.lastEventId');
    const origin = init?.origin;
    this.#origin = origin === undefined ? '' : stringValue(origin).toWellFormed();
    this.#ports = messagePorts(init?.ports);
    const source = init?.source;
    this.#source = source == null ? null : checkedPort(source, 'source');
  }
  static #check(value) {
    if (!objectLike(value) || !(#data in value))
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
}
// A closing port can no longer post or transfer, but still has a handle,
// an incoming queue and a ref state until the close callbacks phase. Run
// that phase after immediates, before timers, with a checkpoint per port.
let pendingCloses = [], closingBatch = [];
const { hasRefs, delay, beginTimers, timer } = R;
R.hasRefs = () => pendingCloses.length !== 0 || hasRefs();
R.delay = () => pendingCloses.length ? 0 : delay();
R.beginTimers = () => {
  if (pendingCloses.length) {
    const empty = closingBatch;
    closingBatch = pendingCloses;
    pendingCloses = empty;
  }
  return closingBatch.length + beginTimers();
};
R.timer = () => {
  if (!closingBatch.length) return timer();
  closingBatch.pop()();
};
function handleId(state) {
  return state.id || state.closingId || 0;
}
function hasPortRef(state) {
  return state.detachedRef ?? core.hasRef(handleId(state));
}
function setPortRef(state, referenced) {
  if (state.detachedRef !== undefined) state.detachedRef = referenced;
  else core.changeRef(handleId(state), referenced);
}
class MessagePortCloseEvent extends Event {
  constructor() { super('close'); }
}
function notifyPortClosed(port, state) {
  state.closingId = 0;
  state.detachedRef = undefined;
  // The wrapper can still be inspected from close callbacks and their
  // microtasks. Its handle is already unreferenced at this point.
  state.notifying = true;
  R.afterCheckpoint(() => { state.notifying = false; });
  state.untrack();
  state.untrack = undefined;
  if (!state.realm) return port.dispatchEvent(new MessagePortCloseEvent());
  const callback = port[handleOnClose];
  if (typeof callback === 'function') Reflect.apply(callback, port, []);
}
function closeWrapper(resource, port, state) {
  // A raw handle in a vm context has no EventTarget close listener.
  if (state.realm && !(handleOnClose in port)) notifyPortClosed(port, state);
  else resource.runInAsyncScope(notifyPortClosed, undefined, port, state);
}
function queueWrapperClose(resource, port, state) {
  pendingCloses.push(() => {
    try { closeWrapper(resource, port, state); }
    finally { resource.emitDestroy(); }
  });
}
// A context move detaches the native endpoint but leaves a separately
// closable wrapper. Keep its async context on the wrapper itself: storing a
// context that references the owner in the WeakMap would keep it alive.
class MovedHandle extends class { constructor(port) { return port; } } {
  #resource;
  constructor(port, resource) { super(port); this.#resource = resource; }
  static take(port) {
    if (!(#resource in port)) return;
    const resource = port.#resource;
    port.#resource = undefined;
    return resource;
  }
}
function closePort(state, port, callback) {
  const id = state.id;
  const resource = !id && port && MovedHandle.take(port);
  if (!id && !resource) return;
  if (resource) queueWrapperClose(resource, port, state);
  else {
    state.id = 0;
    state.closingId = id;
    H.workerPort(id, state.delivering ? 6 : 5);
    pendingCloses.push(() => {
      H.workerPort(id, 0);
      core.receive('close', id);
    });
  }
  // Like HandleWrap, a raw context port stores its callback on the owner.
  // A non-extensible owner can still close without installing a callback.
  if (state.realm && typeof callback === 'function') Reflect.set(port, handleOnClose, callback);
}
function attach(port, id, control = false) {
  const state = ports.get(port);
  state.id = id;
  state.control = control;
  state.untrack = R.trackHandle(port, 'MessagePort', () => hasPortRef(state));
  state.initializing = true;
  register(id, false, (kind, data, ids) => {
    if (kind === 'closing') return closePort(state);
    state.delivering = true;
    try { deliverToPort(port, data, ids); }
    finally { state.delivering = false; }
  }, R.createAsyncResource('MESSAGEPORT', port, { autoDestroy: true }),
  resource => closeWrapper(resource, port, state));
  state.initializing = false;
}
function deliverToPort(port, data, ids) {
  let message;
  try { message = unpack(data[1], ids); }
  catch (error) {
    dispatchPortValue(port, 'messageerror', error);
    return;
  }
  // Node-style listeners can run before a web listener creates the event.
  // Clear the transfer list even when only raw listeners were registered.
  port[receivingPorts] = message.ports;
  try { dispatchPortValue(port, 'message', message.data); }
  finally { port[receivingPorts] = undefined; }
}
// Incoming messages and emit() pass a raw value to Node-style listeners.
// Explicit dispatchEvent() passes the event itself, including on redispatch.
function dispatchPortValue(port, name, value) {
  eventTarget.dispatch(port, name, value);
}

const nodeTargets = new WeakSet();
function initNodeEventTarget(target) {
  R.internalEventTarget.initEventTarget(target);
  nodeTargets.add(target);
}
function checkNodeTarget(target) {
  if (!nodeTargets.has(target))
    invalid('ERR_INVALID_THIS', 'Value of "this" must be of type NodeEventTarget');
}
function addNodeListener(target, name, fn, once) {
  checkNodeTarget(target);
  target.addEventListener(name, fn, { [eventTarget.nodeStyle]: true, once });
  return target;
}

class NodeEventTarget extends EventTarget {
  static defaultMaxListeners = 10;
  constructor() {
    super();
    nodeTargets.add(this);
  }
  setMaxListeners(max) {
    checkNodeTarget(this);
    EventEmitter.setMaxListeners(max, this);
  }
  getMaxListeners() { checkNodeTarget(this); return eventTarget.getMaxListeners(this); }
  eventNames() { checkNodeTarget(this); return eventTarget.eventNames(this); }
  listenerCount(name) {
    checkNodeTarget(this);
    return eventTarget.listenerCount(this, name);
  }
  off(name, fn, options) {
    checkNodeTarget(this);
    this.removeEventListener(name, fn, options);
    return this;
  }
  removeListener(name, fn, options) { return NodeEventTarget.prototype.off.call(this, name, fn, options); }
  on(name, fn) { return addNodeListener(this, name, fn, false); }
  addListener(name, fn) { return addNodeListener(this, name, fn, false); }
  emit(name, data) {
    checkNodeTarget(this);
    if (typeof name !== 'string') throw R.invalidArgType('type', 'string', name);
    const hadListeners = this.listenerCount(name) > 0;
    dispatchPortValue(this, name, data);
    return hadListeners;
  }
  once(name, fn) { return addNodeListener(this, name, fn, true); }
  removeAllListeners(name) {
    checkNodeTarget(this);
    const key = name === undefined ? name : String(name);
    const state = ports.get(this);
    const messages = state && (key === undefined || key === 'message') &&
      eventTarget.listenerCount(this, 'message');
    eventTarget.clear(this, key);
    // Bulk removal bypasses per-listener hooks. Do not leave an idle
    // receiver keeping the process alive after the last listener is gone.
    if (messages) {
      core.stop(handleId(state));
      setPortRef(state, false);
    }
    return this;
  }
}
for (const name of ['setMaxListeners', 'getMaxListeners', 'eventNames', 'listenerCount',
                    'off', 'removeListener', 'on', 'addListener', 'emit', 'once', 'removeAllListeners'])
  Object.defineProperty(NodeEventTarget.prototype, name, { enumerable: true });
Object.assign(R.internalEventTarget, { NodeEventTarget, initNodeEventTarget });

function portListening(port, active) {
  const state = ports.get(port);
  if (active) {
    port.ref();
    core.start(handleId(state));
  } else {
    core.stop(handleId(state));
    port.unref();
  }
}
function portListenerHook(port, added, hook) {
  return function(size, type, ...args) {
    if (type === 'message' && size === (added ? 1 : 0)) portListening(port, added);
    return Reflect.apply(hook, this, arguments);
  };
}

class PortImpl extends NodeEventTarget {
  constructor(key, id, control) {
    super();
    if (key !== token) invalid('ERR_CONSTRUCT_CALL_INVALID', 'Constructor cannot be called');
    ports.set(this, { id: 0 });
    this.on('newListener', function(name) {
      if (name === 'message' && !this.listenerCount(name)) portListening(this, true);
    });
    this.on('removeListener', function(name) {
      if (name === 'message' && !this.listenerCount(name)) portListening(this, false);
    });
    const { kNewListener, kRemoveListener } = R.internalEventTarget;
    // Inherited hooks may be read-only when EventTarget.prototype is frozen.
    for (const key of [kNewListener, kRemoveListener]) {
      Object.defineProperty(this, key, {
        value: portListenerHook(this, key === kNewListener, this[key]),
        writable: true, configurable: true, enumerable: true,
      });
    }
    this[receivingPorts] = undefined;
    if (id) attach(this, id, control);
  }
  [eventTarget.createEvent](value, name) {
    if (name === 'message' || name === 'messageerror') {
      const transferred = this[receivingPorts];
      this[receivingPorts] = undefined;
      return new MessageEvent(name, { data: value, ports: transferred });
    }
    return super[eventTarget.createEvent](value, name);
  }
  postMessage(value = undefined, transfer) {
    if (!arguments.length) invalid('ERR_MISSING_ARGS', 'Not enough arguments to MessagePort.postMessage');
    const { id } = ports.get(this);
    const sent = send(id, value, transfer, this);
    if (id) return sent;
  }
  start() { core.start(ports.get(this).id); }
  ref() { setPortRef(ports.get(this), true); }
  unref() { setPortRef(ports.get(this), false); }
  hasRef() { return hasPortRef(ports.get(this)); }
  get onmessage() { return eventTarget.getHandler(this, 'message'); }
  set onmessage(fn) { eventTarget.setHandler(this, 'message', fn); }
  get onmessageerror() { return eventTarget.getHandler(this, 'messageerror'); }
  set onmessageerror(fn) { eventTarget.setHandler(this, 'messageerror', fn); }
  close(callback) {
    if (typeof callback === 'function') this.once('close', callback);
    closePort(ports.get(this), this);
  }
}
function MessagePort(key = undefined, id, control) {
  if (!new.target || key !== token) invalid('ERR_CONSTRUCT_CALL_INVALID', 'Constructor cannot be called');
  return Reflect.construct(PortImpl, [key, id, control], new.target);
}
MessagePort.prototype = PortImpl.prototype;
Object.defineProperty(MessagePort.prototype, 'constructor', { value: MessagePort, configurable: true, writable: true });
Object.setPrototypeOf(MessagePort, NodeEventTarget);
Object.defineProperty(MessagePort.prototype, customInspect, {
  value: function inspect() {
    const state = ports.get(this);
    if (!state) return this;
    const result = Object.create(MessagePort.prototype);
    result.active = !!handleId(state) || state.detachedRef !== undefined || !!state.notifying;
    if (result.active) result.refed = hasPortRef(state);
    // Native async_hooks.init runs before the JS listener table is exposed.
    return state.initializing ? result : Object.assign(result, this);
  },
});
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
    name = stringValue(name);
    // Node exposes the original UTF-16 string but looks up subscribers
    // using a NUL-terminated UTF-8 name, replacing unpaired surrogates.
    const nul = name.indexOf('\0');
    const id = H.workerSubscribe((nul < 0 ? name : name.slice(0, nul)).toWellFormed());
    // Use a real receiving MessagePort so async_hooks and active resource
    // queries observe the same handle as a direct channel.
    const port = new MessagePort(token, id, true);
    broadcasts.set(this, { id, name, port });
    for (const type of ['message', 'messageerror'])
      port.on(type, data => this.dispatchEvent(new MessageEvent(type, { data })));
  }
  get name() { return channelState(this).name; }
  [customInspect](depth, options) {
    const { name, id } = channelState(this);
    if (depth < 0) return 'BroadcastChannel';
    return 'BroadcastChannel ' + R.builtins.util.inspect({ name, active: !!id }, {
      ...options, depth: options?.depth == null ? null : options.depth - 1,
    });
  }
  close() {
    const state = channelState(this);
    if (state.id) {
      state.port.removeAllListeners();
      state.port.close();
      state.port = null;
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
  get onmessage() { return eventTarget.getHandler(this, 'message'); }
  set onmessage(fn) { eventTarget.setHandler(this, 'message', fn); }
  get onmessageerror() { return eventTarget.getHandler(this, 'messageerror'); }
  set onmessageerror(fn) { eventTarget.setHandler(this, 'messageerror', fn); }
}

for (const ctor of [MessageEvent, MessageChannel, MessagePort, BroadcastChannel]) {
  Object.defineProperty(ctor.prototype, Symbol.toStringTag, { value: ctor.name, configurable: true });
  for (const name of Object.getOwnPropertyNames(ctor.prototype)) {
    if (name === 'constructor' || (ctor === BroadcastChannel && (name === 'ref' || name === 'unref')))
      continue;
    Object.defineProperty(ctor.prototype, name, { enumerable: true });
  }
}

function receiveMessageOnPort(port) {
  const info = ports.get(port) || broadcasts.get(port);
  if (!info || (!info.id && broadcasts.has(port))) invalid('ERR_INVALID_ARG_TYPE', 'The "port" argument must be a MessagePort instance');
  const id = handleId(info);
  if (!id) return;
  const event = H.workerRead(id);
  if (event) return { message: unpack(event[2][1], event[3], info.realm).data };
}

let parentPort = null, workerData = null, threadName = '';
const environment = new Map();
let resourceLimits = {};
let environmentView;

// Hold a local map until this specific environment is passed with SHARE_ENV.
// A stable proxy also keeps references captured before worker creation live.
function wrapEnvironment(initial, shared) {
  let local = shared ? null : new Map(Object.entries(initial));
  let warned = false;
  function read(name) {
    if (typeof name !== 'string') return;
    name = name.split('\0', 1)[0];
    return local ? local.get(name) : H.workerEnv(1, name);
  }
  function write(name, value) {
    if (!warned && R.pendingDeprecation && !['string', 'number', 'boolean'].includes(typeof value)) {
      warned = true;
      process.emitWarning('Assigning any value other than a string, number, or boolean to a ' +
        'process.env property is deprecated. Please make sure to convert the value ' +
        'to a string before setting process.env with it.', 'DeprecationWarning', 'DEP0104');
    }
    name = stringValue(name).split('\0', 1)[0];
    value = stringValue(value).split('\0', 1)[0];
    if (!name || name.includes('=')) return true;
    if (local) local.set(name, value);
    else H.workerEnv(2, name, value);
    if (name === 'TZ' && isMainThread) H.intl?.('setZone', value);
    return true;
  }
  // Environment variables live on an object with a distinct prototype.
  const target = new (function () {})();
  const proxy = new Proxy(target, {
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
      if (name === 'TZ' && isMainThread) H.intl?.('setZone', undefined);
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
// The environment is a host object. Only the original view is cloneable,
// even when user code later overwrites the public process.env field.
R.isEnvironmentView = value => value === environmentView?.proxy;
function getEnvironmentData(key) { return environment.get(key); }
function setEnvironmentData(key, value) {
  if (value === undefined) environment.delete(key);
  else environment.set(key, value);
}
function assignEnvironmentData(data) {
  if (data === undefined) return;
  data.forEach((value, key) => { environment.set(key, value); });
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
  function checkArray(name, value) {
    if (!Array.isArray(value))
      invalid('ERR_INVALID_ARG_TYPE', 'The "options.' + name +
        '" property must be an instance of Array. Received ' + received(value));
  }
  if (options.execArgv) checkArray('execArgv', options.execArgv);
  let args = [];
  if (options.argv) {
    checkArray('argv', options.argv);
    args = Array.prototype.map.call(options.argv, String);
  }
  const evaluate = options.eval;
  let entryURL, file;
  if (evaluate && typeof filename !== 'string') {
    invalid('ERR_INVALID_ARG_VALUE',
      "The property 'options.eval' must be false when 'filename' is not a string. Received " +
      R.builtins.util.inspect(options.eval));
  }
  if (!evaluate) {
    if (typeof URL === 'function' && filename instanceof URL) {
      if (filename.protocol === 'data:') entryURL = filename.href;
      else file = R.builtins.url.fileURLToPath(filename);
    } else {
      if (typeof filename !== 'string')
        invalid('ERR_INVALID_ARG_TYPE', 'The "filename" argument must be of type string or an instance of URL. Received ' + received(filename));
      if (!path.isAbsolute(filename) && !/^\.\.?[\\/]/.test(filename)) {
        const prefix = /^(?:file:\/\/|data:)/.exec(filename)?.[0];
        const hint = prefix ? ' Wrap ' + prefix + ' URLs with `new URL`.' : '';
        invalid('ERR_WORKER_PATH', "The worker script or module filename must be an absolute path or a relative path starting with './' or '../'." + hint + ' Received ' + JSON.stringify(filename));
      }
      file = path.resolve(filename);
    }
  }
  let env, shared = false, inheritEnv = false;
  if (typeof options.env === 'object' && options.env !== null) {
    env = Object.fromEntries(Object.entries(options.env).map(([k, v]) => [k, stringValue(v)]));
  } else if (options.env == null) {
    inheritEnv = true;
    env = Object.fromEntries(Object.entries(process.env));
  } else if (options.env === SHARE_ENV) {
    shared = true;
  } else {
    invalid('ERR_INVALID_ARG_TYPE', 'The "options.env" property must be of type object or ' +
      'one of undefined, null, or worker_threads.SHARE_ENV. Received ' + received(options.env));
  }
  let name = 'WorkerThread';
  if (options.name) {
    const value = options.name;
    if (typeof value !== 'string') throw R.invalidArgType('options.name', 'string', value);
    // The thread name crosses a UTF-8 boundary independently of workerData.
    name = String.prototype.trim.call(options.name).toWellFormed();
  }
  const supplied = options.execArgv;
  const inherited = !Array.isArray(supplied);
  const limits = checkedLimits(options.resourceLimits);
  const trackUnmanagedFds = !!(options.trackUnmanagedFds ?? true);
  // Setting env or execArgv explicitly asks Node to re-parse NODE_OPTIONS.
  // Otherwise a later mutation of process.env is visible as ordinary data
  // but must not silently add new preloads to the worker.
  const nodeOptions = (shared || inheritEnv) && inherited
    ? startupOptions : ((shared ? process.env : env).NODE_OPTIONS || '');
  const rejectEnvironment = message => {
    if (message.startsWith('invalid value for NODE_OPTIONS')) message += '\n';
    throw coded(new Error('Initiated Worker with invalid NODE_OPTIONS env variable: ' + message),
                'ERR_WORKER_INVALID_EXEC_ARGV');
  };
  const flags = Array.from(Array.prototype.values.call(inherited ? R.workerStartFlags : supplied), String);
  const cli = [H.argv[0]];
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
    const parsed = R.environmentOptions(nodeOptions, rejectEnvironment,
      ((shared || inheritEnv) && inherited) || nodeOptions === process.env.NODE_OPTIONS);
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
  if (evaluate) {
    let stripTypes = true, inputType;
    for (const arg of [...environmentFlags, ...cli]) {
      if (/^--(?:no-)?(?:experimental-)?strip-types$/.test(arg)) stripTypes = !arg.startsWith('--no-');
      if (arg.startsWith('--input-type=')) inputType = arg.slice('--input-type='.length);
    }
    if (!stripTypes && inputType?.endsWith('-typescript')) cli.push('--input-type=commonjs');
    cli.push('-e', filename, '[worker eval]');
  } else if (entryURL) {
    // The ESM loader uses the original URL for import.meta and media type validation.
    cli.push('--');
  } else {
    cli.push(file);
  }
  return {
    argv: JSON.stringify([...cli, ...args]),
    startup: {
      env, shared, execArgv, entryURL, environment, nodeOptions, environmentFlags,
      invocation: inherited ? R.invocation : undefined,
      startupTitle: R.startupTitle, initialErrorLimit: R.initialErrorLimit,
      threadName: name,
      debugPort: process.debugPort ?? 9229,
      trackUnmanagedFds,
      resourceLimits: limits,
    },
  };
}

function rangeError(name, range, value) {
  const text = R.builtins.util.inspect(value, {
    numericSeparator: Number.isInteger(value) && Math.abs(value) > 2 ** 32,
  });
  return coded(new RangeError('The value of "' + name + '" is out of range. It must be ' +
    range + '. Received ' + text), 'ERR_OUT_OF_RANGE');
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
    if (!R.cpuCore.valid(value)) throw rangeError(property, '>= 0 && <= 9007199254740991', value);
    result[key] = value;
  }
  return result;
}

function cpuDelta(current, previous) {
  if (typeof current === 'number')
    throw Object.assign(new Error('Unable to read thread CPU usage'), { code: 'ERR_OPERATION_FAILED', errno: current });
  return R.cpuCore.delta(current.user, current.system, previous.user, previous.system);
}

function notRunning() {
  return coded(new Error('Worker instance not running'), 'ERR_WORKER_NOT_RUNNING');
}

// Validate all options synchronously, even after exit. The QuickJS runtime
// has no V8 snapshot or profiling backend for a live worker.
function profileOptions(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options))
    throw R.invalidArgType('options', 'object', options);
  return options;
}
function profileNumber(key, value, min, max, integer = false) {
  if (value === undefined) return;
  const name = 'options.' + key;
  if (typeof value !== 'number') throw R.invalidArgType(name, 'number', value);
  if (integer && !Number.isInteger(value)) throw rangeError(name, 'an integer', value);
  if (!(value >= min && value <= max)) throw rangeError(name, '>= ' + min + ' && <= ' + max, value);
}
function profileBoolean(key, value) {
  if (value !== undefined && typeof value !== 'boolean')
    throw R.invalidArgType('options.' + key, 'boolean', value);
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
// Stdio stays on the private endpoint even when the public parentPort is
// closed or moved. Each read side and each pending write can keep it alive.
class StdioChannel {
  #id;
  #referenced;
  #pending = 0;
  constructor(id, referenced) {
    this.#id = id;
    this.#referenced = referenced;
  }
  send(name, data) { return this.#id && H.workerSend(this.#id, [name, data], []); }
  ref(value) {
    this.#referenced = value;
    core.changeRef(this.#id, value || this.#pending > 0);
  }
  hold() { if (this.#id && ++this.#pending === 1) core.changeRef(this.#id, true); }
  release() { if (this.#id && --this.#pending === 0) core.changeRef(this.#id, this.#referenced); }
  close() { this.#id = 0; }
}
const receiveStdio = Symbol('receiveStdio');
const drainStdio = Symbol('kStdioWantsMoreDataCallback');
const cancelStdio = Symbol('cancelStdio');
class ReadableWorkerStdio extends stream.Readable {
  #channel;
  #name;
  #keepAlive;
  #reading = false;
  #pending = false;
  constructor(channel, name, keepAlive = true) {
    super();
    this.#channel = channel;
    this.#name = name;
    this.#keepAlive = keepAlive;
    this.on('end', () => this.#release());
  }
  #release() {
    if (this.#reading) this.#channel.release();
    this.#reading = false;
  }
  #acknowledge() {
    if (this.#pending) this.#channel.send('drain', this.#name);
    this.#pending = false;
  }
  _read() {
    if (this.#keepAlive && !this.#reading) {
      this.#reading = true;
      this.#channel.hold();
    }
    this.#acknowledge();
  }
  [receiveStdio](chunks) {
    if (this.destroyed) return;
    if (chunks === null) return this.push(null);
    this.#pending = true;
    for (const [chunk, encoding] of chunks) this.push(chunk, encoding);
  }
  [cancelStdio]() {
    this.#keepAlive = false;
    this.#release();
  }
  _destroy(error, done) {
    if (!this.readableEnded) this.#channel.send('cancel', this.#name);
    this.#release();
    done(error);
  }
}
class WritableWorkerStdio extends stream.Writable {
  #channel;
  #name;
  #pending;
  #canceled = false;
  constructor(channel, name) {
    super({ decodeStrings: false });
    this.#channel = channel;
    this.#name = name;
  }
  _writev(chunks, done) {
    // Only send the view's visible bytes. The stream owns the original
    // requests and callbacks until the reader asks for the next batch.
    const data = chunks.map(({ chunk, encoding }) =>
      [typeof chunk === 'string' ? chunk : new Uint8Array(chunk), encoding]);
    const sent = this.#channel.send(this.#name, data);
    if (process._exiting) return done();
    if (!sent) return;
    this.#pending = done;
    if (!this.#canceled) this.#channel.hold();
  }
  [drainStdio]() {
    const done = this.#pending;
    if (!done) return;
    this.#pending = undefined;
    const held = !this.#canceled;
    try { done(); }
    finally { if (held) this.#channel.release(); }
  }
  [cancelStdio]() {
    // A peer disappearing is not a successful read. Release the native
    // reference without synthesizing a drain event or a write completion.
    if (!this.#canceled && this.#pending) this.#channel.release();
    this.#canceled = true;
  }
  _final(done) {
    this.#channel.send(this.#name, null);
    done();
  }
  _destroy(error, done) {
    if (!this.writableFinished) this.#channel.send('cancel', this.#name);
    this[cancelStdio]();
    done(error);
  }
}
function forwardStdio(source, target) {
  // Workers share the same default destination. The forwarding listeners
  // belong to the runtime and are removed by unpipe at end of input.
  const limit = target._maxListeners;
  target.setMaxListeners(0);
  try { source.pipe(target, { end: false }); }
  finally { target._maxListeners = limit; }
}
const workerThreadsChannel = R.builtins.diagnostics_channel.channel('worker_threads');
// Internal parameters for dedicated workers must not cause observable
// property lookups on the options of a regular Worker.
const webWorkerStarts = new WeakMap();
const loaderStarts = new WeakMap();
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
  #stdio;
  #stdout;
  #stderr;
  #stdin = null;
  constructor(filename, options = {}) {
    super();
    const { argv, startup } = checkedOptions(filename, options);
    this.#threadName = startup.threadName;
    this.#limits = startup.resourceLimits;
    const { stdin, stdout, stderr } = options;
    // Worker startup consumes an array-like via the built-in array iterator.
    const transfer = options.transferList ? [...Array.prototype.values.call(options.transferList)] : [];
    startup.workerData = options.workerData;
    startup.hasStdin = !!options.stdin;
    let control;
    const lifecycle = R.createAsyncResource('WORKER', {
      hasRef() { return control === null ? undefined : !!control && core.hasRef(control); },
    });
    // The worker's lifetime, stdout and errors travel over a private
    // endpoint. Transferring an ordinary MessagePort for user data lets
    // either end close or unref it independently from that endpoint.
    const channel = new MessageChannel();
    this.#messages = channel.port1;
    const loader = loaderStarts.get(options);
    if (loader) {
      startup.loader = loader;
      startup.execArgv = R.workerStartFlags;
      startup.environmentFlags = [];
    }
    const web = webWorkerStarts.get(options);
    if (web) {
      startup.webWorker = web.entry;
      web.port = channel.port1;
      delete web.entry;
    }
    startup.parentPort = channel.port2;
    transfer.push(channel.port2);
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
      lifecycle.emitDestroy();
      throw error;
    }
    packet.commit();
    this.#stdio = new StdioChannel(this.#port, true);
    this.#stdout = new ReadableWorkerStdio(this.#stdio, 'stdout', !!stdout);
    this.#stderr = new ReadableWorkerStdio(this.#stdio, 'stderr', !!stderr);
    if (stdin) this.#stdin = new WritableWorkerStdio(this.#stdio, 'stdin');
    if (!stdout) forwardStdio(this.#stdout, process.stdout);
    if (!stderr) forwardStdio(this.#stderr, process.stderr);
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
        if (data[0] === 'stdout') this.#stdout[receiveStdio](data[1]);
        else if (data[0] === 'stderr') this.#stderr[receiveStdio](data[1]);
        else if (data[0] === 'drain') this.#stdin?.[drainStdio]();
        else if (data[0] === 'cancel') {
          if (data[1] === 'stdin') this.#stdin?.[cancelStdio]();
          if (data[1] === 'stdout') this.#stdout[cancelStdio]();
          if (data[1] === 'stderr') this.#stderr[cancelStdio]();
        }
      } else if (kind === 'cpu') {
        this.#finish('cpu', data);
      } else if (kind === 'oom') {
        const error = new Error('Worker terminated due to reaching memory limit: JS heap out of memory');
        error.code = 'ERR_WORKER_OUT_OF_MEMORY';
        this.emit('error', error);
      } else if (kind === 'error') {
        if (Object.hasOwn(data, 'failure')) this.emit('error', restoreWorkerFailure(unpack(data.failure, []).data));
        else if (Object.hasOwn(data, 'value')) this.emit('error', data.value);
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
        this.#stdio.close();
        if (!this.#stdout.readableEnded) this.#stdout.push(null);
        if (!this.#stderr.readableEnded) this.#stderr.push(null);
        this.#stdin?.[cancelStdio]();
        this.#messages.unref();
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
    if (!loader) process.nextTick(() => process.emit('worker', this));
    if (workerThreadsChannel.hasSubscribers) workerThreadsChannel.publish({ worker: this });
  }
  postMessage(...args) {
    if (this.#port) this.#messages.postMessage(...args);
  }
  terminate() {
    this.ref();
    if (!this.#port) return Promise.resolve();
    H.workerTerminate(this.#threadId);
    return new Promise(resolve => this.once('exit', resolve));
  }
  async [Symbol.asyncDispose]() { await this.terminate(); }
  ref() {
    if (!this.#port) return;
    this.#stdio.ref(true);
    this.#messages.ref();
  }
  unref() {
    if (!this.#port) return;
    this.#stdio.ref(false);
    this.#messages.unref();
  }
  get threadId() { return this.#threadId; }
  get threadName() { return this.#threadName; }
  get stdin() { return this.#stdin; }
  get stdout() { return this.#stdout; }
  get stderr() { return this.#stderr; }
  get resourceLimits() { return { ...this.#limits }; }
  getHeapSnapshot(options) {
    const { exposeInternals, exposeNumericValues } = profileOptions(options);
    profileBoolean('exposeInternals', exposeInternals);
    profileBoolean('exposeNumericValues', exposeNumericValues);
    if (!this.#port) return Promise.reject(notRunning());
    return R.unsupported('Worker.getHeapSnapshot');
  }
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
  startCpuProfile(options) {
    const { sampleInterval, maxBufferSize } = profileOptions(options);
    profileNumber('sampleInterval', sampleInterval, 0, 0x7fffffff / 1000);
    profileNumber('maxBufferSize', maxBufferSize, 1, 0xffffffff);
    if (!this.#port) return Promise.reject(notRunning());
    return R.unsupported('Worker.startCpuProfile');
  }
  startHeapProfile(options) {
    const { sampleInterval, stackDepth, forceGC, includeObjectsCollectedByMajorGC,
            includeObjectsCollectedByMinorGC } = profileOptions(options);
    profileNumber('sampleInterval', sampleInterval, 1, Number.MAX_SAFE_INTEGER, true);
    profileNumber('stackDepth', stackDepth, 0, 0x7fffffff, true);
    profileBoolean('forceGC', forceGC);
    profileBoolean('includeObjectsCollectedByMajorGC', includeObjectsCollectedByMajorGC);
    profileBoolean('includeObjectsCollectedByMinorGC', includeObjectsCollectedByMinorGC);
    if (!this.#port) return Promise.reject(notRunning());
    return R.unsupported('Worker.startHeapProfile');
  }
}

if (!isMainThread) {
  const [, id, data, ids] = H.workerState;
  delete H.workerState;
  const startup = unpack(data, ids).data;
  parentPort = startup.parentPort;
  workerData = startup.workerData;
  threadName = startup.threadName;
  assignEnvironmentData(startup.environment);
  resourceLimits = startup.resourceLimits;
  H.fsTrackDescriptors?.(startup.trackUnmanagedFds);
  R.workerExecArgv = startup.execArgv;
  R.loaderThread = startup.loader;
  R.webWorkerEntry = startup.webWorker;
  R.invocation = startup.invocation;
  R.startupTitle = startup.startupTitle;
  R.initialErrorLimit = startup.initialErrorLimit;
  R.workerEntryURL = startup.entryURL;
  startupOptions = startup.nodeOptions;
  R.workerEnvironmentFlags = startup.environmentFlags;
  environmentView = wrapEnvironment(startup.env, startup.shared);
  process.env = environmentView.proxy;
  process.debugPort = startup.debugPort;
  // A worker reports uncaught errors to its parent. The native engine's
  // process-level handler status is independent of the worker's exit code.
  const uncaught = R.uncaught;
  R.uncaught = (error, origin) => {
    let handled;
    try { handled = uncaught(error, origin); }
    catch (failed) {
      reportWorkerFailure(failed, 1);
      throw failed;
    }
    if (!handled) reportWorkerFailure(error, process.exitCode ?? 0);
    return handled;
  };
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
  let streams;
  function flushSync() {
    // The private endpoint cannot deliver another acknowledgement on exit.
    // Completing the in-flight batch submits any queued writes synchronously.
    streams.stdout[drainStdio]();
    streams.stderr[drainStdio]();
  }
  function workerStdio() {
    if (!streams) {
      const channel = new StdioChannel(id, false);
      streams = {
        stdin: new ReadableWorkerStdio(channel, 'stdin'),
        stdout: new WritableWorkerStdio(channel, 'stdout'),
        stderr: new WritableWorkerStdio(channel, 'stderr'),
      };
      process.on('exit', flushSync);
      const logger = new R.builtins.console.Console(streams.stdout, streams.stderr);
      for (const key of ['_stdoutErrorHandler', '_stderrErrorHandler'])
        R.builtins.console[key] = logger[key];
    }
    return streams;
  }
  function getStdin() { return workerStdio().stdin; }
  function getStdout() { return workerStdio().stdout; }
  function getStderr() { return workerStdio().stderr; }
  Object.defineProperties(process, {
    stdin: { get: getStdin, enumerable: true, configurable: true },
    stdout: { get: getStdout, enumerable: true, configurable: true },
    stderr: { get: getStderr, enumerable: true, configurable: true },
  });
  // Access through the global console must initialize stdio just like a
  // process getter, while still allowing a custom console destination.
  for (const name of ['stdout', 'stderr']) {
    let destination;
    Object.defineProperty(R.builtins.console, '_' + name, {
      get() { return destination || (destination = process[name]); },
      set(value) { destination = value; },
      configurable: true,
    });
  }
  if (!startup.hasStdin) getStdin().push(null);
  core.open(id, false, (kind, data) => {
    if (kind !== 'message') return;
    if (data[0] === 'stdin') getStdin()[receiveStdio](data[1]);
    else if (data[0] === 'drain') {
      if (data[1] === 'stdout') getStdout()[drainStdio]();
      else if (data[1] === 'stderr') getStderr()[drainStdio]();
    } else if (data[0] === 'cancel') {
      if (data[1] === 'stdin') getStdin()[cancelStdio]();
      if (data[1] === 'stdout') getStdout()[cancelStdio]();
      if (data[1] === 'stderr') getStderr()[cancelStdio]();
    }
  });
  core.start(id);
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
    close(callback = undefined) { host.close(this, callback); }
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
  post(port, value, transfer) {
    const { id } = ports.get(port);
    const sent = send(id, value, transfer, port);
    if (id) return sent;
  },
  ref(port, referenced) { setPortRef(ports.get(port), referenced); },
  hasRef(port) {
    const state = ports.get(port);
    if (handleId(state) || state.detachedRef !== undefined || state.notifying)
      return hasPortRef(state);
  },
  start(port) { core.start(ports.get(port).id); },
  close(port, callback) { closePort(ports.get(port), port, callback); },
};

function realmPort(realm, id) {
  const port = realm.create();
  const state = { id, realm };
  ports.set(port, state);
  state.untrack = R.trackHandle(port, 'MessagePort', () => hasPortRef(state));
  register(id, false, (kind, data, ids) => {
    if (kind === 'closing') return closePort(state);
    const event = new realm.Object();
    try {
      Object.assign(event, unpack(data[1], ids, realm));
    } catch (error) {
      event.data = error;
      port.onmessageerror?.(event);
      return;
    }
    state.delivering = true;
    try { port.onmessage?.(event); }
    finally { state.delivering = false; }
  }, R.createAsyncResource('MESSAGEPORT', port, { autoDestroy: true }),
  resource => closeWrapper(resource, port, state));
  core.changeRef(id, true);
  return port;
}

function movedPortReferenced(port) {
  return hasPortRef(ports.get(port));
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
  state.detachedRef = core.hasRef(id);
  H.workerPort(id, 4);
  core.changeRef(id, false);
  state.untrack.weaken(movedPortReferenced);
  new MovedHandle(port, detach(id));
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
  return coded(new Error(message), code);
}
async function postMessageToThread(target, value, transfer, timeout) {
  if (typeof transfer === 'number' && timeout === undefined) { timeout = transfer; transfer = []; }
  if (timeout !== undefined) {
    if (typeof timeout !== 'number') throw R.invalidArgType('timeout', 'number', timeout);
    if (!(timeout >= 0))
      throw coded(new RangeError('The value of "timeout" is out of range. It must be >= 0. Received ' +
        timeout), 'ERR_OUT_OF_RANGE');
  }
  if (target === threadId) throw deliveryError(4);
  if (!Number.isInteger(target) || target < 0 || target > 0xffffffff || !H.workerHasThread(target)) {
    // A worker transfers ownership on its first hop to the main thread.
    // If forwarding fails, use the disconnected-port path to dispose of it.
    // A main-thread sender has not touched its message at this point.
    if (!isMainThread) send(0, { destination: target, value, transferList: transfer }, transfer);
    if (timeout !== 0) return Promise.reject(deliveryError(1));
    // A zero-duration wait has already expired, even for a missing target.
    await Promise.resolve();
    throw deliveryError(3);
  }
  const packet = prepare(value, transferList(transfer));
  const pending = Promise.withResolvers();
  let timer;
  const sequence = core.request(status => {
    if (timer) clearTimeout(timer);
    pending.resolve(status);
  });
  function arm(ms) {
    // Atomics.waitAsync accepts durations larger than a single JS timer.
    const delay = Math.min(ms, 0x7fffffff);
    timer = setTimeout(() => {
      if (ms > delay) arm(ms - delay);
      else core.acknowledge(sequence, 3);
    }, delay);
  }
  try {
    if (H.workerPost(target, sequence, packet.data, packet.ids, packet.files)) {
      packet.commit();
      if (timeout === 0) core.acknowledge(sequence, 3);
      else if (Number.isFinite(timeout)) arm(timeout);
    } else {
      packet.rollback();
      core.acknowledge(sequence, timeout === 0 ? 3 : 1);
    }
  } catch (err) {
    packet.rollback();
    core.acknowledge(sequence, 1);
    throw err;
  }
  const status = await pending.promise;
  if (status) throw deliveryError(status);
}

const lockCore = R.lockCore;
const lockChannels = Object.fromEntries(['start', 'grant', 'miss', 'end'].map(name =>
  [name, R.builtins.diagnostics_channel.channel('locks.request.' + name)]));

class Lock {
  #name;
  #mode;
  constructor(key = undefined, name, mode) {
    if (key !== token) invalid('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
    this.#name = name;
    this.#mode = mode;
  }
  get name() { return this.#name; }
  get mode() { return this.#mode; }
}

function lockAbortError() {
  return new DOMException('The operation was aborted', 'AbortError');
}

// A grant runs in the context that made it possible. For a queued request
// this is the releasing callback's continuation, not the original caller.
// Settle the release promise before draining the next grant, so the caller's
// own continuation (including the end diagnostic) retains its async context.
function acquireLock(name, mode, ifAvailable, steal, callback) {
  // Node tracks the wait and the release separately. Both promises adopt
  // the result, but only a genuine Promise delays the native unlock.
  const waiting = Promise.withResolvers();
  waiting.promise.catch(() => {}); // Only the release is returned to the caller.
  return new Promise((resolve, reject) => {
    let settled = false, active = false;
    const id = lockCore.add(granted => {
      if (granted) invoke(true);
      else finish(true, lockAbortError());
    });
    function finish(failed, value) {
      if (settled) return;
      settled = true;
      if (active && H.workerUnlock(id) < 0) {
        failed = true;
        value = lockAbortError();
      }
      lockCore.remove(id);
      if (failed) reject(value);
      else resolve(value);
      lockCore.drain(H.workerLockEvent);
    }
    function invoke(granted) {
      try {
        const result = callback(granted);
        const pending = R.builtins.util.types.isPromise(result);
        if (pending)
          Promise.prototype.then.call(result, value => finish(false, value), error => finish(true, error));
        waiting.resolve(result);
        if (!pending) finish(false, result);
      } catch (error) {
        // Always return a held lock to the queue, even on a synchronous throw.
        waiting.reject(error);
        finish(true, error);
      }
    }
    try {
      const status = H.workerLock(name, id, mode === 'shared', ifAvailable, steal);
      active = status >= 0;
      if (status) invoke(status > 0);
      if (steal) lockCore.drain(H.workerLockEvent);
    } catch (error) {
      waiting.reject(error);
      finish(true, error);
    }
  });
}

class LockManager {
  constructor(key = undefined) {
    if (key !== token) invalid('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
  }
  async request(name, options, callback = undefined) {
    if (callback === undefined) {
      callback = options;
      options = undefined;
    }
    if (typeof name === 'symbol')
      invalid('ERR_INVALID_ARG_TYPE', 'Value is a Symbol and cannot be converted to a string.');
    name = String(name);
    if (typeof callback !== 'function')
      invalid('ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function. Received ' + received(callback));
    if (options == null || typeof options === 'function') options = Object.create(null);
    if (typeof options !== 'object')
      invalid('ERR_INVALID_ARG_TYPE', 'Value cannot be converted to a dictionary');

    // Web IDL dictionaries visit each member once in lexicographic order.
    const ifAvailable = !!options.ifAvailable;
    const selected = options.mode;
    if (typeof selected === 'symbol')
      invalid('ERR_INVALID_ARG_TYPE', 'mode is a Symbol and cannot be converted to a string.');
    const mode = selected === undefined ? 'exclusive' : String(selected);
    if (mode !== 'exclusive' && mode !== 'shared')
      invalid('ERR_INVALID_ARG_VALUE', "mode '" + mode + "' is not a valid enum value of type LockMode.");
    const signal = options.signal;
    if (signal !== undefined && (signal === null ||
        (typeof signal !== 'object' && typeof signal !== 'function')))
      invalid('ERR_INVALID_ARG_TYPE', 'signal is not an object.');
    const steal = !!options.steal;
    if (signal !== undefined && (typeof signal !== 'object' || !('aborted' in signal)))
      invalid('ERR_INVALID_ARG_TYPE',
        'The "options.signal" property must be an instance of AbortSignal. Received ' + received(signal));
    if (signal) {
      const check = signal.throwIfAborted;
      if (typeof check !== 'function') throw new TypeError('signal.throwIfAborted is not a function');
      Reflect.apply(check, signal, []);
    }
    const problem = lockCore.problem(name, mode === 'shared', ifAvailable, steal, !!signal);
    if (problem) throw new DOMException(problem, 'NotSupportedError');

    function run(granted) {
      (granted ? lockChannels.grant : lockChannels.miss).publish({ name, mode });
      return callback(granted ? new Lock(token, name, mode) : null);
    }
    function end(error) {
      lockChannels.end.publish({ name, mode, ifAvailable, steal, error });
    }
    lockChannels.start.publish({ name, mode });
    if (signal) {
      // An abort rejects the caller immediately. A queued request keeps its
      // position until granted, but never runs the user's callback on abort.
      return new Promise((resolve, reject) => {
        let started = false;
        function onAbort() {
          if (!started) reject(signal.reason || lockAbortError());
        }
        signal.addEventListener('abort', onAbort, { once: true });
        const released = acquireLock(name, mode, ifAvailable, steal, granted =>
          Promise.resolve().then(() => {
            if (signal.aborted) return;
            started = true;
            return run(granted);
          }));
        released.then(
          value => { end(); resolve(value); },
          error => { end(error); reject(error); },
        ).finally(() => signal.removeEventListener('abort', onAbort));
      });
    }
    try {
      const value = await acquireLock(name, mode, ifAvailable, steal, run);
      end();
      return value;
    } catch (error) {
      end(error);
      throw error;
    }
  }
  async query() {
    if (!(this instanceof LockManager)) throw new TypeError('Value of "this" must be of type LockManager');
    const result = { held: [], pending: [] };
    const entries = H.workerLocks();
    for (let i = 0; i < entries.length; i += 4) {
      const name = entries[i], mode = entries[i + 1] ? 'shared' : 'exclusive';
      const clientId = 'node-' + process.pid + '-' + entries[i + 3];
      (entries[i + 2] ? result.pending : result.held).push({ name, mode, clientId });
    }
    return Promise.resolve(result);
  }
}
const locks = new LockManager(token);

function getNavigatorPlatform(arch, platform) {
  switch (platform) {
    case 'darwin': return 'MacIntel';
    case 'win32': return 'Win32';
    case 'aix': return 'AIX';
    case 'linux':
      return 'Linux ' + (arch === 'x64' ? 'x86_64' : arch === 'ia32' ? 'i686' : arch);
    case 'freebsd':
    case 'openbsd':
      return (platform === 'freebsd' ? 'FreeBSD ' : 'OpenBSD ') +
        (arch === 'x64' ? 'amd64' : arch === 'ia32' ? 'i386' : arch);
    case 'sunos': return 'SunOS ' + (arch === 'ia32' ? 'i86pc' : arch);
    default: return platform[0].toUpperCase() + platform.slice(1) + ' ' + arch;
  }
}

// Navigator observes the runtime's original platform and locale providers
// even when user code replaces properties on the public modules.
const navigatorKey = Symbol('kInitialize');
const navigatorPlatform = getNavigatorPlatform(process.arch, process.platform);
const navigatorAgent = 'Node.js/' + process.versions.node.split('.')[0];
const { availableParallelism } = R.builtins.os;
const DateTimeFormat = globalThis.Intl?.DateTimeFormat;
const dateOptions = DateTimeFormat?.prototype.resolvedOptions;
class Navigator {
  #availableParallelism;
  #locks = locks;
  #languages = { locale: undefined, list: undefined };
  #platform = navigatorPlatform;
  #userAgent = navigatorAgent;
  constructor(key = undefined) {
    if (key !== navigatorKey) invalid('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
  }
  get hardwareConcurrency() { return this.#availableParallelism ??= availableParallelism(); }
  get locks() { return this.#locks; }
  get language() {
    return this.#languages.locale ??= dateOptions?.call(new DateTimeFormat()).locale || 'en-US';
  }
  get languages() { return this.#languages.list ??= Object.freeze([this.language]); }
  get userAgent() { return this.#userAgent; }
  get platform() { return this.#platform; }
}
for (const ctor of [Lock, LockManager, Navigator]) {
  const proto = ctor.prototype;
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name !== 'constructor') Object.defineProperty(proto, name, { enumerable: true });
  }
  if (ctor !== Navigator)
    Object.defineProperty(proto, Symbol.toStringTag, { value: ctor.name, configurable: true });
}
const navigator = new Navigator(navigatorKey);
R.internalNavigator = { getNavigatorPlatform, kInitialize: navigatorKey, navigator, Navigator };
R.installNavigator = () => Object.defineProperties(globalThis, {
  Navigator: { value: Navigator, writable: true, configurable: true },
  navigator: Object.getOwnPropertyDescriptor({ get navigator() { return navigator; } }, 'navigator'),
});

R.builtins.worker_threads = {
  isInternalThread: !!R.loaderThread, isMainThread, MessagePort, MessageChannel,
  markAsUncloneable: R.markAsUncloneable, markAsUntransferable: R.markAsUntransferable,
  isMarkedAsUntransferable: R.isMarkedAsUntransferable, moveMessagePortToContext,
  receiveMessageOnPort, resourceLimits, postMessageToThread, threadId, threadName, SHARE_ENV,
  Worker, parentPort: R.loaderThread ? null : parentPort, workerData: R.loaderThread ? null : workerData,
  BroadcastChannel, setEnvironmentData, getEnvironmentData, locks,
};
R.internalWorker = {
  ownsProcessState: isMainThread, isMainThread, isInternalThread: !!R.loaderThread, SHARE_ENV, resourceLimits,
  setEnvironmentData, getEnvironmentData, assignEnvironmentData, threadId, threadName, Worker,
};
for (const [key, value] of Object.entries({ MessagePort, MessageChannel, MessageEvent, BroadcastChannel })) {
  if (!(key in globalThis))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

// The ESM loader owns a separate private channel. Reading a reply must
// not pump the parent's event loop or deliver unrelated port messages.
R.createLoaderChannel = conditions => {
  const { port1, port2 } = new MessageChannel();
  const options = { eval: true, execArgv: [], transferList: [port2] };
  loaderStarts.set(options, {
    port: port2, conditions, preloads: R.loaderPreloads, noWarnings: !!R.noWarnings,
    preserveSymlinks: R.preserveSymlinks, preserveSymlinksMain: R.preserveSymlinksMain,
    packageMapPath: R.packageMapPath, importText: R.importText, sqliteEnabled: R.sqliteEnabled,
  });
  const thread = new Worker('', options);
  let failure;
  thread.on('error', error => { failure = error; });
  thread.unref();
  port1.unref();
  const id = handleId(ports.get(port1));
  return (message, transfer) => {
    if (failure) throw failure;
    port1.postMessage(message, transfer);
    const reply = H.workerRead(id, true);
    if (!reply) throw failure ?? coded(new Error('Module loader thread exited'), 'ERR_WORKER_NOT_RUNNING');
    return unpack(reply[2][1], reply[3]).data;
  };
};

// A dedicated Web Worker owns a normal Worker and its public MessagePort.
// The outside port remains usable for serialization after thread shutdown.
R.installWebWorker = () => {
  const ThreadWorker = Worker;
  const { defineEventHandler, initEventTarget } = R.internalEventTarget;
  const { URL, pathToFileURL, fileURLToPath } = R.builtins.url;
  const { Blob, resolveObjectURL } = R.builtins.buffer;
  const blobType = Object.getOwnPropertyDescriptor(Blob.prototype, 'type').get;
  const { ErrorEvent, TextDecoder } = globalThis;
  const { MIMEType } = R.builtins.util;
  const instances = new WeakMap();
  const create = Symbol('create');
  const construct = "Failed to construct 'Worker'";
  const required = ': 1 argument required, but only 0 present.';
  const expose = ctor => {
    const proto = ctor.prototype;
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key !== 'constructor') Object.defineProperty(proto, key, { enumerable: true });
    }
    Object.defineProperty(proto, Symbol.toStringTag, { value: ctor.name, configurable: true });
    Object.defineProperty(globalThis, ctor.name, { value: ctor, configurable: true, writable: true });
  };
  function string(value, context) {
    if (typeof value === 'symbol')
      invalid('ERR_INVALID_ARG_TYPE', context + ' is a Symbol and cannot be converted to a string.');
    return String(value);
  }
  function dictionary(value, context) {
    if (value != null && !objectLike(value))
      invalid('ERR_INVALID_ARG_TYPE', context + ' cannot be converted to a dictionary');
  }
  function option(value, name, type, choices) {
    if (value === undefined) return choices[0];
    const label = construct + ': ' + name + ' in Argument 2';
    const converted = string(value, label);
    if (!choices.includes(converted))
      invalid('ERR_INVALID_ARG_VALUE', label + " '" + converted + "' is not a valid enum value of type " + type + '.');
    return converted;
  }
  function transferSequence(value, method, context) {
    if (typeof method !== 'function')
      invalid('ERR_INVALID_ARG_TYPE', context + ' cannot be converted to sequence.');
    const iterator = Reflect.apply(method, value, []);
    const result = [];
    for (;;) {
      const step = iterator.next();
      if (!objectLike(step)) throw new TypeError('Iterator result is not an object');
      if (step.done) return result;
      const item = step.value;
      if (!objectLike(item))
        invalid('ERR_INVALID_ARG_TYPE', context + '[' + result.length + '] is not an object.');
      result.push(item);
    }
  }
  function post(port, target, args) {
    const prefix = "Failed to execute 'postMessage' on '" + target + "'";
    if (!args.length) invalid('ERR_MISSING_ARGS', prefix + required);
    const options = args[1];
    let list;
    if (options != null) {
      const context = prefix + ': Argument 2';
      dictionary(options, context);
      // Overload selection and sequence conversion share a single lookup.
      const method = options[Symbol.iterator];
      if (method != null) list = transferSequence(options, method, context);
      else {
        const transfer = options.transfer;
        if (transfer !== undefined) list = transferSequence(transfer,
          objectLike(transfer) && transfer[Symbol.iterator], prefix + ': transfer in Argument 2');
      }
    }
    port.postMessage(args[0], list);
  }
  function forward(port, target) {
    const message = data => target.dispatchEvent(new MessageEvent('message', {
      data, ports: port[receivingPorts],
    }));
    const failure = data => target.dispatchEvent(new MessageEvent('messageerror', { data }));
    port.on('message', message);
    port.on('messageerror', failure);
    return () => {
      port.off('message', message);
      port.off('messageerror', failure);
    };
  }
  const javascript = new Set([
    'text/javascript', 'application/javascript', 'text/ecmascript', 'application/ecmascript',
    'text/x-javascript', 'application/x-javascript', 'text/x-ecmascript', 'application/x-ecmascript',
    'text/jscript', 'text/livescript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2',
    'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5',
  ]);
  function parseURL(value, base) {
    const url = URL.parse(value, base);
    if (!url) throw new DOMException('Failed to parse URL: ' + value, 'SyntaxError');
    return url;
  }
  function embeddedSource(url, blob, entry) {
    if (url.protocol === 'blob:') {
      if (!blob || R.fileBackedBlob(blob)) return;
      // The registered Blob's stored type determines whether it is a
      // script. A later replacement of the public getter must not change it.
      const mime = Reflect.apply(blobType, blob, []);
      if (!(entry && !mime) && !javascript.has(MIMEType.parse(mime)?.essence)) return;
      return new TextDecoder().decode(R.blobBytes(blob));
    }
    if (url.protocol !== 'data:') return;
    const result = R.dataURLProcessor(url);
    if (result === 'failure' || !javascript.has(result.mimeType.essence)) return;
    return new TextDecoder().decode(result.body);
  }
  function state(self) {
    const record = instances.get(self);
    if (!record) invalid('ERR_INVALID_THIS', 'Value of "this" must be of type Worker');
    return record;
  }
  const WebWorker = class Worker extends EventTarget {
    constructor(scriptURL, options = {}) {
      if (!arguments.length) invalid('ERR_MISSING_ARGS', construct + required);
      super();
      const specifier = string(scriptURL, construct + ': Argument 1').toWellFormed();
      dictionary(options, construct + ': Argument 2');
      option(options?.credentials, 'credentials', 'RequestCredentials', ['same-origin', 'omit', 'include']);
      const value = options?.name;
      const name = value === undefined ? '' : string(value, construct + ': name in Argument 2');
      const type = option(options?.type, 'type', 'WorkerType', ['classic', 'module']);
      const url = parseURL(specifier, R.webWorkerEntry?.url ?? pathToFileURL(process.cwd() + path.sep).href);
      const entry = { url: url.href, type, name };
      const record = { entry };
      instances.set(this, record);
      const failed = (message, error) =>
        this.dispatchEvent(new ErrorEvent('error', { message, error, cancelable: true }));
      const file = url.protocol === 'file:';
      if (!file) {
        if (url.protocol !== 'blob:' && url.protocol !== 'data:')
          throw new DOMException('Worker scripts must be file:, data: or blob: URLs: ' + url.href, 'NotSupportedError');
        entry.source = embeddedSource(url, url.protocol === 'blob:' && resolveObjectURL(url.href), true);
        if (entry.source === undefined) {
          const { port1, port2 } = new MessageChannel();
          record.port = port1;
          port1.close();
          port2.close();
          setImmediate(() => failed('Failed to fetch the worker script: ' + url.href));
          return;
        }
      }
      const settings = { name, eval: !file };
      webWorkerStarts.set(settings, record);
      record.thread = new ThreadWorker(file ? url : '', settings);
      record.remove = forward(record.port, this);
      record.thread.on('error', error => failed(String(error?.message ?? error), error));
    }
    terminate() {
      const record = state(this);
      record.remove?.();
      record.port.close();
      record.thread?.terminate();
    }
    postMessage(message, options = undefined) { post(state(this).port, 'Worker', arguments); }
    [Symbol.for('nodejs.ref')]() { state(this).thread?.ref(); }
    [Symbol.for('nodejs.unref')]() { state(this).thread?.unref(); }
  };
  for (const type of ['error', 'message', 'messageerror']) defineEventHandler(WebWorker.prototype, type);
  expose(WebWorker);
  if (!R.webWorkerEntry) return;
  const { type, name } = R.webWorkerEntry;
  const url = new URL(R.webWorkerEntry.url);
  const crypto = globalThis.crypto;
  const performance = globalThis.performance;
  const locations = new WeakMap();
  function illegal() { invalid('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor'); }
  function check(actual, expected, name) {
    if (actual !== expected) invalid('ERR_INVALID_THIS', 'Value of "this" must be of type ' + name);
  }
  function replace(key, value) {
    Object.defineProperty(globalThis, key, { value, configurable: true, enumerable: true, writable: true });
  }
  class WorkerLocation {
    constructor(key = undefined) {
      if (key !== create) illegal();
      locations.set(this, url);
    }
    toString() { return locationValue(this, 'href'); }
  }
  function locationValue(self, key) {
    const value = locations.get(self);
    if (!value) invalid('ERR_INVALID_THIS', 'Value of "this" must be of type WorkerLocation');
    return value[key];
  }
  for (const field of ['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash']) {
    const descriptor = Object.getOwnPropertyDescriptor({
      get [field]() { return locationValue(this, field); },
    }, field);
    Object.defineProperty(WorkerLocation.prototype, field, descriptor);
  }
  const location = new WorkerLocation(create);
  class WorkerNavigator extends Navigator {
    constructor(key = undefined) {
      if (key !== create) illegal();
      super(navigatorKey);
    }
    get appVersion() { check(this, agent, 'WorkerNavigator'); return process.version.slice(1); }
    get locks() { return super.locks; }
    get appCodeName() { check(this, agent, 'WorkerNavigator'); return 'Mozilla'; }
    get appName() { check(this, agent, 'WorkerNavigator'); return 'Netscape'; }
    get product() { check(this, agent, 'WorkerNavigator'); return 'Gecko'; }
    get onLine() { check(this, agent, 'WorkerNavigator'); return true; }
  }
  const agent = new WorkerNavigator(create);
  class WorkerGlobalScope extends EventTarget {
    constructor() { illegal(); }
    get self() { check(this, globalThis, 'WorkerGlobalScope'); return this; }
    get location() { check(this, globalThis, 'WorkerGlobalScope'); return location; }
    get navigator() { check(this, globalThis, 'WorkerGlobalScope'); return agent; }
    importScripts(...args) {
      check(this, globalThis, 'WorkerGlobalScope');
      // Convert all arguments before parsing any URL, then capture all blob
      // entries before running the first (possibly mutating) script.
      const prefix = "Failed to execute 'importScripts' on 'WorkerGlobalScope': Argument ";
      const names = args.map((value, i) => string(value, prefix + (i + 1)).toWellFormed());
      if (type === 'module')
        invalid('ERR_INVALID_STATE', 'Invalid state: importScripts() cannot be used in a module worker');
      const entries = names.map(value => {
        const parsed = parseURL(value, url.href);
        return [parsed, parsed.protocol === 'blob:' && resolveObjectURL(parsed.href)];
      });
      for (const [parsed, blob] of entries) {
        let source;
        if (parsed.protocol === 'file:') {
          try { source = R.builtins.fs.readFileSync(parsed, 'utf8'); } catch {}
        } else source = embeddedSource(parsed, blob, false);
        if (source === undefined)
          throw new DOMException('Failed to load script: ' + parsed.href, 'NetworkError');
        H.eval(source, parsed.href, false);
      }
    }
  }
  for (const event of ['error', 'languagechange', 'offline', 'online', 'rejectionhandled', 'unhandledrejection'])
    defineEventHandler(WorkerGlobalScope.prototype, event);
  for (const key of ['crypto', 'performance']) {
    const descriptor = Object.getOwnPropertyDescriptor({
      get [key]() {
        check(this, globalThis, 'WorkerGlobalScope');
        return key === 'crypto' ? crypto : performance;
      },
      set [key](value) {
        check(this, globalThis, 'WorkerGlobalScope');
        replace(key, value);
      },
    }, key);
    if (key === 'crypto') delete descriptor.set;
    Object.defineProperty(WorkerGlobalScope.prototype, key, descriptor);
  }
  class DedicatedWorkerGlobalScope extends WorkerGlobalScope {
    get name() { check(this, globalThis, 'DedicatedWorkerGlobalScope'); return name; }
    set name(value) { check(this, globalThis, 'DedicatedWorkerGlobalScope'); replace('name', value); }
    postMessage(message, options = undefined) {
      check(this, globalThis, 'DedicatedWorkerGlobalScope');
      post(parentPort, 'DedicatedWorkerGlobalScope', arguments);
    }
    close() { check(this, globalThis, 'DedicatedWorkerGlobalScope'); process.exit(); }
  }
  for (const event of ['message', 'messageerror']) defineEventHandler(DedicatedWorkerGlobalScope.prototype, event);
  R.runWebWorker = runModule => {
    // Give this global its own prototype. Object.prototype is shared by
    // ordinary values in the realm and must stay untouched.
    const proto = Object.create(DedicatedWorkerGlobalScope.prototype);
    Object.defineProperty(proto, 'constructor', {
      value: DedicatedWorkerGlobalScope, configurable: true, writable: true,
    });
    Object.setPrototypeOf(globalThis, proto);
    initEventTarget(globalThis);
    forward(parentPort, globalThis);
    for (const key of ['navigator', 'Navigator', 'crypto', 'performance']) delete globalThis[key];
    for (const ctor of [WorkerLocation, WorkerNavigator, WorkerGlobalScope, DedicatedWorkerGlobalScope])
      expose(ctor);
    for (const key of ['postMessage', 'close', 'importScripts', 'addEventListener', 'removeEventListener', 'dispatchEvent']) {
      const bound = globalThis[key].bind(globalThis);
      Object.defineProperty(bound, 'name', { value: key, configurable: true });
      replace(key, bound);
    }
    const file = url.protocol === 'file:';
    let source = file ? R.builtins.fs.readFileSync(url, 'utf8') : R.webWorkerEntry.source;
    if (type === 'module') {
      if (file && R.stripTypes) {
        const filename = fileURLToPath(url);
        if (/\.[cm]?ts$/.test(filename)) source = R.typeScript.module(source, filename, url.href);
      }
      return runModule(url.href, source);
    }
    if (file) Object.defineProperty(globalThis, 'require', {
      value: R.builtins.module.createRequire(url), configurable: true, writable: true,
    });
    H.eval(source, url.href, false);
  };
};
