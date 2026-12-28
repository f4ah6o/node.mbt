// The wire parser and graph traversal live in src/serialization. Neither API
// accepts a QuickJS object image. Only the public host hooks may supply objects.
const core = R.serialization;
const { Buffer } = R.builtins.buffer;
const { objectKind, viewFlags } = H;
const { read: readString } = R.bytes;
const wireError = () => new Error('Unable to deserialize cloned data.');
const viewKinds = [
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array,
  Uint32Array, Float32Array, Float64Array, DataView, Buffer, BigInt64Array,
  BigUint64Array, globalThis.Float16Array
];
const viewTags = 'bBCwWdDfF? qQh';
const regexBits = ['g', 'i', 'm', 'y', 'u', 's', '', 'd', 'v'];
const errorTypes = { Error, TypeError, RangeError, URIError, EvalError, ReferenceError, SyntaxError };
const rejected = new Set([
  'WeakMap', 'WeakSet', 'Map Iterator', 'Set Iterator', 'Promise', 'Symbol',
  'Arguments', 'Module', 'Generator', 'AsyncGenerator', 'Proxy', 'WeakRef', 'FinalizationRegistry'
]);
const getAccessors = proto => Object.getOwnPropertyDescriptors(proto);
const typed = getAccessors(Object.getPrototypeOf(Uint8Array.prototype));
const data = getAccessors(DataView.prototype);
function bytesOf(view, name) {
  if (!ArrayBuffer.isView(view)) invalid(name + ' must be a TypedArray or a DataView');
  const access = objectKind(view) === 'DataView' ? data : typed;
  return new Uint8Array(access.buffer.get.call(view), access.byteOffset.get.call(view),
    access.byteLength.get.call(view));
}
function invalid(message) {
  throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_TYPE' });
}
function viewIndex(view) {
  const name = objectKind(view);
  return viewKinds.findIndex(Ctor => Ctor?.name === name);
}

class WriteState {
  constructor(owner) {
    this.owner = owner;
    this.writer = core.writer();
    this.ids = new Map();
    this.transfer = new Map();
    this.hostViews = false;
  }
  reject(description) {
    throw this.owner._getDataCloneError(description + ' could not be cloned.');
  }
  kind(value) {
    if (value === null) return 'null';
    const type = typeof value;
    if (type === 'function' || type === 'symbol') this.reject(String(value));
    if (type !== 'object') return type;
    // Temporal values have internal slots and no V8 wire representation.
    // Do not silently encode them as empty plain records.
    if (R.isTemporal?.(value)) this.reject(Object.prototype.toString.call(value));
    const name = objectKind(value);
    if (ArrayBuffer.isView(value)) {
      if (viewFlags(value) < 0) this.reject('[object ' + name + ']');
      return this.hostViews ? 'Host' : 'View';
    }
    if (rejected.has(name)) {
      if (name === 'Proxy') this.reject(Array.isArray(value) ? '[object Array]' : '#<Object>');
      this.reject('#<' + name + '>');
    }
    if (typeof WeakRef === 'function' && value instanceof WeakRef) this.reject('#<WeakRef>');
    if (typeof FinalizationRegistry === 'function' && value instanceof FinalizationRegistry)
      this.reject('#<FinalizationRegistry>');
    if (R.isX509Certificate?.(value) || R.isJSStream?.(value)) return 'Host';
    return name;
  }
  regexpFlags(value) {
    let bits = 0;
    for (const flag of value.flags) {
      const index = regexBits.indexOf(flag);
      if (index < 0) this.reject(String(value));
      bits |= 1 << index;
    }
    return bits;
  }
  viewInfo(value) {
    const flags = viewFlags(value);
    const type = viewIndex(value);
    if (flags < 0 || type < 0) this.reject('[object ' + objectKind(value) + ']');
    const bytes = bytesOf(value, 'view');
    return [viewTags.charCodeAt(type), bytes.byteOffset, (flags & 1) ? 0 : bytes.byteLength, flags];
  }
  viewBuffer(value) { return bytesOf(value, 'view').buffer; }
  sharedId(buffer) {
    const callback = this.owner._getSharedArrayBufferId;
    if (typeof callback !== 'function') this.reject('#<SharedArrayBuffer>');
    return callback.call(this.owner, buffer) >>> 0;
  }
  bufferBytes(value) {
    if (value.detached) throw this.owner._getDataCloneError('An ArrayBuffer is detached and could not be cloned.');
    return new Uint8Array(value);
  }
  writeHost(value) {
    const callback = this.owner._writeHostObject;
    if (typeof callback !== 'function') this.reject('[object ' + objectKind(value) + ']');
    callback.call(this.owner, value);
  }
}

class Serializer {
  #state;
  constructor() { this.#state = new WriteState(this); }
  writeHeader() { core.writeHeader(this.#state.writer); }
  writeValue(value) {
    core.writeValue(this.#state.writer, this.#state, value);
    return true;
  }
  releaseBuffer() {
    const bytes = core.release(this.#state.writer);
    const output = Buffer.alloc(bytes.length);
    output.set(bytes);
    return output;
  }
  transferArrayBuffer(id, buffer) {
    id >>>= 0;
    if (objectKind(buffer) !== 'ArrayBuffer') invalid('arrayBuffer must be an ArrayBuffer');
    this.#state.transfer.set(buffer, id);
  }
  writeUint32(value) { core.writeUint(this.#state.writer, value >>> 0); }
  writeUint64(hi, lo) { core.writeWide(this.#state.writer, hi >>> 0, lo >>> 0); }
  writeDouble(number) { core.writeDouble(this.#state.writer, +number); }
  writeRawBytes(view) { core.writeRaw(this.#state.writer, bytesOf(view, 'source')); }
  _setTreatArrayBufferViewsAsHostObjects(value) { this.#state.hostViews = !!value; }
}

class ReadState {
  constructor(owner, bytes) {
    this.owner = owner;
    this.reader = core.reader(bytes);
    this.transfer = new Map();
    this.refs = [];
    this.readString = readString;
  }
  bigint(bytes, negative) {
    if (bytes.length === 0) return 0n;
    const magnitude = BigInt('0x' + readString(bytes.slice().reverse(), 'hex'));
    return negative ? -magnitude : magnitude;
  }
  regexp(source, bits) {
    if (bits & ~0x1bf) throw wireError();
    const flags = regexBits.filter((_, i) => bits & (1 << i)).join('');
    try { return new RegExp(source, flags); }
    catch { throw wireError(); }
  }
  error(name) {
    const error = new errorTypes[name]();
    delete error.stack;
    return error;
  }
  readTransfer(id) {
    const result = this.transfer.get(id);
    if (result === undefined) throw wireError();
    return result;
  }
  isArrayBuffer(x) {
    const kind = objectKind(x);
    return kind === 'ArrayBuffer' || kind === 'SharedArrayBuffer';
  }
  buffer(bytes, max) {
    const result = max === -1 ? new ArrayBuffer(bytes.length)
      : new ArrayBuffer(bytes.length, { maxByteLength: max });
    new Uint8Array(result).set(bytes);
    return result;
  }
  view(buffer, tag, offset, size, flags) {
    if (tag > 255 || (flags & ~3) || tag === 32) throw wireError();
    const Ctor = viewKinds[viewTags.indexOf(String.fromCharCode(tag))];
    if (!Ctor || offset > buffer.byteLength || size > buffer.byteLength - offset) throw wireError();
    if (!!buffer.resizable !== !!(flags & 2) || ((flags & 1) && !(buffer.resizable || buffer.growable)))
      throw wireError();
    const unit = Ctor.BYTES_PER_ELEMENT || 1;
    if ((offset % unit) || (size % unit)) throw wireError();
    return new Ctor(buffer, offset, (flags & 1) ? undefined : size / unit);
  }
  readHost() {
    const callback = this.owner._readHostObject;
    if (typeof callback !== 'function') throw wireError();
    const id = this.refs.length;
    this.refs.push(undefined);
    const x = callback.call(this.owner);
    if (x === null || (typeof x !== 'object' && typeof x !== 'function'))
      throw new TypeError('readHostObject must return an object');
    this.refs[id] = x;
    return x;
  }
}

class Deserializer {
  #state;
  constructor(buffer) {
    this.#state = new ReadState(this, bytesOf(buffer, 'buffer'));
    this.buffer = buffer;
  }
  readHeader() { return core.readHeader(this.#state.reader); }
  readValue() { return core.readValue(this.#state.reader, this.#state); }
  getWireFormatVersion() { return core.version(this.#state.reader); }
  transferArrayBuffer(id, buffer) {
    id >>>= 0;
    if (!this.#state.isArrayBuffer(buffer))
      invalid('arrayBuffer must be an ArrayBuffer or SharedArrayBuffer');
    this.#state.transfer.set(id, buffer);
  }
  readUint32() { return core.readUint(this.#state.reader) >>> 0; }
  readUint64() { return core.readWide(this.#state.reader); }
  readDouble() { return core.readDouble(this.#state.reader); }
  _readRawBytes(length) {
    const n = length >>> 0;
    if (n > 0x7fffffff) throw new Error('ReadRawBytes() failed');
    return core.readRaw(this.#state.reader, n);
  }
  readRawBytes(length) {
    const n = length >>> 0;
    const offset = this._readRawBytes(n);
    return Buffer.from(this.buffer.buffer, this.buffer.byteOffset + offset, n);
  }
}
for (const Ctor of [Serializer, Deserializer]) {
  for (const key of Object.getOwnPropertyNames(Ctor.prototype)) {
    if (key === 'constructor' || key === '_getDataCloneError') continue;
    Object.defineProperty(Ctor.prototype, key, { enumerable: true });
    if (key !== 'readRawBytes') Object.defineProperty(Ctor.prototype[key], 'length', { value: 0 });
  }
}

// The two native Node constructors attach a code to bare calls. Keep class
// semantics for subclasses and normal construction, including private state.
function requireNew(Ctor) {
  const wrapped = new Proxy(Ctor, {
    apply() {
      throw Object.assign(new TypeError("Class constructor " + Ctor.name + " cannot be invoked without 'new'"),
        { code: 'ERR_CONSTRUCT_CALL_REQUIRED' });
    }
  });
  const prototype = Ctor.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
  delete prototype.constructor;
  Object.defineProperty(prototype, 'constructor', { ...descriptor, value: wrapped });
  return wrapped;
}
Serializer = requireNew(Serializer);
Deserializer = requireNew(Deserializer);
Serializer.prototype._getDataCloneError = Error;
const readBytes = Object.getOwnPropertyDescriptor(Deserializer.prototype, 'readRawBytes');
delete Deserializer.prototype.readRawBytes;
Object.defineProperty(Deserializer.prototype, 'readRawBytes', readBytes);

class DefaultSerializer extends Serializer {
  constructor() {
    super();
    this._setTreatArrayBufferViewsAsHostObjects(true);
  }
  _writeHostObject(value) {
    if (R.isX509Certificate?.(value)) {
      const snapshot = R.snapshotX509(value);
      this.writeUint32(14);
      this.writeUint32(snapshot.length);
      for (const item of snapshot) {
        this.writeUint32(item.byteLength);
        this.writeRawBytes(item);
      }
      return;
    }
    const type = value.constructor === Buffer ? 10 : viewIndex(value);
    if (type < 0) throw this._getDataCloneError('Unserializable host object: ' + R.builtins.util.inspect(value));
    const bytes = bytesOf(value, 'view');
    this.writeUint32(type);
    this.writeUint32(bytes.length);
    this.writeRawBytes(bytes);
  }
}

class DefaultDeserializer extends Deserializer {
  _readHostObject() {
    const type = this.readUint32();
    if (type === 14) {
      if (!R.restoreX509) return R.unsupported('v8.deserialize(X509Certificate)');
      const count = this.readUint32();
      if (count === 0 || count > this.buffer.byteLength) throw wireError();
      const snapshot = [];
      for (let i = 0; i < count; ++i) snapshot.push(this.readRawBytes(this.readUint32()));
      return R.restoreX509(snapshot);
    }
    const Ctor = viewKinds[type];
    if (!Ctor) throw wireError();
    const length = this.readUint32();
    const bytes = this.readRawBytes(length);
    if (type === 10) return bytes;
    const unit = Ctor.BYTES_PER_ELEMENT || 1;
    if (length % unit) throw wireError();
    // Share aligned storage with the incoming Buffer. Misaligned typed views
    // need a copy because their constructor rejects unaligned offsets.
    if (bytes.byteOffset % unit) return new Ctor(Uint8Array.from(bytes).buffer);
    return new Ctor(bytes.buffer, bytes.byteOffset, length / unit);
  }
}

// The advanced child_process channel prefixes each host object with a subtype
// in addition to the regular serialization tags. Framing belongs to lib/ipc.
class IPCSerializer extends DefaultSerializer {
  _writeHostObject(value) {
    if (ArrayBuffer.isView(value)) {
      this.writeUint32(0);
      return super._writeHostObject(value);
    }
    this.writeUint32(1);
    this.writeValue(Object.fromEntries(Object.getOwnPropertyNames(value).map(key => [key, value[key]])));
  }
}
class IPCDeserializer extends DefaultDeserializer {
  _readHostObject() {
    switch (this.readUint32()) {
      case 0: return super._readHostObject();
      case 1: return this.readValue();
      default: throw wireError();
    }
  }
}
function encode(writer, value) {
  writer.writeHeader();
  writer.writeValue(value);
  return writer.releaseBuffer();
}
function decode(reader) {
  reader.readHeader();
  return reader.readValue();
}
function serialize(value) { return encode(new DefaultSerializer(), value); }
function deserialize(buffer) { return decode(new DefaultDeserializer(buffer)); }
Object.assign(R.builtins.v8, {
  Serializer, Deserializer, DefaultSerializer, DefaultDeserializer, serialize, deserialize
});
R.serializeIPC = value => encode(new IPCSerializer(), value);
R.deserializeIPC = buffer => decode(new IPCDeserializer(buffer));
