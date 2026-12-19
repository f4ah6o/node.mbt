// The MoonBit codec operates directly on these views. Never serialize the
// underlying allocation: a slice can belong to a larger array or another API.
const bytes = R.bytes;
const MAX_LENGTH = 0x7fffffff;
const MAX_STRING_LENGTH = 0x3fffffff;
const shared = value => typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer;
const arrayBuffer = value => value instanceof ArrayBuffer || shared(value);
const typed = value => ArrayBuffer.isView(value) && !(value instanceof DataView);
const raw = value => new Uint8Array(value.buffer, value.byteOffset, value.byteLength);

function fail(ErrorType, code, message) {
  throw Object.assign(new ErrorType(message), { code });
}

function invalid(name, expected, value) {
  const desc = value == null ? String(value)
    : typeof value === 'object' ? 'an instance of ' + (value.constructor?.name || 'Object')
    : 'type ' + typeof value + ' (' + (typeof value === 'string' ? "'" + value + "'" : String(value)) + ')';
  fail(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "' + name + '" argument must be ' + expected + '. Received ' + desc);
}

function range(name, value, min, max) {
  const condition = typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value)
    ? 'an integer' : '>= ' + min + ' and <= ' + max;
  fail(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. It must be ' + condition + '. Received ' + value);
}

function integer(value, name, max = MAX_LENGTH, min = 0) {
  if (typeof value !== 'number') invalid(name, 'of type number', value);
  if (!Number.isInteger(value) || value < min || value > max) range(name, value, min, max);
  return value;
}

function checkSize(value) {
  if (typeof value !== 'number') invalid('size', 'of type number', value);
  if (!(value >= 0 && value <= MAX_LENGTH)) range('size', value, 0, MAX_LENGTH);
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
  if (!(value instanceof Uint8Array)) invalid(name, 'an instance of Buffer or Uint8Array', value);
  return value;
}

function bounds(name) {
  fail(RangeError, 'ERR_BUFFER_OUT_OF_BOUNDS',
    name ? '"' + name + '" is outside of buffer bounds' : 'Attempt to access memory outside buffer bounds');
}

class FastBuffer extends Uint8Array {}

let legacyWarned = false;
function Buffer(value, encodingOrOffset, length) {
  if (!legacyWarned && globalThis.process?.emitWarning && !process.noDeprecation) {
    const dependency = new Error().stack?.split('\n').find(line => line.includes(' at ') && !line.includes('node.mbt:bootstrap'));
    if (process.env.NODE_PENDING_DEPRECATION === '1' || !dependency?.includes('/node_modules/')) {
      legacyWarned = true;
      process.emitWarning('Buffer() is deprecated due to security and usability issues. ' +
        'Please use the Buffer.alloc(), Buffer.allocUnsafe(), or Buffer.from() methods instead.',
        'DeprecationWarning', 'DEP0005');
    }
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
let poolOffset = 0;
function allocate(size) {
  if (size === 0 || size >= (Buffer.poolSize >>> 1)) return new FastBuffer(size);
  if (!pool || size > pool.byteLength - poolOffset) {
    pool = new ArrayBuffer(checkSize(Buffer.poolSize));
    untransferable.add(pool);
    poolOffset = 0;
  }
  const result = new FastBuffer(pool, poolOffset, size);
  poolOffset = Math.ceil((poolOffset + size) / 8) * 8;
  return result;
}

function fromString(value, enc) {
  const result = allocate(bytes.byteLength(value, enc));
  const used = bytes.write(value, result, enc);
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
    const size = length === undefined ? remaining : Math.max(0, +length || 0);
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
      return Buffer.from(value[Symbol.toPrimitive]('string'), encodingOrOffset, length);
    }
  }
  invalid('first', 'of type string or an instance of Buffer, ArrayBuffer, or Array', value);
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
  if (fill !== undefined && result.length) result.fill(fill, 0, result.length, typeof enc === 'string' ? enc : undefined);
  return result;
};
Buffer.allocUnsafe = function allocUnsafe(size) { return allocate(checkSize(size)); };
Buffer.allocUnsafeSlow = function allocUnsafeSlow(size) { return new FastBuffer(checkSize(size)); };
Buffer.isBuffer = function isBuffer(value) { return value instanceof Buffer; };
Buffer.isEncoding = function isEncoding(value) { return typeof value === 'string' && !!bytes.encoding(value); };
Buffer.compare = function compare(a, b) {
  return bytes.compare(byteArray(a, 'buf1'), byteArray(b, 'buf2'));
};
Buffer.concat = function concat(list, length) {
  if (!Array.isArray(list)) invalid('list', 'an instance of Array', list);
  if (list.length === 0) return new FastBuffer(0);
  let total = 0;
  for (let i = 0; i < list.length; i++) total += byteArray(list[i], 'list[' + i + ']').length;
  const result = allocate(length === undefined ? checkSize(total) : integer(length, 'length'));
  let offset = 0;
  for (const item of list) {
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
  return bytes.byteLength(value, typeof enc === 'string' ? bytes.encoding(enc) : 'utf8');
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
    default: return bytes.read(data, 'utf8').length;
  }
};

const proto = Buffer.prototype;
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
  return bytes.read(data, encoding(enc));
};
proto.toLocaleString = proto.toString;
proto.toJSON = function toJSON() { return { type: 'Buffer', data: Array.from(this) }; };
proto.inspect = function inspect() {
  const limit = bufferModule.INSPECT_MAX_BYTES;
  const n = Math.min(this.length, limit);
  const hex = this.toString('hex', 0, n).match(/../g);
  const extra = this.length - n;
  const suffix = extra ? ' ... ' + extra + ' more byte' + (extra === 1 ? '' : 's') : '';
  return '<Buffer ' + (hex?.join(' ') || '') + suffix + '>';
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
  return bytes.write(text, dest, enc ? encoding(enc) : 'utf8');
};

for (const name of ['ascii', 'base64', 'base64url', 'hex', 'latin1', 'ucs2', 'utf8']) {
  proto[name + 'Slice'] = function(start, end) { return this.toString(name, start, end); };
  proto[name + 'Write'] = function(text, offset = 0, length) { return this.write(text, offset, length, name); };
}

proto.copy = function copy(target, targetStart = 0, sourceStart = 0, sourceEnd = this.length) {
  byteArray(target, 'target');
  targetStart = Math.trunc(+targetStart) || 0;
  sourceStart = Math.trunc(+sourceStart) || 0;
  sourceEnd = Math.trunc(+sourceEnd) || 0;
  integer(targetStart, 'targetStart', Number.MAX_SAFE_INTEGER);
  integer(sourceStart, 'sourceStart', this.length);
  integer(sourceEnd, 'sourceEnd', Number.MAX_SAFE_INTEGER);
  if (targetStart >= target.length || sourceStart >= sourceEnd) return 0;
  const n = Math.min(target.length - targetStart, Math.min(sourceEnd, this.length) - sourceStart);
  target.set(raw(this).subarray(sourceStart, sourceStart + n), targetStart);
  return n;
};

proto.fill = function fill(value, start = 0, end = this.length, enc) {
  if (typeof value === 'string') {
    if (typeof start === 'string') {
      enc = start;
      start = 0;
      end = this.length;
    } else if (typeof end === 'string') {
      enc = end;
      end = this.length;
    }
    if (enc != null && typeof enc !== 'string') invalid('encoding', 'of type string', enc);
    enc = encoding(enc ?? 'utf8');
    value = value.length ? fromString(value, enc) : 0;
  }
  integer(start, 'offset', Number.MAX_SAFE_INTEGER);
  integer(end, 'end', this.length);
  if (end <= start) return this;
  if (!ArrayBuffer.isView(value)) return Uint8Array.prototype.fill.call(this, value, start, end);
  const pattern = raw(value);
  if (!pattern.length) fail(TypeError, 'ERR_INVALID_ARG_VALUE', "The argument 'value' is invalid");
  let filled = Math.min(pattern.length, end - start);
  this.set(pattern.subarray(0, filled), start);
  while (filled < end - start) {
    const n = Math.min(filled, end - start - filled);
    this.copyWithin(start + filled, start, start + n);
    filled += n;
  }
  return this;
};

proto.equals = function equals(other) { return bytes.compare(this, byteArray(other, 'otherBuffer')) === 0; };
proto.compare = function compare(target, targetStart = 0, targetEnd, sourceStart = 0, sourceEnd = this.length) {
  byteArray(target, 'target');
  if (targetEnd === undefined) targetEnd = target.length;
  integer(targetStart, 'targetStart');
  integer(targetEnd, 'targetEnd', target.length);
  integer(sourceStart, 'sourceStart');
  integer(sourceEnd, 'sourceEnd', this.length);
  return bytes.compare(raw(this).subarray(sourceStart, sourceEnd), raw(target).subarray(targetStart, targetEnd));
};

function search(data, value, offset, enc, reverse) {
  if (typeof offset === 'string') {
    enc = offset;
    offset = undefined;
  }
  offset = +offset;
  if (Number.isNaN(offset)) offset = reverse ? data.length : 0;
  offset = Math.trunc(Math.min(MAX_LENGTH, Math.max(-MAX_LENGTH, offset)));
  if (typeof value === 'number') {
    const fn = reverse ? Uint8Array.prototype.lastIndexOf : Uint8Array.prototype.indexOf;
    return fn.call(data, value & 255, offset);
  }
  const codec = typeof enc === 'string' ? bytes.encoding(enc) : '';
  if (typeof value === 'string') value = fromString(value, enc ? encoding(enc) : 'utf8');
  return bytes.find(data, byteArray(value, 'value'), offset, reverse, codec === 'utf16le');
}
proto.indexOf = function indexOf(value, offset, enc) { return search(this, value, offset, enc, false); };
proto.lastIndexOf = function lastIndexOf(value, offset, enc) { return search(this, value, offset, enc, true); };
proto.includes = function includes(value, offset, enc) { return this.indexOf(value, offset, enc) !== -1; };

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
  integer(offset, 'offset', buffer.length - width);
}

function installInt(name, width, little, signed) {
  proto['read' + name] = function(offset, size) {
    if (width) {
      if (offset === undefined) offset = 0;
      size = width;
    } else {
      if (typeof offset !== 'number') invalid('offset', 'of type number', offset);
      integer(size, 'byteLength', 6, 1);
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
      integer(size, 'byteLength', 6, 1);
    }
    const limit = 2 ** (size * 8 - Number(signed));
    const min = signed ? -limit : 0;
    value = +value;
    if (value > limit - 1 || value < min) range('value', value, min, limit - 1);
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
      if (value < min || value > max) range('value', value, min, max);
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

function StringDecoder(enc) {
  if (!(this instanceof StringDecoder)) return new StringDecoder(enc);
  this.encoding = encoding(enc == null || enc === '' ? 'utf8' : enc);
  this.lastChar = Buffer.alloc(4);
  this.lastTotal = 0;
  this.lastNeed = 0;
}

StringDecoder.prototype.write = function write(input) {
  if (typeof input === 'string') return input;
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
  return completed + bytes.read(chunk, this.encoding);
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

class TextEncoder {
  get encoding() { return 'utf-8'; }
  get [Symbol.toStringTag]() { return 'TextEncoder'; }
  encode(input = '') {
    const text = '' + input;
    const result = new Uint8Array(bytes.byteLength(text, 'utf8'));
    bytes.utf8Into(text, result);
    return result;
  }
  encodeInto(input, output) {
    if (typeof input !== 'string') invalid('src', 'of type string', input);
    byteArray(output, 'dest');
    const [read, written] = bytes.utf8Into(input, output);
    return { read, written };
  }
}

class TextDecoder {
  #encoding;
  #fatal;
  #ignoreBOM;
  #pending;
  #seen = false;
  constructor(label = 'utf-8', options = {}) {
    if (options != null && typeof options !== 'object') invalid('options', 'of type object', options);
    this.#encoding = bytes.webEncoding(String(label).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, ''));
    if (!this.#encoding) fail(RangeError, 'ERR_ENCODING_NOT_SUPPORTED', 'The "' + label + '" encoding is not supported');
    this.#ignoreBOM = !!options?.ignoreBOM;
    this.#fatal = !!options?.fatal;
  }
  get encoding() { return this.#encoding; }
  get fatal() { return this.#fatal; }
  get ignoreBOM() { return this.#ignoreBOM; }
  get [Symbol.toStringTag]() { return 'TextDecoder'; }
  decode(input = new Uint8Array(0), options = {}) {
    if (options != null && typeof options !== 'object') invalid('options', 'of type object', options);
    let chunk;
    if (arrayBuffer(input)) chunk = new Uint8Array(input);
    else if (ArrayBuffer.isView(input)) chunk = raw(input);
    else invalid('input', 'an instance of ArrayBuffer or ArrayBufferView', input);
    const stream = !!options?.stream;
    if (this.#pending) {
      const joined = new Uint8Array(this.#pending.length + chunk.length);
      joined.set(this.#pending);
      joined.set(chunk, this.#pending.length);
      chunk = joined;
    }
    let [text, count] = bytes.webRead(chunk, this.#encoding, stream, this.#fatal);
    this.#pending = count > 0 ? chunk.slice(-count) : undefined;
    if (count < 0) {
      this.#seen = false;
      fail(TypeError, 'ERR_ENCODING_INVALID_ENCODED_DATA', 'The encoded data was not valid for encoding ' + this.#encoding);
    }
    if (text && !this.#seen && !this.#ignoreBOM && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    this.#seen = stream && (this.#seen || count < chunk.length);
    return text;
  }
}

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

function isUtf8(input) { return bytes.webRead(asBytes(input), 'utf-8', false, true)[1] === 0; }
function isAscii(input) { return asBytes(input).every(b => b < 128); }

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

class Blob {
  #data;
  #type;
  #size;
  #parts;
  #adapter;
  static {
    // The worker serializer only reads this view during a synchronous copy.
    R.blobBytes = blob => blob.#materializeSync();
    const fileBacked = new WeakSet();
    R.fileBlob = (adapter, cloneable = false) => {
      const blob = new Blob();
      blob.#data = undefined;
      blob.#adapter = adapter;
      blob.#type = adapter.type;
      blob.#size = adapter.size;
      if (!cloneable) fileBacked.add(blob);
      return blob;
    };
    R.fileBackedBlob = blob => fileBacked.has(blob);
  }
  constructor(parts = [], options = {}) {
    if (!parts || typeof parts === 'string' || typeof parts[Symbol.iterator] !== 'function') {
      fail(TypeError, 'ERR_INVALID_ARG_TYPE', 'Value cannot be converted to sequence.');
    }
    if (options != null && typeof options !== 'object') invalid('options', 'a dictionary', options);
    const { endings = 'transparent', type = '' } = options ?? {};
    if (endings !== 'transparent' && endings !== 'native') {
      fail(TypeError, 'ERR_INVALID_ARG_VALUE', "The property 'options.endings' is invalid. Received '" + endings + "'");
    }
    this.#type = mediaType(type);
    const pieces = [];
    let size = 0, deferred = false;
    for (const part of parts) {
      let piece;
      if (part instanceof Blob) {
        piece = part.#data || part;
        if (piece === part) deferred = true;
      }
      else if (arrayBuffer(part)) piece = new Uint8Array(part);
      else if (ArrayBuffer.isView(part)) piece = raw(part);
      else {
        if (typeof part === 'symbol') fail(TypeError, 'ERR_INVALID_ARG_TYPE', 'Blob part cannot be converted to a string.');
        let text = String(part);
        if (endings === 'native') text = text.replace(/\r\n?|\n/g, '\n');
        piece = new TextEncoder().encode(text);
      }
      pieces.push(piece);
      size += piece instanceof Blob ? piece.size : piece.length;
    }
    this.#size = checkSize(size);
    // Keep files lazy even in a compound Blob. Mutable memory inputs still
    // need a snapshot as of the constructor invocation.
    if (deferred) {
      this.#parts = pieces.map(piece => piece instanceof Blob ? piece : piece.slice());
      return;
    }
    this.#data = new Uint8Array(this.#size);
    let offset = 0;
    for (const piece of pieces) {
      this.#data.set(piece, offset);
      offset += piece.length;
    }
  }
  get type() { return this.#type; }
  get size() { return this.#size; }
  get [Symbol.toStringTag]() { return 'Blob'; }
  slice(start = 0, end = this.size, type = '') {
    if (this.#adapter) return this.#adapter.slice(start, end, type);
    if (this.#data) return new Blob([this.#data.subarray(start, end)], { type });
    const bound = x => {
      x = Math.trunc(x) || 0;
      return x < 0 ? Math.max(0, this.#size + x) : Math.min(x, this.#size);
    };
    const from = bound(start), to = bound(end);
    const parts = [];
    let offset = 0;
    for (const piece of this.#parts) {
      if (offset >= to) break;
      const length = piece instanceof Blob ? piece.size : piece.length;
      const a = Math.max(0, from - offset), b = Math.min(length, to - offset);
      if (a < b) parts.push(piece.slice(a, b));
      offset += length;
    }
    return new Blob(parts, { type });
  }
  #materializeSync() {
    if (this.#data) return this.#data;
    if (this.#adapter) return this.#adapter.readSync();
    const bytes = new Uint8Array(this.#size);
    let offset = 0;
    for (const part of this.#parts) {
      const data = part instanceof Blob ? part.#materializeSync() : part;
      bytes.set(data, offset);
      offset += data.length;
    }
    return bytes;
  }
  async arrayBuffer() {
    const data = await this.bytes();
    return data.buffer.byteLength === data.length ? data.buffer : data.slice().buffer;
  }
  async bytes() {
    if (this.#data) return this.#data.slice();
    if (this.#adapter) {
      const data = await this.#adapter.read();
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    const bytes = new Uint8Array(this.#size);
    let offset = 0;
    for (const part of this.#parts) {
      const data = part instanceof Blob ? await part.bytes() : part;
      bytes.set(data, offset);
      offset += data.length;
    }
    return bytes;
  }
  async text() { return new TextDecoder().decode(this.#data || await this.bytes()); }
  stream() {
    if (this.#adapter) return this.#adapter.stream();
    if (typeof ReadableStream !== 'function') return R.unsupported('Blob.stream');
    const blob = this;
    return new ReadableStream({
      type: 'bytes',
      async start(controller) {
        const data = await blob.bytes();
        if (data.length) controller.enqueue(data);
        controller.close();
      },
    });
  }
  textStream() {
    if (typeof ReadableStream !== 'function') return R.unsupported('Blob.textStream');
    const blob = this;
    return new ReadableStream({
      async start(controller) {
        const text = await blob.text();
        if (text) controller.enqueue(text);
        controller.close();
      },
    });
  }
}

class File extends Blob {
  #name;
  #lastModified;
  constructor(parts, name, options = {}) {
    if (arguments.length < 2) {
      fail(TypeError, 'ERR_MISSING_ARGS', 'The "fileBits" and "fileName" arguments must be specified');
    }
    super(parts, options);
    const filename = String(name);
    this.#name = bytes.read(new TextEncoder().encode(filename), 'utf8');
    this.#lastModified = options?.lastModified === undefined ? Date.now() : +options.lastModified || 0;
  }
  get name() { return this.#name; }
  get lastModified() { return this.#lastModified; }
  get [Symbol.toStringTag]() { return 'File'; }
}

// Validate and materialize the full graph before detaching any source.
// In particular a failed clone must leave every transfer entry usable.
const untransferable = new WeakSet();
const uncloneable = new WeakSet();
const objectLike = x => x !== null && (typeof x === 'object' || typeof x === 'function');
R.markAsUntransferable = x => { if (objectLike(x)) untransferable.add(x); };
R.isMarkedAsUntransferable = x => untransferable.has(x);
R.markAsUncloneable = x => { if (objectLike(x)) uncloneable.add(x); };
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

function structuredClone(value, options = {}) {
  if (!arguments.length) fail(TypeError, 'ERR_MISSING_ARGS', 'The "value" argument must be specified');
  if (options != null && !objectLike(options)) invalid('options', 'a dictionary', options);
  let transfer = options?.transfer;
  if (transfer !== undefined) {
    if (!objectLike(transfer) || typeof transfer[Symbol.iterator] !== 'function') {
      invalid('transfer', 'an iterable sequence', transfer);
    }
    transfer = [...transfer];
    if (R.isMessagePort && transfer.some(R.isMessagePort)) {
      return R.cloneWithPorts(value, transfer);
    }
  }
  const pending = prepareClone(value, transfer);
  pending.commit();
  return pending.value;
}

// An outgoing message is committed only after the native queue has accepted
// the whole packet. A failed serialization must not detach any ArrayBuffer.
function prepareClone(value, transfer, aliases) {
  const moved = new Set();
  if (transfer !== undefined) {
    for (const entry of transfer) {
      if (!objectLike(entry)) invalid('transfer entry', 'an object', entry);
      if (untransferable.has(entry)) cloneError('Cannot transfer object of unsupported type.');
      if (!(entry instanceof ArrayBuffer)) cloneError('Found invalid value in transferList.');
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
    if (R.isMessagePort?.(x)) {
      cloneError('Object that needs transfer was found in message but not listed in transferList');
    }
    if (seen.has(x)) return seen.get(x);
    let copy;
    if (x instanceof ArrayBuffer) {
      if (x.detached) cloneError('An ArrayBuffer is detached and could not be cloned.');
      copy = x.resizable
        ? new ArrayBuffer(x.byteLength, { maxByteLength: x.maxByteLength })
        : new ArrayBuffer(x.byteLength);
      new Uint8Array(copy).set(new Uint8Array(x));
    } else if (shared(x)) {
      if (x.growable || !H.cloneSharedBuffer) return R.unsupported('structuredClone(growable SharedArrayBuffer)');
      copy = H.cloneSharedBuffer(x);
    } else if (ArrayBuffer.isView(x)) {
      const backing = clone(x.buffer);
      if (x instanceof DataView) copy = new DataView(backing, x.byteOffset, x.byteLength);
      else {
        const Kind = typedArrayKinds.find(Ctor => x instanceof Ctor);
        if (!Kind) cloneError('Unsupported typed array');
        copy = new Kind(backing, x.byteOffset, x.length);
      }
    } else if (x instanceof Date) copy = new Date(x.getTime());
    else if (x instanceof RegExp) copy = new RegExp(x.source, x.flags);
    else if (x instanceof Map) {
      copy = new Map();
      seen.set(x, copy);
      for (const [key, item] of x) copy.set(clone(key), clone(item));
    } else if (x instanceof Set) {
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
    else if (typeof DOMException === 'function' && x instanceof DOMException) {
      copy = new DOMException(x.message, x.name);
    } else if (x instanceof Error) {
      const Kind = [TypeError, RangeError, URIError, ReferenceError, EvalError, SyntaxError].find(Ctor => x.name === Ctor.name) || Error;
      copy = new Kind(x.message);
      seen.set(x, copy);
      if (typeof x.stack === 'string') copy.stack = x.stack;
      if (Object.hasOwn(x, 'cause')) {
        Object.defineProperty(copy, 'cause', { value: clone(x.cause), writable: true, configurable: true });
      }
    } else if (x instanceof String || x instanceof Number || x instanceof Boolean || x instanceof BigInt) {
      copy = Object(x.valueOf());
    } else if (x instanceof WeakMap || x instanceof WeakSet || x instanceof Promise ||
               x instanceof Symbol || (typeof WeakRef === 'function' && x instanceof WeakRef) ||
               (typeof FinalizationRegistry === 'function' && x instanceof FinalizationRegistry) ||
               (typeof URL === 'function' && x instanceof URL) ||
               (typeof URLSearchParams === 'function' && x instanceof URLSearchParams)) {
      cloneError('Cannot clone object of unsupported type.');
    } else {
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
    commit() {
      for (const buffer of moved) transferArrayBuffer.call(buffer, 0);
    },
  };
}
R.prepareClone = prepareClone;
if (typeof globalThis.structuredClone !== 'function') globalThis.structuredClone = structuredClone;

R.objectURLs = new Map();
function resolveObjectURL(id) { return R.objectURLs.get(String(id)); }

const bufferModule = {
  Blob, File, resolveObjectURL,
  Buffer, transcode, isAscii, isUtf8, isLatin1, btoa, atob,
  kMaxLength: MAX_LENGTH, kStringMaxLength: MAX_STRING_LENGTH,
  constants: Object.freeze({ MAX_LENGTH, MAX_STRING_LENGTH }),
  INSPECT_MAX_BYTES: 50,
};

R.builtins.buffer = bufferModule;
R.builtins.string_decoder = { StringDecoder };
Object.assign(globalThis, { atob, btoa });
for (const [name, value] of Object.entries({ Buffer, TextEncoder, TextDecoder, Blob, File })) {
  Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
}
