// Private Node-API operations. Never hand the bridge or the C callback's
// handle token to application code. JS wrappers supply ordinary prototype,
// constructor, and property semantics even across nested calls into JS.
const { path, url } = R.builtins;
const { defineProperty, getOwnPropertyDescriptor, getPrototypeOf, hasOwn } = Object;
const { apply, ownKeys } = Reflect;
const { isView } = ArrayBuffer;
const bufferFrom = Buffer.from.bind(Buffer);
const allocBuffer = Buffer.allocUnsafeSlow.bind(Buffer);
const wrap = new WeakMap(), tags = new WeakMap(), finalizers = new WeakMap();
const mapGet = Function.call.bind(WeakMap.prototype.get);
const mapSet = Function.call.bind(WeakMap.prototype.set);
const mapDelete = Function.call.bind(WeakMap.prototype.delete);
const ref = WeakRef;
const typedArrays = [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
                     Int32Array, Uint32Array, Float32Array, Float64Array,
                     BigInt64Array, BigUint64Array, Float16Array];
const kinds = Object.create(null);
typedArrays.forEach((Ctor, i) => { kinds[Ctor.name] = i; });
const array = ArrayBuffer, dataView = DataView;
const getter = (proto, name) => Function.call.bind(getOwnPropertyDescriptor(proto, name).get);
const detached = getter(array.prototype, 'detached');
const typed = getPrototypeOf(Uint8Array.prototype);
const typedBuffer = getter(typed, 'buffer'), typedOffset = getter(typed, 'byteOffset');
const typedSize = getter(typed, 'byteLength'), typedLength = getter(typed, 'length');
const dataBuffer = getter(dataView.prototype, 'buffer'), dataOffset = getter(dataView.prototype, 'byteOffset');
const dataSize = getter(dataView.prototype, 'byteLength');
const isArrayBuffer = value => H.objectKind(value) === 'ArrayBuffer';
const isDetached = value => isArrayBuffer(value) && detached(value);
const isDataView = value => H.objectKind(value) === 'DataView';
const errors = [Error, TypeError, RangeError, SyntaxError];
const codecs = ['latin1', 'utf8', 'utf16le'];
const primitives = Object;
const date = Date;
const dateValue = Function.call.bind(date.prototype.getTime);
const string = String;
const stringOf = value => {
  if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
  return string(value);
};
const objectOf = value => {
  if (value == null) throw new TypeError('Cannot convert undefined or null to object');
  return primitives(value);
};

function names(value, mode, filter, conversion) {
  const result = [], seen = new Set();
  for (let target = objectOf(value); target; target = mode ? null : getPrototypeOf(target)) {
    for (const key of ownKeys(target)) {
      if (seen.has(key)) continue;
      seen.add(key);
      const symbol = typeof key === 'symbol';
      if (filter & (symbol ? 16 : 8)) continue;
      const desc = getOwnPropertyDescriptor(target, key);
      if (!desc || ((filter & 1) && !desc.writable) || ((filter & 2) && !desc.enumerable) ||
          ((filter & 4) && !desc.configurable)) continue;
      const index = !symbol && !conversion && +key >>> 0;
      result.push(index !== false && index < 0xffffffff && string(index) === key ? index : key);
    }
  }
  return result;
}

const bridge = {
  wordsToBigInt(buffer, negative) {
    const words = new BigUint64Array(buffer);
    let value = 0n;
    for (let i = words.length - 1; i >= 0; --i) value = (value << 64n) + words[i];
    return negative ? -value : value;
  },
  bigIntToWords(value) {
    const words = [value < 0n ? 1n : 0n];
    if (value < 0n) value = -value;
    while (value) {
      words.push(value & 0xffffffffffffffffn);
      value >>= 64n;
    }
    return new BigUint64Array(words).buffer;
  },
  stringFromBytes(buffer, kind) { return bufferFrom(buffer).toString(codecs[kind]); },
  stringToBytes(text, kind) { return new Uint8Array(bufferFrom(text, codecs[kind])).buffer; },
  bool: Boolean, number: value => +value, string: stringOf, object: objectOf,
  symbol: Symbol, symbolFor: Symbol.for,
  date: time => new date(time),
  isDate: x => H.objectKind(x) === 'Date',
  dateValue: x => H.objectKind(x) === 'Date' ? dateValue(x) : undefined,
  error(kind, code, message) {
    const error = new errors[kind](message);
    if (code !== undefined) error.code = code;
    return error;
  },
  callback(thunk, name = '') {
    const wrapper = function(...args) {
      return thunk(this == null ? globalThis : primitives(this), new.target, args);
    };
    defineProperty(wrapper, 'name', {
      value: typeof name === 'symbol' ? '[' + (name.description ?? '') + ']' : name,
      configurable: true,
    });
    return wrapper;
  },
  names,
  get: (value, key) => value[key],
  set: (value, key, member) => Reflect.set(objectOf(value), key, member),
  has: (value, key) => key in objectOf(value),
  own: hasOwn,
  remove: (value, key) => Reflect.deleteProperty(objectOf(value), key),
  freeze: Object.freeze,
  seal: Object.seal,
  define(object, key, value, get, set, attributes) {
    const desc = { __proto__: null, enumerable: !!(attributes & 2), configurable: !!(attributes & 4) };
    if (get || set) { desc.get = get; desc.set = set; }
    else { desc.value = value; desc.writable = !!(attributes & 1); }
    defineProperty(object, key, desc);
  },
  weak(object) {
    // Registered symbols are never collected and cannot be WeakRef targets.
    if (typeof object === 'symbol' && Symbol.keyFor(object) !== undefined)
      return { deref: () => object };
    return new ref(object);
  },
  deref: weak => weak.deref(),
  attach(object, token, kind) {
    if (kind === 1) {
      const entries = mapGet(finalizers, object) || [];
      entries[entries.length] = token;
      mapSet(finalizers, object, entries);
    } else {
      const map = kind ? tags : wrap;
      if (mapGet(map, object)) return false;
      mapSet(map, object, token);
    }
    return true;
  },
  unwrap(object, remove) {
    const token = mapGet(wrap, object);
    if (remove) mapDelete(wrap, object);
    return token;
  },
  typeTag: object => mapGet(tags, object),
  isArrayBuffer, isDetached, isView, isDataView,
  isTyped: x => isView(x) && !isDataView(x),
  isPromise: x => H.objectKind(x) === 'Promise',
  allocArrayBuffer: length => new array(length),
  allocBuffer, bufferFrom,
  view(kind, buffer, offset, length) {
    if (kind === -2) return bufferFrom(buffer, offset, length);
    if (kind === -1) return new dataView(buffer, offset, length);
    return new typedArrays[kind](buffer, offset, length);
  },
  viewInfo(value) {
    if (!isView(value)) return null;
    if (isDataView(value)) {
      const buffer = dataBuffer(value);
      if (isDetached(buffer)) return [-1, 0, 0, 0, buffer];
      return [-1, dataOffset(value), dataSize(value), dataSize(value), buffer];
    }
    const kind = kinds[H.objectKind(value)];
    if (kind === undefined) return null;
    return [kind, typedOffset(value), typedSize(value), typedLength(value), typedBuffer(value)];
  },
  asyncResource: (name, owner = {}) => R.createAsyncResource(stringOf(name), owner, {inheritStores:false}),
  asyncEnter: resource => resource.enterScope(),
  asyncLeave: (resource, previous) => resource.leaveScope(previous),
  asyncDestroy: resource => resource.emitDestroy(),
  rethrow(error) { throw error; },
};

function fail(message, code = 'ERR_DLOPEN_FAILED', Ctor = Error) {
  throw Object.assign(new Ctor(message), { code });
}

function dlopen(...args) {
  if (R.noAddons) fail('Cannot load native addon because loading addons is disabled.', 'ERR_DLOPEN_DISABLED');
  if (args.length < 2) fail('process.dlopen needs at least 2 arguments', 'ERR_MISSING_ARGS', TypeError);
  const [module, filename, flags = 1] = args;
  const target = objectOf(module);
  const file = stringOf(filename);
  if (file.includes('\0')) fail('Native module path contains a null byte');
  if (flags !== 1 && flags !== 2) {
    if (flags & (8 | 256)) fail('RTLD_DEEPBIND and RTLD_GLOBAL are not supported for native add-ons');
    fail(file + ': invalid mode for dlopen(): Invalid argument');
  }
  const absolute = path.resolve(file);
  let bytes;
  try { bytes = H.fsSync('readFile', absolute); }
  catch (error) {
    if (error.code === 'ENOENT') fail(file + ': cannot open shared object file: No such file or directory');
    fail(file + ': ' + error.message);
  }
  const reason = R.addon.inspect(bytes);
  if (reason) fail(file + ': ' + reason);
  R.compatTrace?.({ event: 'dlopen', file: absolute });
  target.exports = H.addonLoad(absolute, url.pathToFileURL(absolute).href, target.exports, bridge);
}
R.loadAddon = process.dlopen = dlopen;
process.versions.napi = '10';
