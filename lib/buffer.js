// The MoonBit codec operates directly on these views. Never serialize the
// underlying allocation: a slice can belong to a larger array or another API.
const bytes = R.bytes;
const MAX_LENGTH = 0x7fffffff;
const MAX_STRING_LENGTH = 0x1fffffe8;
const abLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
const sabLength = typeof SharedArrayBuffer === 'function' &&
  Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength').get;
// Shared by numeric and string conversions in Buffer, process and net.
function isPrimitive(value) {
  return value === null || (typeof value !== 'object' && typeof value !== 'function');
}
// Preserve user conversion exceptions and only reject an actual object result.
function toPrimitive(input, hint) {
  if (isPrimitive(input)) return input;
  const convert = input[Symbol.toPrimitive];
  if (convert != null) {
    const value = Reflect.apply(convert, input, [hint]);
    if (isPrimitive(value)) return value;
  } else {
    const order = hint === 'string' ? ['toString', 'valueOf'] : ['valueOf', 'toString'];
    for (const key of order) {
      const fn = input[key];
      if (typeof fn !== 'function') continue;
      const value = Reflect.apply(fn, input, []);
      if (isPrimitive(value)) return value;
    }
  }
  throw new TypeError('Cannot convert object to primitive value');
}
R.toPrimitive = toPrimitive;
function shared(value) {
  if (!sabLength || !value || typeof value !== 'object') return false;
  if (H.objectKind) return H.objectKind(value) === 'SharedArrayBuffer';
  try { sabLength.call(value); return true; } catch { return false; }
}
function arrayBuffer(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ArrayBuffer.isView(value)) return false;
  if (H.objectKind) {
    const kind = H.objectKind(value);
    return kind === 'ArrayBuffer' || kind === 'SharedArrayBuffer';
  }
  try { abLength.call(value); return true; } catch { return shared(value); }
}
const typedPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedGetter = name => Object.getOwnPropertyDescriptor(typedPrototype, name).get;
const viewTag = typedGetter(Symbol.toStringTag);
const viewBuffer = typedGetter('buffer');
const viewOffset = typedGetter('byteOffset');
const viewLength = typedGetter('byteLength');
const typed = value => ArrayBuffer.isView(value) && viewTag.call(value) !== undefined;
const dataGetter = name => Object.getOwnPropertyDescriptor(DataView.prototype, name).get;
const dataBuffer = dataGetter('buffer');
const dataOffset = dataGetter('byteOffset');
const dataLength = dataGetter('byteLength');
const resizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'resizable')?.get;
const growable = typeof SharedArrayBuffer === 'function' &&
  Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'growable')?.get;
// Inspect the actual backing store even when a subclass shadows .buffer.
function viewStore(value) {
  return viewTag.call(value) === undefined ? dataBuffer.call(value) : viewBuffer.call(value);
}
R.viewStore = viewStore;
R.sharedStore = shared;
R.storeLength = value => shared(value) ? sabLength.call(value) : abLength.call(value);
R.viewRange = value => viewTag.call(value) === undefined ?
  [dataOffset.call(value), dataLength.call(value)] : [viewOffset.call(value), viewLength.call(value)];
function conversionError(message, options) {
  const prefix = options.prefix ? options.prefix + ': ' : '';
  const label = options.context ?? 'Value';
  fail(TypeError, options.code || 'ERR_INVALID_ARG_TYPE', prefix +
    (label.length === 0 ? '' : label + ' ') + message);
}
function checkBacking(buffer, allowShared, options) {
  if (shared(buffer)) {
    if (!allowShared)
      conversionError('is a view on a SharedArrayBuffer, which is not allowed.', options);
    if (!options.allowResizable && growable && growable.call(buffer))
      conversionError('is backed by a growable SharedArrayBuffer, which is not allowed.', options);
  } else if (resizable?.call(buffer) && !options.allowResizable) {
    conversionError('is backed by a resizable ArrayBuffer, which is not allowed.', options);
  }
}
function bufferSource(value, options, allowShared) {
  if (ArrayBuffer.isView(value)) {
    checkBacking(viewStore(value), allowShared, options);
  } else {
    if (!arrayBuffer(value) || !allowShared && shared(value))
      conversionError('is not instance of ArrayBuffer, ' + (allowShared ? 'SharedArrayBuffer, ' : '') +
        'Buffer, TypedArray, or DataView.', options);
    checkBacking(value, allowShared, options);
  }
  return value;
}
const converters = Object.create(null);
converters.ArrayBufferView = (value, options = {}) => {
  if (!ArrayBuffer.isView(value)) conversionError('is not an ArrayBufferView.', options);
  checkBacking(viewStore(value), options.allowShared, options);
  return value;
};
converters.Uint8Array = (value, options = {}) => {
  if (!ArrayBuffer.isView(value) || viewTag.call(value) !== 'Uint8Array')
    conversionError('is not an Uint8Array object.', options);
  checkBacking(viewBuffer.call(value), options.allowShared, options);
  return value;
};
converters.BufferSource = (value, options = {}) => bufferSource(value, options, false);
converters.AllowSharedBufferSource = (value, options = {}) => bufferSource(value, options, true);
R.internalWebIDL = { converters };

function raw(value) {
  if (typed(value)) return new Uint8Array(viewBuffer.call(value), viewOffset.call(value), viewLength.call(value));
  return new Uint8Array(dataBuffer.call(value), dataOffset.call(value), dataLength.call(value));
}

function fail(ErrorType, code, message) {
  throw Object.assign(new ErrorType(message), { code });
}

function invalid(name, expected, value) {
  let desc;
  if (value == null) desc = String(value);
  else if (typeof value === 'function') desc = 'function ' + value.name;
  else if (typeof value === 'object') {
    const kind = value.constructor?.name;
    desc = kind ? 'an instance of ' + kind :
      R.builtins.util?.inspect(value, { depth: -1 }) || '[Object: null prototype] {}';
  } else {
    let label = R.builtins.util?.inspect(value, { colors: false }) ?? String(value);
    if (label.length > 28) label = label.slice(0, 25) + '...';
    desc = 'type ' + typeof value + ' (' + label + ')';
  }
  const subject = name === 'first' ? 'first' : '"' + name + '"';
  fail(TypeError, 'ERR_INVALID_ARG_TYPE', 'The ' + subject + ' argument must be ' + expected + '. Received ' + desc);
}

class ERR_OUT_OF_RANGE extends RangeError {
  constructor(name, condition, value, replaceDefault = false) {
    const bigint = typeof value === 'bigint';
    let received;
    if ((bigint || Number.isInteger(value)) && (value > 4294967296 || value < -4294967296))
      received = String(value).replace(/\B(?=(?:\d{3})+$)/g, '_') + (bigint ? 'n' : '');
    else received = R.builtins.util?.inspect(value) ?? String(value);
    const label = replaceDefault ? name : 'The value of "' + name + '" is out of range.';
    super(label + ' It must be ' + condition + '. Received ' + received);
    if (R.codedError) R.codedError(this, 'ERR_OUT_OF_RANGE');
    else this.code = 'ERR_OUT_OF_RANGE';
  }
}
R.errorCodes = { ERR_OUT_OF_RANGE };
function range(name, value, condition) {
  throw new ERR_OUT_OF_RANGE(name, condition, value);
}

function integer(value, name, max = Number.MAX_SAFE_INTEGER, min = 0, numeric = false) {
  if (typeof value !== 'number') invalid(name, 'of type number', value);
  if (!Number.isInteger(value) && (!numeric || Math.trunc(value) !== value)) range(name, value, 'an integer');
  if (value < min || value > max) range(name, value, '>= ' + min + (numeric ? ' and <= ' : ' && <= ') + max);
  return value;
}

function checkSize(value) {
  if (typeof value !== 'number') invalid('size', 'of type number', value);
  if (!(value >= 0 && value <= MAX_LENGTH)) range('size', value, '>= 0 && <= ' + MAX_LENGTH);
  return Math.trunc(value);
}

function encoding(label) {
  if (label === undefined || label === 'utf8') return 'utf8';
  const enc = bytes.encoding(String(label));
  if (!enc) fail(TypeError, 'ERR_UNKNOWN_ENCODING', 'Unknown encoding: ' + String(label));
  return enc;
}

function asBytes(value) {
  if (arrayBuffer(value)) return value.detached ? new Uint8Array(0) : new Uint8Array(value);
  if (typed(value)) return value.buffer.detached ? new Uint8Array(0) : raw(value);
  invalid('input', 'an instance of ArrayBuffer, Buffer, or TypedArray', value);
}

function byteArray(value, name) {
  if (!ArrayBuffer.isView(value) || viewTag.call(value) !== 'Uint8Array')
    invalid(name, 'an instance of Buffer or Uint8Array', value);
  return value;
}

function bounds(name) {
  fail(RangeError, 'ERR_BUFFER_OUT_OF_BOUNDS',
    name ? '"' + name + '" is outside of buffer bounds' : 'Attempt to access memory outside buffer bounds');
}

class FastBuffer extends Uint8Array {}

let legacyWarned = false;
let legacyChecks = 0;
function Buffer(value, encodingOrOffset, length) {
  // Bound the stack inspection cost for repeated calls from dependencies.
  if (!legacyWarned && globalThis.process?.emitWarning && legacyChecks++ < 10000 &&
      (R.pendingDeprecation || !R.isInsideNodeModules?.())) {
    legacyWarned = true;
    process.emitWarning('Buffer() is deprecated due to security and usability issues. ' +
      'Please use the Buffer.alloc(), Buffer.allocUnsafe(), or Buffer.from() methods instead.',
      'DeprecationWarning', 'DEP0005');
  }
  if (typeof value === 'number') {
    if (typeof encodingOrOffset === 'string') invalid('string', 'of type string', value);
    return Buffer.alloc(value);
  }
  return Buffer.from(value, encodingOrOffset, length);
}

Object.setPrototypeOf(Buffer, Uint8Array);
Buffer.prototype = FastBuffer.prototype;
Buffer.prototype.constructor = Buffer;
Object.defineProperty(Buffer, Symbol.species, { get: () => FastBuffer, configurable: true });
Object.defineProperties(Buffer.prototype, {
  parent: { get() { if (Buffer.isBuffer(this)) return this.buffer; }, enumerable: true },
  offset: { get() { if (Buffer.isBuffer(this)) return this.byteOffset; }, enumerable: true },
});

Buffer.poolSize = 65536;
let pool;
let poolStart = 0;
let poolOffset = 0;
let poolEnd = 0;
function checkAlignment(value) {
  if (value === undefined) return;
  integer(value, 'alignment', 2 ** 30, 1);
  if (value & (value - 1))
    fail(TypeError, 'ERR_INVALID_ARG_VALUE',
      "The argument 'alignment' must be a power of two. Received " + value);
  if (value > 8 && !H.bufferAlignedOffset) R.unsupported('Buffer allocation alignment');
  return Math.max(8, value);
}
function separate(size, alignment) {
  if (!size || alignment === undefined) return new FastBuffer(size);
  const backing = new ArrayBuffer(checkSize(size + alignment));
  const offset = H.bufferAlignedOffset?.(backing, alignment) ?? 0;
  return new FastBuffer(backing, offset, size);
}
function allocate(size, alignment) {
  if (!size || size >= (Buffer.poolSize >>> 1) || alignment > 64) return separate(size, alignment);
  let offset = bytes.alignedOffset(poolOffset, poolStart, alignment ?? 8);
  if (!pool || offset < 0 || size > poolEnd - offset) {
    const capacity = checkSize(Buffer.poolSize);
    pool = new ArrayBuffer(checkSize(capacity + 64));
    offset = poolStart = H.protectBuffer?.(pool) ?? 0;
    poolEnd = poolStart + capacity;
    untransferable.add(pool);
  }
  const result = new FastBuffer(pool, offset, size);
  poolOffset = offset + size;
  // Slices of a pool share a writable backing store, so even though the
  // allocator clears a new store, a later slice may have been written to.
  if (R.zeroFillBuffers) Uint8Array.prototype.fill.call(result, 0);
  return result;
}

const wellFormed = String.prototype.toWellFormed;
const largeChunk = n => n >= 64 && n <= 32 * 1024 * 1024;
function nativeUtf8(text) {
  return H.encodeUtf8 && wellFormed && largeChunk(text.length);
}
// Each UTF-16 code unit needs at least one byte. Look ahead one unit so
// slicing the source cannot turn a split surrogate pair into a replacement.
function utf8Prefix(text, capacity) {
  const source = text.length > capacity + 1 ? text.slice(0, capacity + 1) : text;
  const result = new Uint8Array(H.encodeUtf8(wellFormed.call(source), false));
  if (result.length <= capacity) return result;
  let used = capacity;
  while (used && (result[used] & 0xc0) === 0x80) used--;
  return result.subarray(0, used);
}
function utf8Length(data) {
  if (data.length >= 64 && H.utf8Chunk && !shared(viewBuffer.call(data)))
    return H.utf8Chunk(data, true);
  return bytes.utf8Length(data);
}
function writeText(value, output, enc) {
  if (enc === 'utf16le' && H.utf16le && largeChunk(output.length) &&
      !shared(viewBuffer.call(output))) return H.utf16le(output, value);
  return bytes.write(value, output, enc);
}
function fromString(value, enc) {
  if (enc === 'utf8' && nativeUtf8(value)) {
    const data = H.encodeUtf8(wellFormed.call(value), false);
    if (data.byteLength >= (Buffer.poolSize >>> 1)) return new FastBuffer(data);
    const result = allocate(data.byteLength);
    result.set(new Uint8Array(data));
    return result;
  }
  const result = allocate(bytes.byteLength(value, enc));
  const used = writeText(value, result, enc);
  return used === result.length ? result : result.subarray(0, used);
}

Buffer.from = function from(value, encodingOrOffset, length) {
  if (typeof value === 'string') {
    const enc = typeof encodingOrOffset === 'string' && encodingOrOffset ? encoding(encodingOrOffset) : 'utf8';
    return fromString(value, enc);
  }
  if (arrayBuffer(value)) {
    const offset = +encodingOrOffset || 0;
    const remaining = value.byteLength - offset;
    if (remaining < 0) bounds('offset');
    if (length === undefined) return new FastBuffer(value, offset);
    const size = Math.max(0, +length || 0);
    if (size > remaining) bounds('length');
    return new FastBuffer(value, offset, size);
  }
  if (value !== null && typeof value === 'object') {
    const primitive = typeof value.valueOf === 'function' ? value.valueOf() : value;
    if (primitive !== value && primitive != null && (typeof primitive === 'string' || typeof primitive === 'object')) {
      return Buffer.from(primitive, encodingOrOffset, length);
    }
    if (value.length !== undefined || ArrayBuffer.isView(value) || arrayBuffer(value.buffer)) {
      const size = typeof value.length === 'number' && value.length > 0 ? checkSize(value.length) : 0;
      const result = allocate(size);
      if (size) result.set(value);
      return result;
    }
    if (value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
    if (typeof value[Symbol.toPrimitive] === 'function') {
      const text = value[Symbol.toPrimitive]('string');
      if (typeof text === 'string') return Buffer.from(text, encodingOrOffset, length);
    }
  }
  invalid('first', 'of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object', value);
};

Buffer.copyBytesFrom = function copyBytesFrom(view, offset = 0, length = view?.length) {
  if (!typed(view)) invalid('view', 'an instance of TypedArray', view);
  integer(offset, 'offset');
  integer(length, 'length');
  const width = view.BYTES_PER_ELEMENT;
  return Buffer.from(raw(view).subarray(offset * width, (offset + length) * width));
};
Buffer.of = function of(...values) { return new FastBuffer(values); };
Buffer.alloc = function alloc(size, fill, enc) {
  const result = new FastBuffer(checkSize(size));
  if (fill !== undefined && fill !== 0 && size > 0)
    fillView.call(result, fill, 0, result.length, enc);
  return result;
};
Buffer.allocUnsafe = function allocUnsafe(size, alignment) {
  return allocate(checkSize(size), checkAlignment(alignment));
};
Buffer.allocUnsafeSlow = function allocUnsafeSlow(size, alignment) {
  return separate(checkSize(size), checkAlignment(alignment));
};
Buffer.isBuffer = function isBuffer(value) { return value instanceof Buffer; };
Buffer.isEncoding = function isEncoding(value) { return typeof value === 'string' && !!bytes.encoding(value); };
function compareBytes(a, b) {
  return H.compareByteViews && Math.min(a.length, b.length) >= 1024
    ? H.compareByteViews(a, b) : bytes.compare(a, b);
}
Buffer.compare = function compare(a, b) {
  return compareBytes(byteArray(a, 'buf1'), byteArray(b, 'buf2'));
};
Buffer.concat = function concat(list, length) {
  if (!Array.isArray(list)) invalid('list', 'an instance of Array', list);
  if (list.length === 0) return new FastBuffer(0);
  let total = 0;
  const views = [];
  for (let i = 0; i < list.length; i++) {
    const view = raw(byteArray(list[i], 'list[' + i + ']'));
    views.push(view);
    total += view.length;
  }
  const result = allocate(length === undefined ? checkSize(total) : integer(length, 'length', MAX_LENGTH));
  let offset = 0;
  for (const item of views) {
    if (offset === result.length) break;
    const n = Math.min(item.length, result.length - offset);
    result.set(n === item.length ? item : item.subarray(0, n), offset);
    offset += n;
  }
  if (offset < result.length) Uint8Array.prototype.fill.call(result, 0, offset);
  return result;
};

Buffer.byteLength = function byteLength(value, enc) {
  if (ArrayBuffer.isView(value) || arrayBuffer(value)) return value.byteLength;
  if (typeof value !== 'string') invalid('string', 'of type string or an instance of Buffer or ArrayBuffer', value);
  const code = typeof enc === 'string' ? bytes.encoding(enc) : 'utf8';
  if ((!code || code === 'utf8') && nativeUtf8(value))
    return H.encodeUtf8(wellFormed.call(value), true);
  return bytes.byteLength(value, code);
};
Buffer.stringLength = function stringLength(value, enc) {
  const data = asBytes(value);
  if (enc !== undefined && typeof enc !== 'string') invalid('encoding', 'of type string', enc);
  switch (encoding(enc)) {
    case 'ascii': case 'latin1': return data.length;
    case 'utf16le': return Math.floor(data.length / 2);
    case 'hex': return 2 * data.length;
    case 'base64': return 4 * Math.ceil(data.length / 3);
    case 'base64url': return Math.ceil(4 * data.length / 3);
    default: return utf8Length(data);
  }
};

const proto = Buffer.prototype;
function readText(data, enc) {
  const size = data.length;
  if (size > MAX_STRING_LENGTH / 2) {
    let units;
    switch (enc) {
      case 'utf8': units = size > MAX_STRING_LENGTH ? utf8Length(data) : 0; break;
      case 'hex': units = size * 2; break;
      case 'base64': units = 4 * Math.ceil(size / 3); break;
      case 'base64url': units = Math.ceil(4 * size / 3); break;
      case 'utf16le': units = Math.floor(size / 2); break;
      default: units = size;
    }
    if (units > MAX_STRING_LENGTH)
      fail(Error, 'ERR_STRING_TOO_LONG', 'Cannot create a string longer than 0x' + MAX_STRING_LENGTH.toString(16) + ' characters');
  }
  if (enc === 'utf8' && largeChunk(size) && H.utf8Chunk &&
      !shared(viewBuffer.call(data))) return H.utf8Chunk(data);
  if (enc === 'utf16le' && largeChunk(size) && H.utf16le &&
      !shared(viewBuffer.call(data))) return H.utf16le(data);
  return bytes.read(data, enc);
}
proto.subarray = function subarray(start, end) {
  const slice = raw(this).subarray(start, end);
  return new FastBuffer(slice.buffer, slice.byteOffset, slice.byteLength);
};
proto.slice = function slice(start, end) { return this.subarray(start, end); };
proto.toString = function toString(enc, start = 0, end = this.length) {
  start = Math.max(0, Math.trunc(+start) || 0);
  end = Math.min(this.length, Math.trunc(+end) || 0);
  if (end <= start) return '';
  const data = start === 0 && end === this.length ? this : raw(this).subarray(start, end);
  return readText(data, encoding(enc));
};
proto.toLocaleString = proto.toString;
proto.toJSON = function toJSON() { return { type: 'Buffer', data: Array.from(this) }; };
proto.inspect = function inspect(depth, options, render = R.builtins.util?.inspect) {
  const limit = bufferModule.INSPECT_MAX_BYTES;
  const n = Math.min(this.length, limit);
  const hex = n ? readText(raw(this).subarray(0, n), 'hex').match(/../g) : null;
  const extra = this.length - n;
  const suffix = extra ? ' ... ' + extra + ' more byte' + (extra > 1 ? 's' : '') : '';
  const fields = (hex?.join(' ') || '') + suffix;
  const label = '<' + (Object.getPrototypeOf(this)?.constructor?.name || 'Buffer') + ' ';
  if (!options || !render) return label + fields + '>';
  // Inspecting a subarray must not allocate a property name for every
  // byte. QuickJS can enumerate just the non-index fields on a view.
  const extraKeys = H.viewKeys && typed(this)
    ? H.viewKeys(this, true, !options.showHidden)
    : Reflect.ownKeys(this).filter(k =>
      (typeof k !== 'string' || !/^(?:0|[1-9]\d*)$/.test(k)) &&
      (options.showHidden || Object.prototype.propertyIsEnumerable.call(this, k)));
  if (!extraKeys.length) return label + fields + '>';
  const props = {};
  for (const k of extraKeys) Object.defineProperty(props, k, { value: this[k], enumerable: true });
  const text = render(props, options).replace(/^\{\s*|\s*\}$/g, '');
  return label + fields + (fields ? ', ' : '') + text + '>';
};
proto[Symbol.for('nodejs.util.inspect.custom')] = proto.inspect;

proto.write = function write(text, offset, length, enc) {
  if (typeof text !== 'string') fail(TypeError, 'ERR_INVALID_ARG_TYPE', 'argument must be a string');
  if (offset === undefined) offset = 0;
  else if (typeof offset === 'string' && length === undefined) {
    enc = offset;
    offset = 0;
  } else integer(offset, 'offset', this.length);
  if (typeof length === 'string') {
    enc = length;
    length = undefined;
  }
  if (length !== undefined) integer(length, 'length', this.length);
  const dest = raw(this).subarray(offset, length === undefined ? undefined : offset + length);
  const code = enc ? encoding(enc) : 'utf8';
  if (code === 'utf8' && dest.length >= 64 && nativeUtf8(text)) {
    const prefix = utf8Prefix(text, dest.length);
    dest.set(prefix);
    return prefix.length;
  }
  return writeText(text, dest, code);
};

for (const name of ['ascii', 'base64', 'base64url', 'hex', 'latin1', 'ucs2', 'utf8']) {
  proto[name + 'Slice'] = function(start, end) { return this.toString(name, start, end); };
  proto[name + 'Write'] = function(text, offset = 0, length) {
    const strict = name === 'ascii' || name === 'latin1' || name === 'utf8';
    offset = +offset || 0;
    if (offset > this.length || (strict && offset < 0)) bounds('offset');
    length = length === undefined ? this.length - offset : +length || 0;
    if (strict && (length < 0 || length > this.length - offset)) bounds('length');
    if (Math.trunc(offset) < 0 || Math.trunc(length) < 0)
      fail(RangeError, 'ERR_OUT_OF_RANGE', 'Index out of range');
    return this.write(text, Math.trunc(offset), Math.trunc(Math.min(length, this.length)), name);
  };
}

proto.copy = function copy(target, targetStart = 0, sourceStart = 0, sourceEnd) {
  if (!ArrayBuffer.isView(this)) invalid('source', 'an instance of Buffer or Uint8Array', this);
  if (!ArrayBuffer.isView(target)) invalid('target', 'an instance of Buffer or Uint8Array', target);
  const source = raw(this);
  target = raw(target);
  if (sourceEnd === undefined) sourceEnd = source.length;
  function index(value) {
    const n = Math.floor(+value);
    return Number.isSafeInteger(n) ? n : 0;
  }
  targetStart = index(targetStart);
  sourceStart = index(sourceStart);
  sourceEnd = index(sourceEnd);
  if (targetStart < 0) range('targetStart', targetStart, '>= 0');
  integer(sourceStart, 'sourceStart', source.length);
  if (sourceEnd < 0) range('sourceEnd', sourceEnd, '>= 0');
  if (targetStart >= target.length || sourceStart >= sourceEnd) return 0;
  const n = Math.min(target.length - targetStart, Math.min(sourceEnd, source.length) - sourceStart);
  target.set(source.subarray(sourceStart, sourceStart + n), targetStart);
  return n;
};

// This binding is shared by Buffer.fill and callers of the private buffer
// API. Always bound writes by the actual view, even if a subclass shadows
// its length. The private API reports invalid patterns and spans by status.
function fillBuffer(target, value, start = 0, end = 0, enc) {
  if (!ArrayBuffer.isView(target)) invalid('buffer', 'an instance of Buffer, TypedArray, or DataView', target);
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end) || end < 0)
    fail(RangeError, 'ERR_OUT_OF_RANGE', 'Index out of range');
  const dest = raw(target);
  if (start > end || end > dest.byteLength) return -2;
  if (typeof value === 'string') {
    if (start === end) return;
    const code = typeof enc === 'string' && bytes.encoding(enc);
    value = fromString(value, code || 'utf8');
  } else if (!ArrayBuffer.isView(value)) {
    const indirect = !isPrimitive(value);
    if (indirect) value = toPrimitive(value, 'number');
    if (typeof value === 'bigint') throw new TypeError('Cannot convert a BigInt value to a number');
    if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a number');
    // The v26 binding converts objects via Uint32Value. Negative small
    // integers from that conversion give zero. Direct numbers, fractions
    // and values outside int32 still truncate to their low byte.
    if (indirect) {
      value = +value;
      if (value < 0 && (value | 0) === value) value = 0;
    }
    Uint8Array.prototype.fill.call(dest, value, start, end);
    return;
  }
  if (start === end) return;
  const pattern = raw(value);
  if (!pattern.length) return -1;
  // The initial copy may overlap the input. Grow the copied prefix to
  // avoid observing bytes overwritten through another view of the target.
  let n = Math.min(pattern.length, end - start);
  dest.set(pattern.subarray(0, n), start);
  while (n < end - start) {
    const size = Math.min(n, end - start - n);
    dest.copyWithin(start + n, start, start + size);
    n += size;
  }
}
R.bufferBinding = {
  fill: fillBuffer,
  arrayBufferAlignedOffset: H.bufferAlignedOffset
};

const fillView = proto.fill = function fill(value, start, end, enc) {
  if (typeof value === 'string') {
    if (start === undefined || typeof start === 'string') {
      enc = start;
      start = 0;
      end = this.length;
    } else if (typeof end === 'string') {
      enc = end;
      end = this.length;
    }
    if (enc != null && typeof enc !== 'string') invalid('encoding', 'of type string', enc);
    enc = encoding(enc || 'utf8');
    if (!value.length) value = 0;
  }
  if (start === undefined) {
    start = 0;
    end = this.length;
  } else {
    integer(start, 'offset', Number.MAX_SAFE_INTEGER);
    if (end === undefined) end = this.length;
    else integer(end, 'end', this.length);
    if (end <= start) return this;
  }
  const result = fillBuffer(this, value, start, end, enc);
  if (result === -2) bounds();
  if (result === -1) {
    let detail = R.builtins.util.inspect(value);
    if (detail.length > 128) detail = detail.slice(0, 128) + '...';
    fail(TypeError, 'ERR_INVALID_ARG_VALUE', "The argument 'value' is invalid. Received " + detail);
  }
  return this;
};

proto.equals = function equals(other) { return compareBytes(this, byteArray(other, 'otherBuffer')) === 0; };
proto.compare = function compare(target, targetStart = 0, targetEnd, sourceStart = 0, sourceEnd = this.length) {
  byteArray(target, 'target');
  if (targetEnd === undefined) targetEnd = target.length;
  integer(targetStart, 'targetStart');
  integer(targetEnd, 'targetEnd', target.length);
  integer(sourceStart, 'sourceStart');
  integer(sourceEnd, 'sourceEnd', this.length);
  return compareBytes(raw(this).subarray(sourceStart, sourceEnd), raw(target).subarray(targetStart, targetEnd));
};

function search(data, value, offset, end, enc, reverse) {
  if (typeof end === 'string') {
    enc = end;
    end = undefined;
  }
  if (!ArrayBuffer.isView(data))
    invalid('buffer', 'an instance of Buffer, TypedArray, or DataView', data);
  if (typeof offset === 'string') {
    enc = offset;
    offset = undefined;
  } else if (offset > 0x7fffffff) {
    offset = 0x7fffffff;
  } else if (offset < -0x80000000) {
    offset = -0x80000000;
  }
  offset = +offset;
  if (Number.isNaN(offset)) offset = reverse ? data.length || data.byteLength : 0;
  if (end === undefined) end = data.length ?? data.byteLength;
  const view = viewTag.call(data) === 'Uint8Array' ? data : raw(data);
  offset = Math.trunc(offset);
  // Node converts the exclusive end to a signed 64-bit byte count.
  end = +end;
  end = end > 0 && end < 2 ** 63 ? Math.trunc(Math.min(view.length, end)) : 0;
  if (typeof value === 'number') {
    if (offset < 0) offset += view.length;
    if (reverse ? offset < 0 : offset >= end) return -1;
    const fn = reverse ? Uint8Array.prototype.lastIndexOf : Uint8Array.prototype.indexOf;
    const range = end === view.length ? view :
      new Uint8Array(viewBuffer.call(view), viewOffset.call(view), end);
    return fn.call(range, value & 255, Math.max(offset, 0));
  }
  const label = enc === undefined ? 'utf8' : enc + '';
  const codec = bytes.encoding(label);
  const text = typeof value === 'string';
  if (text) {
    if (!codec) fail(TypeError, 'ERR_UNKNOWN_ENCODING', 'Unknown encoding: ' + label);
    value = fromString(value, codec);
  } else if (!ArrayBuffer.isView(value) || viewTag.call(value) !== 'Uint8Array') {
    invalid('value', 'one of type number or string or an instance of Buffer or Uint8Array', value);
  }
  return bytes.find(view, value, offset, end, reverse, codec === 'utf16le', text);
}
proto.indexOf = function indexOf(value, offset, end, enc) {
  return search(this, value, offset, end, enc, false);
};
proto.lastIndexOf = function lastIndexOf(value, offset, end, enc) {
  return search(this, value, offset, end, enc, true);
};
proto.includes = function includes(value, offset, end, enc) {
  return search(this, value, offset, end, enc, false) !== -1;
};

for (const width of [2, 4, 8]) {
  proto['swap' + width * 8] = function() {
    if (this.length % width) fail(RangeError, 'ERR_INVALID_BUFFER_SIZE', 'Buffer size must be a multiple of ' + width * 8 + '-bits');
    bytes.swap(this, width);
    return this;
  };
}

function checkOffset(buffer, offset, width) {
  if (typeof offset !== 'number') invalid('offset', 'of type number', offset);
  if (width > buffer.length && Number.isInteger(offset)) bounds();
  integer(offset, 'offset', buffer.length - width, 0, true);
}

function installInt(name, width, little, signed) {
  proto['read' + name] = function(offset, size) {
    if (width) {
      if (offset === undefined) offset = 0;
      size = width;
    } else {
      if (typeof offset !== 'number') invalid('offset', 'of type number', offset);
      integer(size, 'byteLength', 6, 1, true);
    }
    checkOffset(this, offset, size);
    return bytes.readInt(this, offset, size, little, signed);
  };
  proto['write' + name] = function(value, offset, size) {
    if (width) {
      if (offset === undefined) offset = 0;
      size = width;
    } else {
      if (typeof offset !== 'number') invalid('offset', 'of type number', offset);
      integer(size, 'byteLength', 6, 1, true);
    }
    const limit = 2 ** (size * 8 - Number(signed));
    const min = signed ? -limit : 0;
    value = +value;
    if (value > limit - 1 || value < min) {
      const power = '2 ** ' + (size * 8 - Number(signed));
      range('value', value, size > 4
        ? '>= ' + (signed ? '-(' + power + ')' : '0') + ' and < ' + power
        : '>= ' + min + ' and <= ' + (limit - 1));
    }
    checkOffset(this, offset, size);
    return bytes.writeInt(this, offset, size, little, value || 0);
  };
}

function installView(name, type, width, little, big, signed) {
  proto['read' + name] = function(offset = 0) {
    checkOffset(this, offset, width);
    return new DataView(this.buffer, this.byteOffset, this.byteLength)['get' + type](offset, little);
  };
  proto['write' + name] = function(value, offset = 0) {
    if (big) {
      const min = signed ? -(1n << 63n) : 0n;
      const max = (1n << (signed ? 63n : 64n)) - 1n;
      if (value < min || value > max) range('value', value, signed
        ? '>= -(2n ** 63n) and < 2n ** 63n' : '>= 0n and < 2n ** 64n');
      if (typeof value !== 'bigint')
        throw new TypeError('Cannot mix BigInt and other types, use explicit conversions');
    }
    checkOffset(this, offset, width);
    new DataView(this.buffer, this.byteOffset, this.byteLength)['set' + type](offset, value, little);
    return offset + width;
  };
}

for (const sign of ['UInt', 'Int']) {
  const signed = sign === 'Int';
  installInt(sign + '8', 1, true, signed);
  for (const order of ['LE', 'BE']) {
    const little = order === 'LE';
    for (const size of [0, 2, 4]) installInt(sign + (size ? size * 8 : '') + order, size, little, signed);
    installView('Big' + sign + '64' + order, signed ? 'BigInt64' : 'BigUint64', 8, little, true, signed);
  }
}
for (const key of Object.keys(proto)) {
  if (key.includes('UInt')) proto[key.replace('UInt', 'Uint')] = proto[key];
}
for (const order of ['LE', 'BE']) {
  installView('Float' + order, 'Float32', 4, order === 'LE');
  installView('Double' + order, 'Float64', 8, order === 'LE');
}

const decoders = new WeakSet();
function StringDecoder(enc) {
  this.encoding = encoding(enc == null || enc === '' ? 'utf8' : enc);
  decoders.add(this);
  this.lastChar = Buffer.alloc(4);
  this.lastTotal = 0;
  this.lastNeed = 0;
}

StringDecoder.prototype.write = function write(input) {
  if (typeof input === 'string') return input;
  if (!decoders.has(this))
    fail(TypeError, 'ERR_INVALID_THIS', 'Value of "this" must be of type StringDecoder');
  if (!ArrayBuffer.isView(input)) invalid('buf', 'an instance of Buffer, TypedArray, or DataView', input);
  let chunk = raw(input);
  let completed = '';
  if (this.lastNeed) {
    const prior = this.lastTotal - this.lastNeed;
    let n = 0;
    while (n < this.lastNeed && n < chunk.length) {
      if (this.encoding === 'utf8' && (chunk[n] & 0xc0) !== 0x80) break;
      this.lastChar[prior + n] = chunk[n];
      n++;
    }
    this.lastNeed -= n;
    if (this.lastNeed && n === chunk.length) return '';
    completed = this.lastChar.toString(this.encoding, 0, prior + n);
    this.lastNeed = this.lastTotal = 0;
    chunk = chunk.subarray(n);
  }
  const [pending, total] = bytes.trailing(chunk, this.encoding);
  if (pending) {
    this.lastTotal = total;
    this.lastNeed = total - pending;
    this.lastChar.set(chunk.subarray(chunk.length - pending));
    chunk = chunk.subarray(0, chunk.length - pending);
  }
  return completed + readText(chunk, this.encoding);
};

StringDecoder.prototype.end = function end(input) {
  let result = input === undefined ? '' : this.write(input);
  if (this.lastNeed) {
    result += this.lastChar.toString(this.encoding, 0, this.lastTotal - this.lastNeed);
    this.lastNeed = this.lastTotal = 0;
  }
  return result;
};
StringDecoder.prototype.text = function text(buffer, offset) {
  this.lastNeed = this.lastTotal = 0;
  return this.write(buffer.subarray(offset));
};

const inspectEncoding = Symbol.for('nodejs.util.inspect.custom');
const encoders = new WeakSet();
function encodingString(value) {
  const primitive = toPrimitive(value, 'string');
  if (typeof primitive === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
  return String(primitive);
}
function checkEncoder(self, member) {
  if (encoders.has(self)) return;
  if (self == null)
    throw new TypeError("Cannot read properties of " + self + " (reading '" + member + "')");
  if (member === 'TextEncoder')
    throw new TypeError('Receiver must be an instance of class TextEncoder');
  throw new TypeError('Cannot read private member ' + member + ' from an object whose class did not declare it');
}
class TextEncoder {
  constructor() { encoders.add(this); }
  get encoding() {
    checkEncoder(this, '#encoding');
    return 'utf-8';
  }
  encode(input = '') {
    checkEncoder(this, 'TextEncoder');
    const text = encodingString(input);
    if (nativeUtf8(text)) return new Uint8Array(H.encodeUtf8(wellFormed.call(text), false));
    const result = new Uint8Array(bytes.byteLength(text, 'utf8'));
    bytes.utf8Into(text, result);
    return result;
  }
  encodeInto(input, output) {
    if (typeof input !== 'string') invalid('src', 'of type string', input);
    if (!ArrayBuffer.isView(output) || viewTag.call(output) !== 'Uint8Array')
      invalid('dest', 'an instance of Uint8Array', output);
    checkEncoder(this, 'TextEncoder');
    const capacity = viewLength.call(output);
    if (capacity >= 64 && nativeUtf8(input)) {
      const prefix = utf8Prefix(input, capacity);
      Uint8Array.prototype.set.call(output, prefix);
      const read = prefix.length === prefix.buffer.byteLength ? input.length : utf8Length(prefix);
      return { read, written: prefix.length };
    }
    const [read, written] = bytes.utf8Into(input, output);
    return { read, written };
  }
  [inspectEncoding](depth, options) {
    if (depth < 0) return this;
    checkEncoder(this, '#encoding');
    return R.builtins.util.inspect({ encoding: 'utf-8' }, options);
  }
}

const platformDecoder = globalThis.TextDecoder;
const codePages = new Map();
const textDecoders = new WeakSet();
const decoderFlags = Symbol('flags'), decoderHandle = Symbol('handle');
function getEncodingFromLabel(label) {
  return bytes.webEncoding(label.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '')) || undefined;
}
function checkDecoder(self) {
  if (!textDecoders.has(self))
    fail(TypeError, 'ERR_INVALID_THIS', 'Value of "this" must be of type TextDecoder');
}
function decoderOptions(options) {
  if (options != null && typeof options !== 'object' && typeof options !== 'function')
    invalid('options', 'of type object', options);
}
// Keep the actual converter separate from the UTF-8 fast path and
// single-byte tables. The UTF-16 backend is the MoonBit web codec.
class Converter {
  #handle;
  #encoding;
  constructor(encoding, handle) {
    this.#encoding = encoding;
    this.#handle = handle;
  }
  read(chunk, stream, fatal) {
    if (!this.#handle) return bytes.webRead(chunk, this.#encoding, stream, fatal);
    // ICU advances the converter over an immutable snapshot of shared input.
    if (shared(chunk.buffer)) chunk = new Uint8Array(chunk);
    const text = H.decoderRead(this.#handle, chunk, stream);
    return text === null ? ['', -1] : [text, 0];
  }
}
class TextDecoder {
  #encoding;
  #fatal;
  #ignoreBOM;
  #pending;
  #seen = false;
  #table;
  #converter;
  #platform;
  constructor(label = 'utf-8', options = {}) {
    label = encodingString(label);
    decoderOptions(options);
    this.#encoding = getEncodingFromLabel(label);
    if (!this.#encoding) fail(RangeError, 'ERR_ENCODING_NOT_SUPPORTED', 'The "' + label + '" encoding is not supported');
    // The public flags are captured before the fast decoder reads its
    // options. Getters on either option can observe both reads.
    this[decoderFlags] = (options?.fatal ? 2 : 0) | (options?.ignoreBOM ? 4 : 0);
    this.#ignoreBOM = !!options?.ignoreBOM;
    this.#fatal = !!options?.fatal;
    textDecoders.add(this);
    if (this.#encoding === 'replacement')
      fail(RangeError, 'ERR_ENCODING_NOT_SUPPORTED', 'The "replacement" encoding is not supported');
    if (this.#encoding === 'utf-16le' || this.#encoding === 'utf-16be') {
      this.#converter = new Converter(this.#encoding);
      return;
    }
    const codec = bytes.webCodec(this.#encoding);
    if (!codec) return;
    if (codec === 'single') {
      if (!codePages.has(this.#encoding)) {
        const table = bytes.webIndex(this.#encoding, name => H.decoderIndex?.(name) || '');
        if (table) codePages.set(this.#encoding, table);
      }
      this.#table = codePages.get(this.#encoding);
      if (this.#table) return;
    } else {
      const handle = H.decoderOpen?.(codec, !!(this[decoderFlags] & 2));
      if (handle) {
        this.#converter = new Converter(this.#encoding, handle);
        return;
      }
    }
    // The browser adapter has no native ICU binding.
    if (platformDecoder && !H.decoderOpen) {
      this.#platform = new platformDecoder(this.#encoding, options);
      return;
    }
    fail(RangeError, 'ERR_ENCODING_NOT_SUPPORTED', 'The "' + label + '" encoding is not supported');
  }
  decode(input = new Uint8Array(0), options = {}) {
    checkDecoder(this);
    decoderOptions(options);
    const single = this.#table || this.#encoding === 'windows-1252';
    const stream = !single && !!options?.stream;
    let chunk;
    if (arrayBuffer(input)) {
      chunk = input.detached ? new Uint8Array(0) : new Uint8Array(input);
    } else if (ArrayBuffer.isView(input)) {
      chunk = viewStore(input).detached ? new Uint8Array(0) : raw(input);
    } else if (this.#converter || (this.#encoding === 'utf-8' && !stream && !this.#pending)) {
      const name = this.#converter ? 'input' : 'list';
      fail(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "' + name +
        '" argument must be an instance of SharedArrayBuffer, ArrayBuffer or ArrayBufferView.');
    } else {
      invalid('input', 'an instance of ArrayBuffer or ArrayBufferView', input);
    }
    if (this.#platform) return this.#platform.decode(chunk, { stream });
    if (this.#pending) {
      const joined = new Uint8Array(this.#pending.length + chunk.length);
      joined.set(this.#pending);
      joined.set(chunk, this.#pending.length);
      chunk = joined;
    }
    if (this.#encoding === 'utf-8' && !this.#table && !stream && !this.#fatal &&
        H.utf8Chunk && chunk.length >= 32 && !shared(chunk.buffer)) {
      let text = H.utf8Chunk(chunk, false);
      this.#pending = undefined;
      const ignore = this.#ignoreBOM;
      if (text && !this.#seen && !ignore && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      this.#seen = false;
      return text;
    }
    let [text, count] = this.#converter
      ? this.#converter.read(chunk, stream, !!(this[decoderFlags] & 2))
      : this.#table
      ? bytes.singleRead(chunk, this.#table, this.#fatal)
      : bytes.webRead(chunk, this.#encoding, stream, this.#fatal);
    this.#pending = count > 0 ? chunk.slice(-count) : undefined;
    if (count < 0) {
      this.#seen = false;
      fail(TypeError, 'ERR_ENCODING_INVALID_ENCODED_DATA', 'The encoded data was not valid for encoding ' + this.#encoding);
    }
    const ignore = this.#converter ? !!(this[decoderFlags] & 4) : this.#ignoreBOM;
    if (text && !this.#seen && !ignore && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    this.#seen = stream && (this.#seen || count < chunk.length);
    return text;
  }
  get encoding() { checkDecoder(this); return this.#encoding; }
  get fatal() { checkDecoder(this); return !!(this[decoderFlags] & 2); }
  get ignoreBOM() { checkDecoder(this); return !!(this[decoderFlags] & 4); }
  [inspectEncoding](depth, options) {
    checkDecoder(this);
    if (depth < 0) return this;
    const fields = { encoding: this.encoding, fatal: this.fatal, ignoreBOM: this.ignoreBOM };
    if (options?.showHidden) {
      fields[decoderFlags] = this[decoderFlags];
      fields[decoderHandle] = this.#converter;
    }
    return (Object.getPrototypeOf(this)?.constructor?.name || 'TextDecoder') + ' ' +
      R.builtins.util.inspect(fields);
  }
}
for (const Type of [TextEncoder, TextDecoder]) {
  Object.defineProperty(Type.prototype, Symbol.toStringTag, { value: Type.name, configurable: true });
}
R.internalEncoding = { getEncodingFromLabel, TextDecoder, TextEncoder };

function invalidCharacter(message) {
  if (typeof DOMException === 'function') throw new DOMException(message, 'InvalidCharacterError');
  throw Object.assign(new Error(message), { name: 'InvalidCharacterError', code: 5 });
}
function isLatin1(input) {
  if (typeof input !== 'string') invalid('input', 'of type string', input);
  return !/[^\x00-\xff]/.test(input);
}
function btoa(value) {
  if (!arguments.length) fail(TypeError, 'ERR_MISSING_ARGS', 'The "input" argument must be specified');
  const text = String(value);
  if (!isLatin1(text)) invalidCharacter('Invalid character');
  return fromString(text, 'latin1').toString('base64');
}
function atob(value) {
  if (!arguments.length) fail(TypeError, 'ERR_MISSING_ARGS', 'The "input" argument must be specified');
  const text = String(value).replace(/[\t\n\f\r ]/g, '');
  const bare = text.length % 4 === 0 ? text.replace(/==?$/, '') : text;
  if (/[^a-zA-Z0-9+/]/.test(bare)) invalidCharacter('Invalid character');
  if (bare.length % 4 === 1) invalidCharacter('The string to be decoded is not correctly encoded.');
  return fromString(bare, 'base64').toString('latin1');
}

function isUtf8(input) {
  const view = asBytes(input);
  return (H.asciiOnly && H.asciiOnly(view)) || bytes.validUtf8(view);
}
function isAscii(input) {
  const view = asBytes(input);
  return H.asciiOnly ? H.asciiOnly(view) : view.every(b => b < 128);
}

function transcode(source, from, to) {
  byteArray(source, 'source');
  if (!source.length) return Buffer.alloc(0);
  const src = bytes.encoding(String(from));
  const dest = bytes.encoding(String(to));
  const codecs = ['utf8', 'utf16le', 'ascii', 'latin1'];
  const error = code => fail(Error, code, 'Unable to transcode Buffer [' + code + ']');
  if (!codecs.includes(src) || !codecs.includes(dest)) error('U_ILLEGAL_ARGUMENT_ERROR');
  let value = bytes.read(source, src === 'ascii' ? 'latin1' : src);
  if (src === 'ascii' && dest !== 'utf16le') value = value.replace(/[\x80-\xff]/g, '\ufffd');
  if (src === 'utf8' && dest === 'utf16le' && !isUtf8(source)) error('U_INVALID_CHAR_FOUND');
  if (src === 'utf16le' && dest === 'utf8' && /[\ud800-\udfff]/u.test(value)) error('U_INVALID_CHAR_FOUND');
  if (src === 'utf16le' && dest === 'utf16le') value = bytes.webRead(source, 'utf-16le', false, false)[0];
  if (dest === 'ascii') value = value.replace(/[^\x00-\x7f]/gu, '?');
  if (dest === 'latin1') value = value.replace(/[^\x00-\xff]/gu, '?');
  return fromString(value, dest);
}

function mediaType(type) {
  const label = String(type);
  return /[^\x20-\x7e]/.test(label) ? '' : label.toLowerCase();
}

// Web IDL [Clamp] rounds halfway cases to the nearest even integer. Values
// past the exact integer range already lie outside every supported Blob.
function blobIndex(value, name) {
  if (typeof value === 'bigint' || typeof value === 'symbol') {
    const kind = typeof value === 'bigint' ? 'BigInt' : 'Symbol';
    fail(TypeError, 'ERR_INVALID_ARG_TYPE', name + ' is a ' + kind + ' and cannot be converted to a number.');
  }
  const n = Math.max(Number.MIN_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, +value)) || 0;
  const lower = Math.floor(n);
  return n - lower === 0.5 && lower % 2 === 0 ? lower : Math.round(n);
}

const blobInstances = new WeakSet(), fileInstances = new WeakSet();
const blobType = Symbol('kType');
function invalidBlob() {
  return Object.assign(new TypeError('Value of "this" must be of type Blob'), { code: 'ERR_INVALID_THIS' });
}
function checkBlob(value) {
  if (!blobInstances.has(value)) throw invalidBlob();
}
function checkFile(value) {
  if (!fileInstances.has(value))
    fail(TypeError, 'ERR_INVALID_THIS', 'Value of "this" must be of type File');
}
function blobParts(input) {
  const iterator = !isPrimitive(input) && input[Symbol.iterator];
  if (typeof iterator !== 'function')
    fail(TypeError, 'ERR_INVALID_ARG_TYPE', 'Value cannot be converted to sequence.');
  const parts = [];
  // Web IDL converts the sequence before reading the options. Defer
  // copying byte ranges until conversion of all parts has completed.
  for (const part of { [Symbol.iterator]() { return Reflect.apply(iterator, input, []); } }) {
    if (blobInstances.has(part) || arrayBuffer(part) || ArrayBuffer.isView(part)) {
      parts.push(part);
    } else {
      if (typeof part === 'symbol') fail(TypeError, 'ERR_INVALID_ARG_TYPE',
        'Value[' + parts.length + '] is a Symbol and cannot be converted to a string.');
      parts.push(encodingString(part));
    }
  }
  return parts;
}
function inspectBlob(name, fields, options) {
  const depth = options.depth == null ? null : options.depth - 1;
  return name + ' ' + R.builtins.util.inspect(fields, { ...options, depth });
}

class Blob {
  #size = 0;
  #start = 0;
  #sliced = false;
  // Immutable in-memory ranges can be shared by slices. File-backed
  // ranges remain lazy and use the adapter's original snapshot checks.
  #parts = [];
  #adapter;
  static {
    R.blobBytes = blob => blob.#materializeSync();
    // Native structured clone serializes whole backing stores. Restrict
    // sliced ranges to their visible bytes before crossing a worker boundary.
    R.packBlob = blob => {
      if (blob.#adapter) return [blob.#adapter.readSync()];
      const parts = [];
      for (const part of blob.#ranges()) {
        if (blobInstances.has(part)) parts.push(part.#adapter.readSync());
        else parts.push(part.byteLength === part.buffer.byteLength ? part : part.slice());
      }
      return parts;
    };
    const fileBacked = new WeakSet();
    R.fileBlob = (adapter, cloneable = false) => {
      const blob = new Blob();
      blob.#adapter = adapter;
      blob[blobType] = adapter.type;
      blob.#size = adapter.size;
      if (!cloneable) fileBacked.add(blob);
      return blob;
    };
    R.fileBackedBlob = blob => fileBacked.has(blob);
  }
  constructor(parts = [], options) {
    const sources = blobParts(parts);
    if (options != null && isPrimitive(options)) invalid('options', 'a dictionary', options);
    const { endings = 'transparent', type = '' } = options ?? Object.create(null);
    const mode = encodingString(endings);
    if (mode !== 'transparent' && mode !== 'native') {
      fail(TypeError, 'ERR_INVALID_ARG_VALUE', "The property 'options.endings' is invalid. Received " +
        R.builtins.util.inspect(mode));
    }
    for (const part of sources) {
      if (blobInstances.has(part)) {
        this.#parts.push(part);
        this.#size += part.#size;
      } else {
        let range;
        if (typeof part === 'string') {
          const text = mode === 'native' ? part.replace(/\r\n?|\n/g, '\n') : part;
          range = new TextEncoder().encode(text);
        } else {
          const bytes = arrayBuffer(part) ? new Uint8Array(part) : raw(part);
          range = new Uint8Array(bytes);
        }
        this.#parts.push(range);
        this.#size += range.length;
      }
      checkSize(this.#size);
    }
    this[blobType] = mediaType(encodingString(type));
    blobInstances.add(this);
  }
  get type() { checkBlob(this); return this[blobType]; }
  get size() { checkBlob(this); return this.#size; }
  slice(start = 0, end = undefined, type = '') {
    checkBlob(this);
    start = blobIndex(start, 'start');
    end = end === undefined ? this.#size : blobIndex(end, 'end');
    type = encodingString(type);
    if (this.#adapter) return this.#adapter.slice(start, end, type);
    const bound = x => x < 0 ? Math.max(0, this.#size + x) : Math.min(x, this.#size);
    const from = bound(start), to = bound(end);
    const result = new Blob([], { type });
    result.#sliced = true;
    result.#start = this.#start + from;
    result.#size = Math.max(to - from, 0);
    if (result.#size) result.#parts = this.#parts;
    return result;
  }
  // Walk the immutable part tree without recursion or eager flattening.
  // An entire nested Blob outside the selected range can be skipped.
  *#ranges(steps = false) {
    const stack = [{ parts:this.#parts, index:0, skip:this.#start, left:this.#size, sliced:this.#sliced }];
    while (stack.length) {
      const top = stack[stack.length - 1];
      if ((top.sliced && !top.left) || top.index === top.parts.length) {
        stack.pop();
        continue;
      }
      const part = top.parts[top.index++];
      const blob = blobInstances.has(part);
      const size = blob ? part.#size : part.byteLength;
      if (top.skip > size || (!steps && !size)) {
        top.skip -= size;
        continue;
      }
      // Reaching the end of one source and moving to the next is
      // observable as a separate pull, even when no bytes are produced.
      if (steps && top.started) yield undefined;
      top.started = true;
      const start = top.skip;
      const count = Math.min(top.left, size - start);
      top.left -= count;
      top.skip = 0;
      if (blob && !part.#adapter) {
        stack.push({ parts:part.#parts, index:0, skip:part.#start + start, left:count,
                     sliced:top.sliced || part.#sliced });
      } else if (count === size) {
        yield part;
      } else if (blob) {
        yield part.#adapter.slice(start, start + count, '');
      } else {
        yield part.subarray(start, start + count);
      }
    }
  }
  #materializeSync() {
    if (this.#adapter) return this.#adapter.readSync();
    const bytes = new Uint8Array(this.#size);
    let offset = 0;
    for (const part of this.#ranges()) {
      const data = blobInstances.has(part) ? part.#adapter.readSync() : part;
      bytes.set(data, offset);
      offset += data.length;
    }
    return bytes;
  }
  async #readArrayBuffer() {
    if (this.#adapter) {
      const data = await this.#adapter.read();
      return data.buffer.byteLength === data.byteLength ? data.buffer : new Uint8Array(data).buffer;
    }
    const bytes = new Uint8Array(this.#size);
    let offset = 0;
    for (const part of this.#ranges(true)) {
      if (part !== undefined) {
        const data = blobInstances.has(part) ? await part.#adapter.read() : part;
        bytes.set(data, offset);
        offset += data.length;
      }
      // Reading memory completes one pull per microtask. The empty
      // queue resolves immediately, without an extra adoption step.
      await Promise.resolve();
    }
    return bytes.buffer;
  }
  arrayBuffer() {
    if (!blobInstances.has(this)) return Promise.reject(invalidBlob());
    return this.#readArrayBuffer();
  }
  text() {
    if (!blobInstances.has(this)) return Promise.reject(invalidBlob());
    return this.#readArrayBuffer().then(buffer => new TextDecoder().decode(buffer));
  }
  bytes() {
    if (!blobInstances.has(this)) return Promise.reject(invalidBlob());
    return this.#readArrayBuffer().then(buffer => new Uint8Array(buffer));
  }
  #reader() {
    if (this.#adapter) return this.#adapter.stream();
    if (typeof ReadableStream !== 'function') return R.unsupported('Blob.stream');
    const ranges = this.#ranges(true);
    let file, canceled = false;
    return new ReadableStream({
      type: 'bytes',
      async pull(controller) {
        while (!canceled && controller.desiredSize >= 0) {
          if (file) {
            const item = await file.read();
            if (canceled) return;
            if (item.done) {
              file.releaseLock();
              file = undefined;
              continue;
            }
            controller.enqueue(item.value);
          } else {
            const { value: part, done } = ranges.next();
            if (done) {
              controller.close();
              controller.byobRequest?.respond(0);
              return;
            }
            if (blobInstances.has(part)) {
              file = part.#adapter.stream().getReader();
              continue;
            }
            // The byte controller takes ownership of the enqueued store.
            if (part?.length) controller.enqueue(part.slice());
          }
          // Allow other I/O between parts, and stop after one queued part.
          if (typeof setImmediate === 'function') await new Promise(resolve => setImmediate(resolve));
          else await Promise.resolve();
        }
      },
      cancel(reason) {
        canceled = true;
        ranges.return();
        return file?.cancel(reason);
      },
    }, { highWaterMark: 0 });
  }
  stream() { checkBlob(this); return this.#reader(); }
  textStream() {
    checkBlob(this);
    return this.#reader().pipeThrough(new TextDecoderStream());
  }
  [inspectEncoding](depth, options) {
    if (depth < 0) return this;
    if (this == null) throw new TypeError("Cannot read properties of " + this + " (reading 'size')");
    return inspectBlob('Blob', { size: this.size, type: this.type }, options);
  }
}

class File extends Blob {
  #name;
  #lastModified;
  constructor(parts, name, options) {
    if (arguments.length < 2) {
      fail(TypeError, 'ERR_MISSING_ARGS', 'The "fileBits" and "fileName" arguments must be specified');
    }
    super(parts, options);
    const modified = options?.lastModified;
    this.#lastModified = modified === undefined ? Date.now() : +modified;
    if (Number.isNaN(this.#lastModified)) this.#lastModified = 0;
    this.#name = wellFormed.call(encodingString(name));
    fileInstances.add(this);
  }
  get name() { checkFile(this); return this.#name; }
  get lastModified() { checkFile(this); return this.#lastModified; }
  [inspectEncoding](depth, options) {
    if (depth < 0) return this;
    if (this == null) throw new TypeError("Cannot read properties of " + this + " (reading 'size')");
    const fields = { size: this.size, type: this.type };
    if (!fileInstances.has(this)) throw new TypeError("Cannot read properties of undefined (reading 'name')");
    fields.name = this.#name;
    fields.lastModified = this.#lastModified;
    return inspectBlob('File', fields, options);
  }
}

for (const Type of [Blob, File]) {
  Object.defineProperty(Type.prototype, Symbol.toStringTag, { value: Type.name, configurable: true });
}

// Web IDL attributes and operations are enumerable on their prototypes.
for (const ctor of [Blob, File, TextEncoder, TextDecoder]) {
  for (const name of Object.getOwnPropertyNames(ctor.prototype)) {
    if (name !== 'constructor') Object.defineProperty(ctor.prototype, name, { enumerable: true });
  }
}

// Validate and materialize the full graph before detaching any source.
// In particular a failed clone must leave every transfer entry usable.
const untransferable = new WeakSet();
const uncloneable = new WeakSet();
const objectLike = x => x !== null && (typeof x === 'object' || typeof x === 'function');
R.markAsUntransferable = x => { if (objectLike(x)) untransferable.add(x); };
R.isMarkedAsUntransferable = x => untransferable.has(x);
R.markAsUncloneable = x => {
  if (!objectLike(x)) return;
  // Native structured-clone records (arrays, dates, maps and byte views)
  // bypass Node's object-level marker. User objects and errors honor it.
  const kind = H.objectKind?.(x);
  if (!kind || kind === 'Object' || kind === 'Error' || kind === 'External') uncloneable.add(x);
};
const transferArrayBuffer = ArrayBuffer.prototype.transfer;
const typedArrayKinds = [
  Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array,
  Int8Array, Int16Array, Int32Array, Float32Array, Float64Array,
  BigInt64Array, BigUint64Array,
];
if (typeof Float16Array === 'function') typedArrayKinds.push(Float16Array);

function cloneError(message) {
  if (typeof DOMException === 'function') throw new DOMException(message, 'DataCloneError');
  throw Object.assign(new Error(message), { name: 'DataCloneError', code: 25 });
}

// A transfer mode belongs to an object identity, not one of its enumerable
// properties. Serialize JS host objects in a second pass, after the main
// payload has been visited, just like the native handles in worker.js.
const transferModes = new WeakMap();
let hasTransferModes = false;
const kTransfer = Symbol('messaging_transfer_symbol');
const kTransferList = Symbol('messaging_transfer_list_symbol');
const kDeserialize = Symbol('messaging_deserialize_symbol');
const kClone = Symbol('messaging_clone_symbol');
function markTransferMode(value, cloneable = false, transferable = false) {
  if (!objectLike(value)) return;
  transferModes.set(value, (cloneable ? 2 : 0) | (transferable ? 1 : 0));
  hasTransferModes = true;
}
R.jsTransfer = {
  kTransfer, kTransferList, kDeserialize, kClone, markTransferMode,
  canMove: value => transferModes.get(value) === 1,
  // Only runtime-registered deserializers may construct a host object.
  // Never resolve a module path supplied in a message.
  registry:new Map(),
};
function structuredClone(value, options = {}) {
  if (!arguments.length) fail(TypeError, 'ERR_MISSING_ARGS', 'The "value" argument must be specified');
  const prefix = "Failed to execute 'structuredClone': ";
  if (options != null && !objectLike(options))
    fail(TypeError, 'ERR_INVALID_ARG_TYPE', prefix + 'Options cannot be converted to a dictionary');
  let transfer = options?.transfer;
  if (transfer !== undefined) {
    if (!objectLike(transfer) || typeof transfer[Symbol.iterator] !== 'function') {
      fail(TypeError, 'ERR_INVALID_ARG_TYPE', prefix + 'transfer in Options cannot be converted to sequence.');
    }
    transfer = Array.from(transfer, (entry, i) => {
      if (!objectLike(entry)) fail(TypeError, 'ERR_INVALID_ARG_TYPE',
        prefix + 'transfer in Options[' + i + '] is not an object.');
      return entry;
    });
  }
  if (R.cloneWithPorts && (hasTransferModes || transfer?.some(requiresTransfer)))
    return R.cloneWithPorts(value, transfer ?? []);
  const pending = prepareClone(value, transfer);
  pending.commit();
  return pending.value;
}

function requiresTransfer(value) {
  return R.isMessagePort?.(value) || R.isFileHandle?.(value) || R.isBoundSocket?.(value) ||
    R.isTransferableSignal?.(value) || R.isTransferableStream?.(value);
}

// Serialize the main payload before detaching its buffers. Host objects
// may reuse the same clone graph while finalizing their transfers.
function prepareClone(value, transfer, aliases, options) {
  const moved = new Set();
  if (transfer !== undefined) {
    for (const entry of transfer) {
      if (!objectLike(entry)) invalid('transfer entry', 'an object', entry);
      if (untransferable.has(entry)) cloneError('Cannot transfer object of unsupported type.');
      if (!arrayBuffer(entry) || shared(entry)) cloneError('Found invalid value in transferList.');
      if (entry.detached) cloneError('An ArrayBuffer is detached and could not be cloned.');
      if (moved.has(entry)) cloneError('Transfer list contains duplicate ArrayBuffer');
      moved.add(entry);
    }
  }
  const seen = new Map();
  function clone(x) {
    if (typeof x === 'function' || typeof x === 'symbol') {
      cloneError(String(x) + ' could not be cloned.');
    }
    if (uncloneable.has(x)) {
      cloneError('Value could not be cloned.');
    }
    if (x === null || typeof x !== 'object') return x;
    if (aliases?.has(x)) return aliases.get(x);
    const mode = hasTransferModes ? transferModes.get(x) : undefined;
    if (requiresTransfer(x) || (mode & 1)) {
      cloneError('Object that needs transfer was found in message but not listed in transferList');
    }
    if (mode !== undefined) {
      if (!(mode & 2) || !options?.cloneHost) cloneError('Cannot clone object of unsupported type.');
      return options.cloneHost(x);
    }
    if (seen.has(x)) return seen.get(x);
    const kind = H.objectKind?.(x);
    if (kind === 'Proxy') {
      if (!R.isEnvironmentView?.(x)) cloneError('Cannot clone a Proxy.');
      // Node copies the environment as data on an ordinary object. A
      // string named __proto__ cannot replace its prototype.
      const snapshot = { ...x };
      delete snapshot.__proto__;
      seen.set(x, snapshot);
      return snapshot;
    }
    // This validation also runs before postMessage commits a transfer.
    if (R.isTemporal?.(x)) cloneError(Object.prototype.toString.call(x) + ' could not be cloned.');
    let copy, quota;
    if (R.keyObjects?.isCryptoKey(x)) copy = R.keyObjects.cloneCryptoKey(x);
    else if (R.isWasmModule?.(x)) copy = R.cloneWasmModule(x);
    else if (R.isSharedWasmMemory?.(x)) copy = R.unpackWasmMemory(clone(R.packWasmMemory(x)));
    else if (R.isWasmObject?.(x)) cloneError('#<' + x.constructor.name + '> could not be cloned.');
    else if (kind === 'ArrayBuffer' || x instanceof ArrayBuffer) {
      if (x.detached) cloneError('An ArrayBuffer is detached and could not be cloned.');
      copy = x.resizable
        ? new ArrayBuffer(x.byteLength, { maxByteLength: x.maxByteLength })
        : new ArrayBuffer(x.byteLength);
      new Uint8Array(copy).set(new Uint8Array(x));
    } else if (shared(x)) {
      if (!H.cloneSharedBuffer) return R.unsupported('structuredClone(SharedArrayBuffer)');
      copy = H.cloneSharedBuffer(x);
    } else if (ArrayBuffer.isView(x)) {
      const flags = H.viewFlags?.(x) ?? 0;
      if (flags < 0) cloneError('An out-of-bounds view could not be cloned.');
      const backing = clone(x.buffer);
      if (kind === 'DataView' || x instanceof DataView)
        copy = new DataView(backing, x.byteOffset, (flags & 1) ? undefined : x.byteLength);
      else {
        const Kind = typedArrayKinds.find(Ctor => kind === Ctor.name || x instanceof Ctor);
        if (!Kind) cloneError('Unsupported typed array');
        copy = new Kind(backing, x.byteOffset, (flags & 1) ? undefined : x.length);
      }
    } else if (kind === 'Date' || x instanceof Date) copy = new Date(x.getTime());
    else if (kind === 'RegExp' || x instanceof RegExp) copy = new RegExp(x.source, x.flags);
    else if (kind === 'Map' || x instanceof Map) {
      copy = new Map();
      seen.set(x, copy);
      for (const [key, item] of x) copy.set(clone(key), clone(item));
    } else if (kind === 'Set' || x instanceof Set) {
      copy = new Set();
      seen.set(x, copy);
      for (const item of x) copy.add(clone(item));
    } else if (x instanceof File) copy = new File([x], x.name, { type: x.type, lastModified: x.lastModified });
    else if (x instanceof Blob) {
      if (R.fileBackedBlob(x)) {
        fail(TypeError, 'ERR_INVALID_STATE', 'Invalid state: File-backed Blobs are not cloneable');
      }
      copy = x.slice(0, x.size, x.type);
    }
    // Uncaught worker failures use plain Error data for DOM exceptions.
    // Structured clones and normal messages preserve the host object.
    else if (!options?.workerFailure && (quota = R.packQuotaExceededError?.(x))) copy = R.unpackQuotaExceededError(quota);
    else if (!options?.workerFailure && typeof DOMException === 'function' && x instanceof DOMException &&
             (!H.objectKind || kind === 'Error')) {
      const packet = R.packDOMException?.(x);
      copy = packet ? new DOMException() : new DOMException(x.message, x.name);
      seen.set(x, copy);
      if (packet) R.unpackDOMException(copy, clone(packet));
      else copy.stack = clone(x.stack);
    } else if (kind === 'Error' || (!H.objectKind && x instanceof Error)) {
      // Read the data descriptors before a name or stack getter can change
      // them. Accessors for message and cause do not supply cloned fields.
      const message = Object.getOwnPropertyDescriptor(x, 'message');
      const cause = Object.getOwnPropertyDescriptor(x, 'cause');
      const name = `${x.name}`;
      const Kind = [TypeError, RangeError, URIError, ReferenceError, EvalError, SyntaxError]
        .find(Ctor => Ctor.name === name) ?? Error;
      copy = new Kind();
      seen.set(x, copy);
      if (message && Object.hasOwn(message, 'value'))
        Object.defineProperty(copy, 'message', { value: `${message.value}`, writable: true, configurable: true });
      const stack = x.stack;
      copy.stack = typeof stack === 'string' ? stack : undefined;
      if (cause && Object.hasOwn(cause, 'value'))
        Object.defineProperty(copy, 'cause', { value: clone(cause.value), writable: true, configurable: true });
    } else if (['String', 'Number', 'Boolean', 'BigInt'].includes(kind) ||
               x instanceof String || x instanceof Number || x instanceof Boolean || x instanceof BigInt) {
      copy = Object(x.valueOf());
    } else if (['WeakMap', 'WeakSet', 'Promise', 'Symbol', 'WeakRef', 'FinalizationRegistry'].includes(kind) ||
               x instanceof WeakMap || x instanceof WeakSet || x instanceof Promise ||
               x instanceof Symbol || (typeof WeakRef === 'function' && x instanceof WeakRef) ||
               (typeof FinalizationRegistry === 'function' && x instanceof FinalizationRegistry) ||
               (typeof URL === 'function' && x instanceof URL) ||
               (typeof URLSearchParams === 'function' && x instanceof URLSearchParams)) {
      cloneError('Cannot clone object of unsupported type.');
    } else {
      const nativeCopy = R.cloneHistogram?.(x) ?? R.cloneNetAddress?.(x);
      if (nativeCopy) {
        seen.set(x, nativeCopy);
        return nativeCopy;
      }
      copy = Array.isArray(x) ? new Array(x.length) : {};
      seen.set(x, copy);
      for (const name of Object.keys(x)) {
        Object.defineProperty(copy, name, {
          value: clone(x[name]), enumerable: true, writable: true, configurable: true,
        });
      }
    }
    seen.set(x, copy);
    return copy;
  }
  const result = clone(value);
  for (const buffer of moved) {
    if (buffer.detached) cloneError('An ArrayBuffer is detached and could not be cloned.');
  }
  return {
    value: result,
    clone,
    commit() {
      for (const buffer of moved) transferArrayBuffer.call(buffer, 0);
    },
  };
}
R.prepareClone = prepareClone;
if (typeof globalThis.structuredClone !== 'function') globalThis.structuredClone = structuredClone;

R.objectURLs = new Map();
function resolveObjectURL(id) { return R.objectURLs.get(String(id)); }

let inspectMaxBytes = 50;
const bufferModule = {
  Blob, File, resolveObjectURL,
  Buffer, transcode, isAscii, isUtf8, isLatin1, btoa, atob,
  kMaxLength: MAX_LENGTH, kStringMaxLength: MAX_STRING_LENGTH,
  constants: Object.freeze({ MAX_LENGTH, MAX_STRING_LENGTH }),
  get INSPECT_MAX_BYTES() { return inspectMaxBytes; },
  set INSPECT_MAX_BYTES(value) {
    if (typeof value !== 'number') invalid('INSPECT_MAX_BYTES', 'of type number', value);
    if (!(value >= 0)) range('INSPECT_MAX_BYTES', value, '>= 0');
    inspectMaxBytes = value;
  },
};

R.builtins.buffer = bufferModule;
R.builtins.string_decoder = { StringDecoder };
Object.assign(globalThis, { atob, btoa });
for (const [name, value] of Object.entries({ Buffer, TextEncoder, TextDecoder, Blob, File })) {
  Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
}
