// Each realm gets fresh EventTargets and listeners. Only the serialized
// message graph and the native endpoint ownership cross the thread boundary.
const core = R.workerCore;
const { events: EventEmitter, path, stream } = R.builtins;
const token = Symbol('MessagePort');
const ports = new WeakMap();
const handlers = new WeakMap();
const broadcasts = new WeakMap();
const rawMessages = new WeakMap();
const SHARE_ENV = Symbol('nodejs.worker_threads.SHARE_ENV');
const threadId = H.threadId || 0;
const isMainThread = threadId === 0;
const errorKinds = { Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError };

function invalid(code, message) {
  throw Object.assign(new TypeError(message), { code });
}
function cloneError(message) {
  if (typeof DOMException === 'function') throw new DOMException(message, 'DataCloneError');
  throw Object.assign(new Error(message), { name: 'DataCloneError', code: 25 });
}
function received(x) {
  return x == null ? String(x)
    : typeof x === 'object' ? 'an instance of ' + (x.constructor?.name || 'Object')
    : 'type ' + typeof x + ' (' + (typeof x === 'string' ? "'" + x + "'" : String(x)) + ')';
}
function exception(name, message, stack) {
  const Kind = Object.hasOwn(errorKinds, name) ? errorKinds[name] : Error;
  const error = new Kind(message);
  if (name) error.name = name;
  if (typeof stack === 'string') error.stack = stack;
  return error;
}

// QuickJS maintains object identities and shared stores in its native writer.
// Encode collections and views that aren't part of that writer's format.
// User objects, including sparse arrays, are always separate from these tags.
function pack(value, markers) {
  const seen = new Map();
  function encode(v) {
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v)) return seen.get(v);
    if (v instanceof ArrayBuffer || v instanceof SharedArrayBuffer ||
        (ArrayBuffer.isView(v) && !(v instanceof DataView)) || v instanceof Date) return v;
    const out = [];
    seen.set(v, out);
    if (markers.has(v)) out.push('port', markers.get(v));
    else if (v instanceof DataView) out.push('view', v.buffer, v.byteOffset, v.byteLength);
    else if (v instanceof RegExp) out.push('regexp', v.source, v.flags);
    else if (v instanceof Map) out.push('map', [...v].map(([k, x]) => [encode(k), encode(x)]));
    else if (v instanceof Set) out.push('set', [...v].map(encode));
    else if (v instanceof File) out.push('file', R.blobBytes(v), v.type, v.name, v.lastModified);
    else if (v instanceof Blob) out.push('blob', R.blobBytes(v), v.type);
    else if (typeof DOMException === 'function' && v instanceof DOMException)
      out.push('dom', v.message, v.name);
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

function unpack(wire, ids) {
  const transferred = ids.map(id => new MessagePort(token, id));
  const seen = new Map();
  function decode(v) {
    if (!Array.isArray(v)) return v;
    if (seen.has(v)) return seen.get(v);
    let out;
    switch (v[0]) {
      case 'port': out = transferred[v[1]]; break;
      case 'view': out = new DataView(v[1], v[2], v[3]); break;
      case 'regexp': out = new RegExp(v[1], v[2]); break;
      case 'map':
        out = new Map();
        seen.set(v, out);
        for (const [k, x] of v[1]) out.set(decode(k), decode(x));
        break;
      case 'set':
        out = new Set();
        seen.set(v, out);
        for (const x of v[1]) out.add(decode(x));
        break;
      case 'file': out = new File([v[1]], v[3], { type: v[2], lastModified: v[4] }); break;
      case 'blob': out = new Blob([v[1]], { type: v[2] }); break;
      case 'dom': out = new DOMException(v[1], v[2]); break;
      case 'error':
        out = exception(v[1], v[2], v[3]);
        seen.set(v, out);
        if (v.length > 4) Object.defineProperty(out, 'cause',
          { value: decode(v[4]), writable: true, configurable: true });
        break;
      case 'boxed': out = Object(v[1]); break;
      case 'record':
        out = v[1] < 0 ? {} : new Array(v[1]);
        seen.set(v, out);
        for (const [k, x] of v[2]) Object.defineProperty(out, k,
          { value: decode(x), enumerable: true, writable: true, configurable: true });
        break;
      default: cloneError('Invalid worker message');
    }
    seen.set(v, out);
    return out;
  }
  return { data: decode(wire), ports: transferred };
}

function transferList(options) {
  if (options == null) return [];
  if (typeof options !== 'object')
    invalid('ERR_INVALID_ARG_TYPE', 'Optional transferList argument must be an iterable');
  if (typeof options[Symbol.iterator] === 'function') return options;
  const list = options.transfer;
  if (list === undefined) return [];
  if (list === null || typeof list[Symbol.iterator] !== 'function')
    invalid('ERR_INVALID_ARG_TYPE', 'Optional options.transfer argument must be an iterable');
  return list;
}

function prepare(value, list, source, local = false) {
  const aliases = new Map(), markers = new Map();
  const ids = [], buffers = [];
  for (const x of list) {
    const info = ports.get(x);
    if (!info) { buffers.push(x); continue; }
    if (x === source) cloneError('Transfer list contains source port');
    if (aliases.has(x)) cloneError('Transfer list contains duplicate MessagePort');
    if (!info.id) cloneError('MessagePort in transfer list is already detached');
    if (info.control || R.isMarkedAsUntransferable(x))
      cloneError('Cannot transfer object of unsupported type.');
    const marker = local ? new MessagePort(token, 0) : {};
    aliases.set(x, marker);
    markers.set(marker, ids.length);
    ids.push(info.id);
  }
  const copy = R.prepareClone(value, buffers, aliases);
  const data = local ? copy.value : pack(copy.value, markers);
  // A property getter in the input graph can close a port while cloning.
  let i = 0;
  for (const x of aliases.keys()) {
    if (ports.get(x).id !== ids[i++]) cloneError('MessagePort in transfer list is already detached');
  }
  return {
    data, ids,
    commit() {
      copy.commit();
      for (const [oldPort, marker] of aliases) {
        const info = ports.get(oldPort);
        if (local) {
          core.changeRef(info.id, false);
          H.workerPort(info.id, 4);
        }
        core.release(info.id, false);
        if (local) attach(marker, info.id);
        info.id = 0;
        setImmediate(() => oldPort.dispatchEvent(new Event('close')));
      }
    },
  };
}
R.isMessagePort = x => ports.has(x);
R.cloneWithPorts = (value, transfer) => {
  const pending = prepare(value, transfer, null, true);
  pending.commit();
  return pending.data;
};
function send(id, value, transfer, source) {
  const packet = prepare(value, transferList(transfer), source);
  const sent = H.workerSend(id, [0, packet.data], packet.ids);
  packet.commit();
  return sent;
}

function checkedPort(value, property) {
  if (!ports.has(value)) {
    throw new TypeError('MessageEvent constructor: Expected eventInitDict.' + property +
      ' ("' + JSON.stringify(value) + '") to be an instance of MessagePort.');
  }
  return value;
}
class MessageEvent extends Event {
  #data;
  #origin;
  #last;
  #source;
  #ports;
  constructor(type, init = {}) {
    super(type, init);
    const list = init?.ports === undefined ? [] : init.ports;
    if (typeof list?.[Symbol.iterator] !== 'function')
      throw new TypeError('MessageEvent constructor: eventInitDict.ports (' + list + ') is not iterable.');
    this.#ports = Object.freeze(Array.from(list, (item, i) => checkedPort(item, 'ports[' + i + ']')));
    this.#source = init?.source == null ? null : checkedPort(init.source, 'source');
    this.#data = init?.data ?? null;
    this.#origin = init?.origin === undefined ? '' : String(init.origin);
    this.#last = init?.lastEventId === undefined ? '' : String(init.lastEventId);
    rawMessages.set(this, init?.data);
  }
  get data() { return this.#data; }
  get origin() { return this.#origin; }
  get lastEventId() { return this.#last; }
  get source() { return this.#source; }
  get ports() { return this.#ports; }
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
  core.open(id, false, (kind, data, ids) => {
    if (kind === 'close') {
      state.id = 0;
      port.dispatchEvent(new Event('close'));
      return;
    }
    let message;
    try {
      message = unpack(data[1], ids);
    } catch (error) {
      port.dispatchEvent(new MessageEvent('messageerror', { data: error }));
      return;
    }
    port.dispatchEvent(new MessageEvent('message', message));
  });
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
    ? event => fn.call(port, event instanceof MessageEvent ? rawMessages.get(event) : event)
    : fn;
  EventTarget.prototype.addEventListener.call(port, name, wrapper, options);
  if (fn == null || options?.signal?.aborted) return;
  current.push({ fn, wrapper, capture });
  const state = ports.get(port);
  state.listeners.set(name, current);
  if (name === 'message') core.listening(state.id, true);
}

class MessagePort extends EventTarget {
  constructor(key, id, control) {
    super();
    if (key !== token) invalid('ERR_CONSTRUCT_CALL_INVALID', 'Constructor cannot be called');
    ports.set(this, { id: 0, listeners: new Map(), max: undefined });
    handlers.set(this, { message: null, messageerror: null });
    if (id) attach(this, id, control);
  }
  postMessage(value, transfer) {
    if (!arguments.length) invalid('ERR_MISSING_ARGS', 'Not enough arguments to MessagePort.postMessage');
    const { id } = ports.get(this);
    const sent = send(id, value, transfer, this);
    if (id) return sent;
  }
  start() { core.start(ports.get(this).id); }
  ref() { core.changeRef(ports.get(this).id, true); }
  unref() { core.changeRef(ports.get(this).id, false); }
  hasRef() { return core.hasRef(ports.get(this).id); }
  close(callback) {
    if (typeof callback === 'function') this.once('close', callback);
    const state = ports.get(this);
    if (!state.id) return;
    core.release(state.id, true);
    state.id = 0;
    setImmediate(() => this.dispatchEvent(new Event('close')));
  }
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
  get onmessage() { return handlers.get(this).message; }
  set onmessage(fn) { updateHandler(this, 'message', fn); }
  get onmessageerror() { return handlers.get(this).messageerror; }
  set onmessageerror(fn) { updateHandler(this, 'messageerror', fn); }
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
    this.dispatchEvent(new MessageEvent(name, { data }));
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
  get [Symbol.toStringTag]() { return 'MessagePort'; }
}
if (Symbol.dispose) MessagePort.prototype[Symbol.dispose] = MessagePort.prototype.close;

class MessageChannel {
  constructor() {
    const [a, b] = H.workerChannel();
    this.port1 = new MessagePort(token, a);
    this.port2 = new MessagePort(token, b);
  }
}
class BroadcastChannel extends EventTarget {
  #name;
  constructor(name) {
    super();
    if (!arguments.length) invalid('ERR_MISSING_ARGS', 'The "name" argument must be specified');
    this.#name = '' + name;
    const id = H.workerSubscribe(this.#name);
    broadcasts.set(this, { id });
    handlers.set(this, { message: null, messageerror: null });
    core.open(id, true, (kind, data, ids) => {
      let message;
      try { message = unpack(data[1], ids); }
      catch (err) {
        this.dispatchEvent(new MessageEvent('messageerror', { data: err }));
        return;
      }
      this.dispatchEvent(new MessageEvent('message', message));
    });
  }
  get name() { return this.#name; }
  get onmessage() { return handlers.get(this).message; }
  set onmessage(fn) { updateHandler(this, 'message', fn); }
  get onmessageerror() { return handlers.get(this).messageerror; }
  set onmessageerror(fn) { updateHandler(this, 'messageerror', fn); }
  get [Symbol.toStringTag]() { return 'BroadcastChannel'; }
  postMessage(value) {
    if (!arguments.length) invalid('ERR_MISSING_ARGS', 'The "message" argument must be specified');
    const state = broadcasts.get(this);
    if (!state) throw new DOMException('BroadcastChannel is closed.', 'InvalidStateError');
    const packet = prepare(value, []);
    H.workerBroadcast(state.id, [0, packet.data]);
    packet.commit();
  }
  close() {
    const state = broadcasts.get(this);
    if (state) {
      core.release(state.id, true);
      broadcasts.delete(this);
    }
  }
  ref() { core.changeRef(broadcasts.get(this)?.id || 0, true); return this; }
  unref() { core.changeRef(broadcasts.get(this)?.id || 0, false); return this; }
}

function receiveMessageOnPort(port) {
  const info = ports.get(port) || broadcasts.get(port);
  if (!info) invalid('ERR_INVALID_ARG_TYPE', 'The "port" argument must be a MessagePort instance');
  if (!info.id) return;
  const event = H.workerRead(info.id);
  if (event) return { message: unpack(event[2][1], event[3]).data };
}

let parentPort = null, workerData = null, threadName = '';
let environment = new Map(), resourceLimits = {};
function getEnvironmentData(key) { return environment.get(key); }
function setEnvironmentData(key, value) {
  if (value === undefined) environment.delete(key);
  else environment.set(key, value);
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
  if (options.env === SHARE_ENV) R.unsupported('Worker SHARE_ENV');
  if (options.env != null && typeof options.env !== 'object')
    invalid('ERR_INVALID_ARG_TYPE', 'The "options.env" property must be an object. Received ' + received(options.env));
  if (options.resourceLimits && Object.keys(options.resourceLimits).length)
    R.unsupported('Worker resourceLimits');
  const args = options.argv?.map(String) || [];
  const execArgv = options.execArgv || process.execArgv.slice();
  const cli = [process.execPath];
  if (options.execArgv) {
    for (const arg of options.execArgv) {
      if (!['--no-warnings', '--no-deprecation'].includes(arg))
        invalid('ERR_WORKER_INVALID_EXEC_ARGV', 'Initiated Worker with invalid execArgv flags: ' + arg);
      cli.push(arg);
    }
  }
  if (options.eval) {
    cli.push('-e', filename, '[worker eval]');
  } else if (typeof URL === 'function' && filename instanceof URL) {
    if (filename.protocol === 'data:') {
      const url = filename.href;
      const comma = url.indexOf(',');
      const content = decodeURIComponent(url.slice(comma + 1));
      const source = url.slice(0, comma).endsWith(';base64')
        ? Buffer.from(content, 'base64').toString() : content;
      cli.push('--input-type=module', '-e', source, '[worker eval]');
    } else cli.push(R.builtins.url.fileURLToPath(filename));
  } else {
    if (typeof filename !== 'string')
      invalid('ERR_INVALID_ARG_TYPE', 'The "filename" argument must be of type string or an instance of URL. Received ' + received(filename));
    if (!path.isAbsolute(filename) && !/^\.\.?\//.test(filename))
      invalid('ERR_WORKER_PATH', "The worker script or module filename must be an absolute path or a relative path starting with './' or '../'. Received " + JSON.stringify(filename));
    cli.push(path.resolve(filename));
  }
  const env = Object.fromEntries(Object.entries(options.env ?? process.env).map(([k, v]) => [k, String(v)]));
  return {
    argv: JSON.stringify([...cli, ...args]),
    startup: {
      env, execArgv, environment, workerData: options.workerData,
      threadName: options.name?.trim() || 'WorkerThread',
      resourceLimits: { stackSizeMb: 4 },
    },
  };
}

class Worker extends EventEmitter {
  #threadId;
  #threadName;
  #port;
  #limits;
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
    const packet = prepare(startup, transfer);
    [this.#threadId, this.#port] = H.workerSpawn(argv, packet.data, packet.ids);
    packet.commit();
    if (!options.stdout) this.#stdout.on('data', data => process.stdout.write(data));
    if (!options.stderr) this.#stderr.on('data', data => process.stderr.write(data));
    core.open(this.#port, true, (kind, data, ids) => {
      if (kind === 'message') {
        if (data[0] === 1 || data[0] === 2) {
          const output = data[0] === 1 ? this.#stdout : this.#stderr;
          output.push(Buffer.from(data[1]));
          return;
        }
        let message;
        try { message = unpack(data[1], ids); }
        catch (error) { this.emit('messageerror', error); return; }
        this.emit('message', message.data);
      } else if (kind === 'error') {
        const error = exception(data.name, data.message, data.stack);
        if (data.code !== undefined) error.code = data.code;
        this.emit('error', error);
      } else if (kind === 'exit') {
        this.#threadId = -1;
        this.#port = 0;
        this.#threadName = null;
        this.#limits = {};
        this.#stdout.push(null);
        this.#stderr.push(null);
        this.#stdin?.destroy();
        this.emit('exit', data);
      } else if (kind === 'online') this.emit('online');
    });
  }
  get threadId() { return this.#threadId; }
  get threadName() { return this.#threadName; }
  get resourceLimits() { return { ...this.#limits }; }
  get stdout() { return this.#stdout; }
  get stderr() { return this.#stderr; }
  get stdin() { return this.#stdin; }
  postMessage(value, transfer) {
    if (this.#port) send(this.#port, value, transfer, this);
  }
  ref() { core.changeRef(this.#port, true); }
  unref() { core.changeRef(this.#port, false); }
  terminate() {
    if (!this.#port) return Promise.resolve();
    this.ref();
    H.workerTerminate(this.#threadId);
    return new Promise(resolve => this.once('exit', resolve));
  }
  getHeapSnapshot() { return R.unsupported('Worker.getHeapSnapshot'); }
  getHeapStatistics() { return R.unsupported('Worker.getHeapStatistics'); }
  cpuUsage() { return R.unsupported('Worker.cpuUsage'); }
  startCpuProfile() { return R.unsupported('Worker.startCpuProfile'); }
  startHeapProfile() { return R.unsupported('Worker.startHeapProfile'); }
}
if (Symbol.asyncDispose) Worker.prototype[Symbol.asyncDispose] = async function() { await this.terminate(); };

if (!isMainThread) {
  const [, id, data, ids] = H.workerState;
  delete H.workerState;
  const startup = unpack(data, ids).data;
  parentPort = new MessagePort(token, id, true);
  workerData = startup.workerData;
  threadName = startup.threadName;
  environment = startup.environment;
  resourceLimits = startup.resourceLimits;
  R.workerExecArgv = startup.execArgv;
  process.env = startup.env;
  process.chdir = () => {
    throw Object.assign(new Error('process.chdir() is not supported in workers'),
                        { code: 'ERR_WORKER_UNSUPPORTED_OPERATION' });
  };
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
  // QuickJS interrupt hooks run between JS instructions. Bound native waits
  // too, so a worker blocked in Atomics.wait can honor terminate().
  const wait = Atomics.wait;
  Atomics.wait = function waitInterruptible(array, index, value, timeout) {
    let remaining = +timeout;
    if (Number.isNaN(remaining)) remaining = Infinity;
    const deadline = H.now() + Math.max(remaining, 0);
    do {
      const result = wait(array, index, value, Math.min(remaining, 32));
      if (result !== 'timed-out') return result;
      if (H.workerCancelled()) return H.exit(1);
      remaining = deadline - H.now();
    } while (remaining > 0);
    return 'timed-out';
  };
}

function poll() {
  const event = H.workerPoll();
  if (!event) return;
  if (event[0] === 'terminate') return H.exit(1);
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

function moveMessagePortToContext() { return R.unsupported('moveMessagePortToContext'); }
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
      if (!H.workerPost(target, sequence, packet.data, packet.ids)) {
        core.acknowledge(sequence, 1);
        return;
      }
      packet.commit();
      if (timeout !== undefined)
        timer = setTimeout(() => core.acknowledge(sequence, 3), timeout);
    } catch (err) {
      reject(err);
      core.acknowledge(sequence, 1);
    }
  });
}

R.builtins.worker_threads = {
  isInternalThread: false, isMainThread, MessagePort, MessageChannel,
  markAsUncloneable: R.markAsUncloneable, markAsUntransferable: R.markAsUntransferable,
  isMarkedAsUntransferable: R.isMarkedAsUntransferable, moveMessagePortToContext,
  receiveMessageOnPort, resourceLimits, postMessageToThread, threadId, threadName, SHARE_ENV,
  Worker, parentPort, workerData, BroadcastChannel, setEnvironmentData, getEnvironmentData,
};
for (const [key, value] of Object.entries({ MessagePort, MessageChannel, MessageEvent, BroadcastChannel })) {
  if (!(key in globalThis))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}
