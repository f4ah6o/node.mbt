// The ZIP parser and record encoders are shared MoonBit code. This adapter
// owns caller buffers, file descriptors, streams and the public JS classes.
// Member names serve as archive keys only. They are never used as OS paths.
const A = R.zipCore;
const { fs, zlib, stream: { Readable }, buffer: { isUtf8 } } = R.builtins;
const EMPTY = Buffer.alloc(0);
const ZIP_LIMIT = 0x7fffffff;
const entryData = new WeakMap();
const internal = Symbol('ZIP metadata');
const descriptor = R.fsHandleCore;
let maxContent = 256 * 1024 * 1024;
let warned = false;
function warn() {
  if (warned) return;
  warned = true;
  process.emitWarning('The zlib ZIP archive API is an experimental feature and might change at any time',
    'ExperimentalWarning');
}
function fail(code, message, ErrorType = Error) {
  throw Object.assign(new ErrorType(message), { code });
}
function unsupported(message) {
  fail('ERR_ZIP_UNSUPPORTED_FEATURE', 'unsupported ZIP feature: ' + message);
}
function malformed(message) {
  if (message === 'zip64' || message === 'multi-disk') unsupported(message);
  fail('ERR_ZIP_INVALID_ARCHIVE', 'invalid ZIP archive: ' + message);
}
function stateError(reason) { fail('ERR_INVALID_STATE', 'Invalid state: ' + reason); }
function tooLarge(message) {
  fail('ERR_ZIP_ENTRY_TOO_LARGE', 'ZIP entry exceeds the allowed size: ' + message, RangeError);
}
function archiveLimit() {
  fail('ERR_ZIP_ARCHIVE_TOO_LARGE', 'ZIP archive structure exceeds the allowed size: ' +
    'classic ZIP record or offset limit', RangeError);
}
function checkSize(size) {
  if (!Number.isSafeInteger(size) || size < 0 || size > ZIP_LIMIT) archiveLimit();
  return size;
}
function invalidValue(name, reason) {
  fail('ERR_INVALID_ARG_VALUE', 'The value of "' + name + '" ' + reason, TypeError);
}
function invalidMemberValue(name, reason, value) {
  const seen = R.builtins.util.inspect(value);
  const detail = seen.length > 128 ? seen.slice(0, 128) + '...' : seen;
  throw R.codedError(new TypeError("The argument '" + name + "' " + reason + '. Received ' + detail),
    'ERR_INVALID_ARG_VALUE');
}
function number(value, name, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number') throw R.invalidArgType(name, 'number', value);
  if (!Number.isInteger(value) || value < 0 || value > max) {
    fail('ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. Received ' + value, RangeError);
  }
  return value;
}
function requireString(name, value) {
  if (typeof value !== 'string') throw R.invalidArgType(name, 'string', value);
  return value;
}
function bytes(data, name = 'data') {
  if (Buffer.isBuffer(data)) return data;
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (R.builtins.util.types.isAnyArrayBuffer(data)) return Buffer.from(data);
  const kind = name.startsWith('options.') ? 'property' : 'argument';
  fail('ERR_INVALID_ARG_TYPE', 'The "' + name + '" ' + kind +
    ' must be an instance of Buffer, TypedArray, DataView, or ArrayBuffer. Received ' +
    R.received(data), TypeError);
}
function asEntry(value) {
  const item = entryData.get(value);
  if (!item) fail('ERR_INVALID_ARG_TYPE', 'Expected a ZipEntry', TypeError);
  return item;
}
function validateName(name) {
  if (name.length === 0) invalidMemberValue('filename', 'must not be empty', name);
  if (!A.safe(name)) invalidValue('filename', 'must be a non-empty relative member name');
}
function lookup(map, name) {
  requireString('name', name);
  if (!map.has(name)) {
    fail('ERR_ZIP_ENTRY_NOT_FOUND', 'no such entry ' + JSON.stringify(name) + ' in the archive');
  }
  return map.get(name);
}
function callback(fn) {
  if (typeof fn !== 'function') throw R.invalidArgType('callback', 'function', fn);
}
function normalizeOptions(options, fallback = EMPTY) {
  if (typeof options === 'string') options = { comment: options };
  if (options === undefined) options = {};
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw R.invalidArgType('options', 'object', options);
  }
  const { comment = fallback, baseOffset = 0 } = options;
  const data = comment instanceof Uint8Array ? Buffer.from(comment) :
    Buffer.from(requireString('options.comment', comment));
  if (data.length > 65535) archiveLimit();
  return { comment: data, baseOffset: number(baseOffset, 'options.baseOffset') };
}

// Legacy ZIP text uses CP437 if its bytes are neither tagged nor valid UTF-8.
const high437 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';
function text(input, flags = 0) {
  if ((flags & 2048) || isUtf8(input)) return input.toString('utf8');
  let result = '';
  for (const byte of input) result += byte < 128 ? String.fromCharCode(byte) : high437[byte - 128];
  return result;
}
function dosDate(stamp) {
  return new Date(1980 + (stamp >>> 25), ((stamp >>> 21 & 15) || 1) - 1,
    (stamp >>> 16 & 31) || 1, stamp >>> 11 & 31, stamp >>> 5 & 63, (stamp & 31) * 2);
}
function extraInfo(item, extra, central) {
  if (!extra.length) {
    if (central) item.extra = EMPTY;
    return;
  }
  const fields = [];
  if (!A.extras(extra, (tag, at, length) => {
    if (tag === 1) return;
    fields.push(extra.subarray(at - 4, at + length));
    // Prefer NTFS FILETIME precision to extended Unix seconds and finally
    // the older Info-ZIP timestamp. A central value wins an equal-priority tie.
    if (tag === 10 && !(item.priority >= 3)) {
      for (let i = at + 4; i + 4 <= at + length;) {
        const key = extra.readUInt16LE(i), width = extra.readUInt16LE(i + 2);
        i += 4;
        if (i + width > at + length) break;
        if (key === 1 && width >= 8) {
          const ticks = extra.readBigUInt64LE(i);
          item.modified = new Date(Number(ticks / 10000n) - 11644473600000);
          item.priority = 3;
        }
        i += width;
      }
    } else if (tag === 0x5455 && length >= 5 && (extra[at] & 1) && !(item.priority >= 2)) {
      item.modified = new Date(extra.readInt32LE(at + 1) * 1000);
      item.priority = 2;
    } else if (tag === 0x5855 && length >= 8 && !item.priority) {
      item.modified = new Date(extra.readInt32LE(at + 4) * 1000);
      item.priority = 1;
    }
    if (tag === 0x7075 && length >= 5 && extra[at] === 1 && central &&
        extra.readUInt32LE(at + 1) === zlib.crc32(item.nameBytes)) {
      const name = extra.subarray(at + 5, at + length);
      if (isUtf8(name)) item.name = name.toString('utf8');
    }
  })) malformed('invalid extra field length');
  if (central) item.extra = Buffer.concat(fields);
}
function makeMeta(filename, options, symlink = false) {
  const name = requireString('filename', filename);
  validateName(name);
  const nameBytes = Buffer.from(name);
  if (nameBytes.length > 65535) tooLarge('member name exceeds 65535 bytes');
  const commentBytes = options?.comment === undefined ? EMPTY :
    Buffer.from(requireString('options.comment', options.comment));
  if (commentBytes.length > 65535) tooLarge('entry comment exceeds 65535 bytes');
  symlink ||= options?.symlink === true;
  const directory = !symlink && name.endsWith('/');
  const mode = number(options?.mode ?? (directory ? 0o755 : symlink ? 0o777 : 0o644),
                      'options.mode', 0xffffffff) & 0o7777;
  const attrs = ((mode | (directory ? 0o40000 : symlink ? 0o120000 : 0o100000)) << 16) |
                (directory ? 16 : 0);
  const modified = options?.modified ?? new Date(Math.floor(Date.now() / 2000) * 2000);
  if (!R.builtins.util.types.isDate(modified)) {
    fail('ERR_INVALID_ARG_TYPE', 'The "options.modified" property must be an instance of Date', TypeError);
  }
  const ms = modified.getTime();
  const second = Math.floor(ms / 1000);
  const extra = ms % 2000 && second >= -2147483648 && second <= 2147483647 ?
    Buffer.from(A.timeExtra(second)) : EMPTY;
  const method = options?.method;
  if (method !== undefined && !['store', 'deflate', 'zstd'].includes(method)) {
    invalidValue('options.method', "must be 'deflate', 'store', or 'zstd'");
  }
  return { name, nameBytes, commentBytes, directory, symlink, mode, extra,
    modified, attrs, origin: 3, flags: 2048,
    method: directory || symlink || method === 'store' ? 0 : method === 'zstd' ? 93 : 8,
    crc: 0, stored: 0, size: 0, pending: false, streaming: false, data: null, handle: null };
}
function created(item, original, compressed) {
  if (compressed && compressed.length < original.length) item.data = compressed;
  else {
    item.method = 0;
    item.data = original;
  }
  item.size = original.length;
  item.stored = item.data.length;
  return new ZipEntry(internal, item);
}
function memberData(item, data) {
  const view = bytes(data);
  if (view.length && item.directory)
    invalidMemberValue('data', 'must be empty for a directory entry', data);
  // Store retains this exact view, including its bounds. Capture the CRC
  // before any async compression so later input mutations are detectable.
  item.crc = zlib.crc32(view);
  if (!view.length) item.method = 0;
  return view;
}
function codecName(method, compress) {
  switch (method) {
    case 8: return compress ? 'deflateRaw' : 'inflateRaw';
    case 93: return compress ? 'zstdCompress' : 'zstdDecompress';
    default: unsupported('compression method ' + method);
  }
}
function runCodec(name, data, options) {
  return new Promise((resolve, reject) => {
    zlib[name](data, options, (err, output) => err ? reject(err) : resolve(output));
  });
}

function centralMember(central, at, prefix) {
  let item;
  const problem = A.central(central, at, (flags, method, stamp, crc, stored, size, origin, attrs,
                                     offset, first, endName, endExtra, next) => {
    const nameBytes = Buffer.from(central.subarray(first, endName));
    const name = text(nameBytes, flags);
    validateName(name);
    const commentBytes = endExtra === next ? EMPTY : Buffer.from(central.subarray(endExtra, next));
    const mode = origin === 3 ? (attrs >>> 16) & 0o7777 : 0;
    const symlink = origin === 3 && (attrs >>> 28) === 10;
    item = { flags, method, stamp, crc: crc >>> 0, stored, size, origin, attrs, mode,
      symlink, name, nameBytes, commentBytes, modified: null, offset: prefix + offset,
      pending: false, streaming: false, data: null, handle: null };
    if (endName === endExtra) item.extra = EMPTY;
    else {
      extraInfo(item, central.subarray(endName, endExtra), true);
      validateName(item.name);
    }
    item.directory = item.name.endsWith('/');
    item.next = next;
  });
  if (problem) malformed(problem);
  return item;
}

// One bounded range reader drives views of a Buffer, asynchronous file reads
// and synchronous file reads. The index is checked before exposing members.
function* readIndex(length, memory, writable = false) {
  checkSize(length);
  const suffix = Math.min(65535 + 98, length);
  let tail = memory ?? (yield [length - suffix, suffix]);
  let count, start, size, prefix, comment;
  let extend;
  function found(n, pos, width, shift, at) {
    count = n; start = pos; size = width; prefix = shift;
    comment = Buffer.from(tail.subarray(at));
  }
  let problem = A.findEnd(tail, length, found, offset => { extend = offset; });
  if (extend !== undefined) {
    tail = yield [extend, length - extend];
    problem = A.findEnd(tail, length, found, () => {});
  }
  if (problem) malformed(problem);
  if (size > 256 * 1024 * 1024) archiveLimit();
  const central = yield [start, size];
  const entries = [];
  let at = 0, lastEnd = 0, ordered = true;
  for (let index = 0; index < count; ++index) {
    const item = centralMember(central, at, prefix);
    at = item.next;
    if (item.offset > start - 30) malformed('member overlaps the central directory');
    if (item.stored > start - item.offset - 30) malformed('member data is out of bounds');
    const base = memory ? item.offset : 0;
    const fixed = memory ?? (yield [item.offset, 30]);
    let span = A.localLength(fixed, base);
    // A read-only ZipFile can still list central metadata if a local
    // signature is missing. Bound the physical range, but never expose
    // payload bytes, local extras or a writable handle for that record.
    if (span < 0 && !memory && !writable) {
      item.invalidLocal = true;
      span = 30 + fixed.readUInt16LE(26) + fixed.readUInt16LE(28);
    }
    if (span < 30 || span > start - item.offset) malformed('invalid local record length');
    if (!item.invalidLocal) {
      const header = memory ?? Buffer.concat([fixed, yield [item.offset + 30, span - 30]]);
      problem = A.checkLocal(header, base, span, item.nameBytes, item.flags, item.method,
        item.crc | 0, item.stored, item.size);
      if (problem) malformed(problem);
      const extra = 30 + item.nameBytes.length;
      if (span > extra) extraInfo(item, header.subarray(base + extra, base + span), false);
    }
    item.payload = item.offset + span;
    item.end = item.payload + item.stored;
    if (item.end > start) malformed('member extends into the central directory');
    if (item.flags & 8) {
      const descriptor = yield [item.end, Math.min(24, start - item.end)];
      const wide = fixed.readUInt32LE(base + 18) === 0xffffffff ||
        fixed.readUInt32LE(base + 22) === 0xffffffff;
      const width = A.descriptorSize(descriptor, item.crc | 0, item.stored, item.size, wide);
      if (width < 0) malformed('invalid data descriptor');
      item.end += width;
    }
    if (memory) item.data = item.stored ? memory.subarray(item.payload, item.payload + item.stored) : EMPTY;
    if (item.offset < lastEnd) ordered = false;
    lastEnd = item.end;
    entries.push(item);
  }
  if (at !== size) malformed('unexpected data in central directory');
  // Sequential ranges have already been checked against the preceding end.
  // Only an out-of-order directory needs a separate physical ordering.
  if (!ordered) {
    let end = 0;
    for (const item of [...entries].sort((a, b) => a.offset - b.offset)) {
      if (item.offset < end) malformed('overlapping archive members');
      end = item.end;
    }
  }
  return { entries, comment, start, length };
}
function parseBuffer(buffer) {
  const input = bytes(buffer, 'buffer');
  const reader = readIndex(input.length, input);
  let step = reader.next();
  while (!step.done) {
    const [pos, length] = step.value;
    step = reader.next(input.subarray(pos, pos + length));
  }
  return step.value;
}
function readExactSync(fd, pos, length) {
  const out = Buffer.allocUnsafe(length);
  for (let done = 0; done < length;) {
    const n = fs.readSync(fd, out, done, length - done, pos + done);
    if (!n) malformed('unexpected end of file');
    done += n;
  }
  return out;
}
function io(action, ...args) {
  return new Promise((resolve, reject) => {
    action(...args, (err, result) => err ? reject(err) : resolve(result));
  });
}
async function readExact(fd, pos, length) {
  const out = Buffer.allocUnsafe(length);
  for (let done = 0; done < length;) {
    const n = await io(fs.read, fd, out, done, length - done, pos + done);
    if (!n) malformed('unexpected end of file');
    done += n;
  }
  return out;
}
function checkPending(item) {
  if (item.pending) stateError('this streaming entry has not finished serializing yet');
}
function readable(item, deferClosed = false) {
  checkPending(item);
  if (item.invalidLocal) malformed('invalid local file header signature');
  if (item.streaming) stateError('the content of a streaming entry is not available for reading');
  if (!deferClosed && item.handle?.closed) {
    stateError('cannot read a ZipEntry after its backing ZipFile has been closed');
  }
}
function rawSync(item) {
  readable(item);
  return item.data ? Buffer.from(item.data) : readExactSync(item.handle.fd, item.payload, item.stored);
}
async function raw(item, at = 0, length = item.stored) {
  readable(item);
  if (item.data) return Buffer.from(item.data.subarray(at, at + length));
  const handle = item.handle;
  const fd = descriptor.begin(handle.state);
  if (fd < 0) stateError('cannot read a ZipEntry after its backing ZipFile has been closed');
  try { return await readExact(fd, item.payload + at, length); }
  finally {
    if (descriptor.finish(handle.state)) handle.notify?.();
  }
}
function checkBound(item, options, compressed, streaming = false) {
  // The raw iterator validates its limit immediately, then acquires the
  // descriptor on its first next(). Closing between the two is legitimate.
  readable(item, compressed && streaming);
  // Metadata and raw bytes do not imply that this runtime can decode
  // the entry. Apply decoder guards to every decoded-content API.
  if (!compressed) {
    if (item.flags & 0x2041) unsupported('entry ' + JSON.stringify(item.name) + ' is encrypted');
    if (item.method !== 0 && item.method !== 8 && item.method !== 93) {
      unsupported('entry ' + JSON.stringify(item.name) + ' uses compression method ' + item.method);
    }
  }
  const explicit = options?.maxSize;
  const limit = streaming ? (explicit === undefined ? ZIP_LIMIT : explicit) : (explicit ?? maxContent);
  const size = compressed ? item.stored : item.size;
  if (size > limit) tooLarge('entry ' + JSON.stringify(item.name) + ' declares ' +
    size + (compressed ? ' compressed' : '') + ' bytes, exceeding the ' + limit + ' byte limit');
  // Stored lengths are known without allocating. A stream, however,
  // must still yield an available short prefix before reporting EOF.
  if (!streaming && !compressed && item.method === 0) verify(item, item.stored);
  if (!streaming && !compressed && item.stored > Math.max(limit, 256 * 1024 * 1024)) {
    tooLarge('compressed input exceeds the in-memory limit');
  }
}
function corrupt(item, message) {
  fail('ERR_ZIP_ENTRY_CORRUPT', 'ZIP entry is corrupt: entry ' + JSON.stringify(item.name) + ' ' + message);
}
function verify(item, size, crc, streaming = false) {
  if (size !== item.size) {
    if (streaming) corrupt(item, 'is truncated: got ' + size + ' of ' + item.size + ' bytes');
    corrupt(item, 'produced ' + size + ' bytes, expected ' + item.size);
  }
  if (crc !== undefined && crc !== item.crc) corrupt(item, 'failed CRC-32 verification');
}
function checkedContent(item, data, checkCRC) {
  verify(item, data.length, checkCRC ? zlib.crc32(data) : undefined);
  return data;
}
function decodeFailure(item, error) {
  if (error.code === 'ERR_ZIP_UNSUPPORTED_FEATURE') throw error;
  corrupt(item, error.message);
}
function decoderOptions(item) {
  // Never allocate on the basis of compressed input alone.
  return { maxOutputLength: Math.max(item.size, 1) };
}
function headerBytes(item, central, offset = 0, flags = item.flags) {
  // Created entries retain the caller's Date. Read it only at serialization
  // so changes before writing (including invalid dates) are observable.
  let stamp = item.stamp;
  if (stamp === undefined) {
    const modified = item.modified;
    const year = modified.getFullYear();
    if (Number.isNaN(year)) invalidMemberValue('modified', 'must be a valid Date', modified);
    stamp = A.timestamp(year, modified.getMonth() + 1, modified.getDate(),
      modified.getHours(), modified.getMinutes(), modified.getSeconds());
  }
  const record = A.header(central, item.nameBytes, item.extra, item.commentBytes, flags,
    item.method, stamp, item.crc | 0, item.stored, item.size, item.origin, item.attrs | 0,
    number(offset, 'localOffset'));
  if (!record.length) tooLarge('the entry extra fields must not exceed 65535 bytes');
  return Buffer.from(record);
}
function* rawChunksSync(item) {
  readable(item);
  if (item.data) {
    if (item.data.length) yield item.data;
    return;
  }
  for (let pos = 0; pos < item.stored; pos += 65536) {
    const width = Math.min(65536, item.stored - pos);
    yield readExactSync(item.handle.fd, item.payload + pos, width);
  }
}
async function* rawChunks(item) {
  readable(item);
  if (item.data) {
    if (item.data.length) yield item.data;
    return;
  }
  for (let pos = 0; pos < item.stored; pos += 65536) {
    yield await raw(item, pos, Math.min(65536, item.stored - pos));
  }
}
async function* transcode(source, method, compress) {
  if (!method) { yield* source; return; }
  const codec = codecName(method, compress);
  const transform = zlib['create' + codec[0].toUpperCase() + codec.slice(1)]();
  const input = Readable.from(source, { objectMode: false });
  input.once('error', error => transform.destroy(error));
  input.pipe(transform);
  try { yield* transform; }
  finally { input.destroy(); transform.destroy(); }
}
async function* contentChunks(item, options) {
  checkBound(item, options, false, true);
  let size = 0, crc = options?.verify === false ? undefined : 0;
  try {
    for await (const chunk of transcode(rawChunks(item), item.method, false)) {
      size += chunk.length;
      if (size > item.size) corrupt(item, 'inflates beyond its declared size of ' + item.size + ' bytes');
      if (crc !== undefined) crc = zlib.crc32(chunk, crc);
      yield chunk;
    }
  } catch (error) {
    if (error.code === 'ERR_INVALID_STATE' || error.code === 'ERR_ZIP_ENTRY_CORRUPT') throw error;
    decodeFailure(item, error);
  }
  verify(item, size, crc, true);
}
async function* feed(item) {
  for await (const part of item.source) {
    if (!R.builtins.util.types.isUint8Array(part)) throw R.invalidArgType('chunk', 'Uint8Array', part);
    const chunk = part;
    item.size = checkSize(item.size + chunk.length);
    item.crc = zlib.crc32(chunk, item.crc);
    if (chunk.length) yield chunk;
  }
}
async function* serializeStream(item) {
  if (item.started) stateError('a streaming entry can only be serialized once');
  item.started = true;
  try {
    yield headerBytes(item, false);
    for await (const chunk of transcode(feed(item), item.method, true)) {
      item.stored = checkSize(item.stored + chunk.length);
      yield chunk;
    }
    item.pending = false;
    yield Buffer.from(A.descriptor(item.crc | 0, item.stored, item.size));
  } finally {
    if (item.pending) await releaseAsync(item);
  }
}
function takeSource(item) {
  const source = item.source;
  if (source != null) {
    item.source = null;
    item.started = true;
  }
  return source;
}
async function releaseAsync(item) {
  const source = takeSource(item);
  if (typeof source?.[Symbol.asyncDispose] === 'function') await source[Symbol.asyncDispose]();
  else if (typeof source?.destroy === 'function') source.destroy();
  else if (typeof source?.return === 'function') await source.return();
}
class ZipEntry {
  constructor(key = undefined, item) {
    if (key !== internal) fail('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor', TypeError);
    entryData.set(this, item);
  }
  static read(...args) {
    warn();
    return (function* () {
      for (const item of parseBuffer(args[0]).entries) yield new ZipEntry(internal, item);
    })();
  }
  static async create(...args) {
    warn();
    const item = makeMeta(args[0], args[2]);
    const data = memberData(item, args[1]);
    const encoded = item.method ? await runCodec(codecName(item.method, true), data) : null;
    return created(item, data, encoded);
  }
  static createSync(...args) {
    warn();
    const item = makeMeta(args[0], args[2]);
    const data = memberData(item, args[1]);
    const encoded = item.method ? zlib[codecName(item.method, true) + 'Sync'](data) : null;
    return created(item, data, encoded);
  }
  static createStream(...args) {
    warn();
    const item = makeMeta(args[0], args[2]);
    if (item.directory) invalidValue('filename', 'cannot be a directory for a streaming entry');
    item.flags |= 8;
    item.pending = item.streaming = true;
    item.source = args[1];
    return new ZipEntry(internal, item);
  }
  static createSymlink(...args) {
    warn();
    const target = requireString('target', args[1]);
    validateName(target);
    const item = makeMeta(args[0], args[2], true);
    return created(item, memberData(item, Buffer.from(target)), null);
  }
  get name() { return asEntry(this).name; }
  get nameBuffer() { return Buffer.from(asEntry(this).nameBytes); }
  get method() { return asEntry(this).method; }
  get compressed() { return this.method !== 0; }
  get flags() { return asEntry(this).flags; }
  get crc32() { const item = asEntry(this); checkPending(item); return item.crc; }
  get size() { const item = asEntry(this); checkPending(item); return item.size; }
  get compressedSize() { const item = asEntry(this); checkPending(item); return item.stored; }
  get modified() {
    const item = asEntry(this);
    if (item.stamp === undefined) return item.modified;
    return item.modified ? new Date(item.modified.getTime()) : dosDate(item.stamp);
  }
  get mode() { return asEntry(this).mode; }
  get isDirectory() { return asEntry(this).directory; }
  get isSymlink() { return asEntry(this).symlink; }
  get isFile() { return !this.isDirectory && !this.isSymlink; }
  get comment() { const item = asEntry(this); return text(item.commentBytes, item.flags); }
  async rawContent(options) {
    const item = asEntry(this);
    checkBound(item, options, true);
    return raw(item);
  }
  rawContentSync(options) {
    const item = asEntry(this);
    checkBound(item, options, true);
    return rawSync(item);
  }
  rawContentIterator(options) {
    const item = asEntry(this);
    checkBound(item, options, true, true);
    return rawChunks(item);
  }
  async content(options) {
    const item = asEntry(this);
    checkBound(item, options, false);
    const input = await raw(item);
    let result = input;
    if (item.method) {
      try { result = await runCodec(codecName(item.method, false), input, decoderOptions(item)); }
      catch (error) { decodeFailure(item, error); }
    }
    return checkedContent(item, result, options?.verify !== false);
  }
  contentSync(options) {
    const item = asEntry(this);
    checkBound(item, options, false);
    const input = rawSync(item);
    let result = input;
    if (item.method) {
      try { result = zlib[codecName(item.method, false) + 'Sync'](input, decoderOptions(item)); }
      catch (error) { decodeFailure(item, error); }
    }
    return checkedContent(item, result, options?.verify !== false);
  }
  contentIterator(options) {
    const item = asEntry(this);
    // A pending or spent source is rejected immediately. File descriptors
    // are acquired only on the first next(), after the iterator is returned.
    readable(item, true);
    return contentChunks(item, options);
  }
  *[Symbol.iterator]() {
    const item = asEntry(this);
    if (item.streaming) stateError('a streaming entry cannot be serialized synchronously');
    readable(item);
    item.flags &= ~8;
    yield headerBytes(item, false);
    yield* rawChunksSync(item);
  }
  async *[Symbol.asyncIterator]() {
    const item = asEntry(this);
    if (item.streaming) return yield* serializeStream(item);
    readable(item);
    item.flags &= ~8;
    yield headerBytes(item, false);
    yield* rawChunks(item);
  }
  [Symbol.dispose]() {
    const source = takeSource(asEntry(this));
    if (typeof source?.destroy === 'function') source.destroy();
    else if (typeof source?.return === 'function') source.return();
  }
  async [Symbol.asyncDispose]() { await releaseAsync(asEntry(this)); }
}
function* indexChunks(records, start, comment) {
  // Accumulate positions before subtracting the start, as on the public
  // stream. The distinction is observable near Number.MAX_SAFE_INTEGER.
  let position = start;
  for (const record of records) {
    position += record.length;
    yield record;
  }
  const trailer = A.trailer(records.length, checkSize(position - start), start, comment);
  if (!trailer.length) archiveLimit();
  const end = Buffer.from(trailer);
  // The trailer may be wide because of either its count or a logical
  // offset. Preserve the three separate records in the public iterator.
  if (end.length > 22 + comment.length) {
    yield end.subarray(0, 56);
    yield end.subarray(56, 76);
    yield end.subarray(76);
  } else yield end;
}
function* encodeSync(entries, options) {
  const { comment, baseOffset } = normalizeOptions(options);
  let cursor = baseOffset;
  const records = [];
  const iterator = entries[Symbol.iterator]();
  let done = false, entry;
  try {
    for (;;) {
      const step = iterator.next();
      if (step.done) { done = true; break; }
      entry = step.value;
      const item = asEntry(entry);
      const start = cursor;
      for (const chunk of entry) {
        cursor += chunk.length;
        yield chunk;
      }
      records.push(headerBytes(item, true, start));
      entry = null;
    }
    yield* indexChunks(records, cursor, comment);
  } finally {
    if (!done) {
      entry?.[Symbol.dispose]?.();
      // Synchronous collections already own their entries. Closing the
      // collection early would strand sources in its unvisited tail.
      for (let step = iterator.next(); !step.done; step = iterator.next()) {
        step.value?.[Symbol.dispose]?.();
      }
    }
  }
}
const regularAsyncEntry = ZipEntry.prototype[Symbol.asyncIterator];
const regularSyncEntry = ZipEntry.prototype[Symbol.iterator];
async function* encode(entries, options) {
  const { comment, baseOffset } = normalizeOptions(options);
  let cursor = baseOffset;
  const records = [];
  const asyncSource = entries[Symbol.asyncIterator] !== undefined;
  const iterator = asyncSource ? entries[Symbol.asyncIterator]() : entries[Symbol.iterator]();
  let done = false, entry;
  try {
    for (;;) {
      const step = asyncSource ? await iterator.next() : iterator.next();
      if (step.done) { done = true; break; }
      entry = step.value;
      const item = asEntry(entry);
      const start = cursor;
      // In-memory entries need no asynchronous I/O. A caller-provided
      // iterator still receives control, as do file and streaming entries.
      if (item.data && entry[Symbol.asyncIterator] === regularAsyncEntry &&
          entry[Symbol.iterator] === regularSyncEntry) {
        for (const chunk of entry) {
          cursor += chunk.length;
          yield chunk;
        }
      } else {
        for await (const chunk of entry) {
          cursor += chunk.length;
          yield chunk;
        }
      }
      records.push(headerBytes(item, true, start));
      entry = null;
    }
    yield* indexChunks(records, cursor, comment);
  } finally {
    if (!done) {
      await entry?.[Symbol.asyncDispose]?.();
      if (asyncSource) {
        await iterator.return?.();
      } else {
        for (let step = iterator.next(); !step.done; step = iterator.next()) {
          await step.value?.[Symbol.asyncDispose]?.();
        }
      }
    }
  }
}
function archiveStream(entries, options) {
  return Readable.from(encode(entries, options), { objectMode: false });
}
class ZipBuffer {
  #entries = new Map();
  #comment;
  constructor(buffer) {
    warn();
    const index = parseBuffer(buffer);
    this.#comment = index.comment;
    for (const item of index.entries) this.addEntry(new ZipEntry(internal, item));
  }
  get writable() { return true; }
  get size() { return this.#entries.size; }
  get comment() { return text(this.#comment); }
  has(name) { return this.#entries.has(requireString('name', name)); }
  get(name) { return lookup(this.#entries, name); }
  keys() { return this.#entries.keys(); }
  values() { return this.#entries.values(); }
  entries() { return this.#entries.entries(); }
  [Symbol.iterator]() { return this.entries(); }
  get [Symbol.toStringTag]() { return 'ZipBuffer'; }
  forEach(fn, receiver) {
    callback(fn);
    for (const [name, entry] of this) fn.call(receiver === undefined ? this : receiver, entry, name, this);
  }
  addEntry(entry) {
    this.#entries.set(asEntry(entry).name, entry);
    return entry;
  }
  addSync(filename, data, options) {
    return this.addEntry(ZipEntry.createSync(filename, data, options));
  }
  async add(filename, data, options) {
    return this.addEntry(await ZipEntry.create(filename, data, options));
  }
  delete(name) { return this.#entries.delete(requireString('name', name)); }
  clear() { this.#entries.clear(); }
  async toBuffer(options) {
    const chunks = [];
    for await (const chunk of encode(this.values(), normalizeOptions(options, this.#comment))) {
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  toBufferSync(options) {
    return Buffer.concat([...encodeSync(this.values(), normalizeOptions(options, this.#comment))]);
  }
  [Symbol.dispose]() { this.clear(); }
}
// A ZipFile retains the descriptor, not the archive payload. A paused
// iterator holds no active read; each new range has to acquire the handle.
// Keep host leases on the component-wise no-follow path. Virtual descriptors
// are owned by their mounted provider and must never be passed to host I/O.
const lease = {
  open(path, flags) {
    const pending = R.openVirtualArchive?.(path, flags, false);
    return pending ? pending.then(virtual => ({ fd: virtual.fd, virtual })) : R.fsLease.open(path, flags);
  },
  openSync(path, flags) {
    const virtual = R.openVirtualArchive?.(path, flags, true);
    return virtual ? { fd: virtual.fd, virtual } : R.fsLease.openSync(path, flags);
  },
  close: file => file.virtual ? file.virtual.close() : R.fsLease.close(file),
  closeSync: file => file.virtual ? file.virtual.closeSync() : R.fsLease.closeSync(file),
};
const cleanupArchive = new FinalizationRegistry(file => {
  try { lease.closeSync(file); }
  catch (error) { if (error.code !== 'EBADF') process.emitWarning(error); }
});
function archiveFlags(options) {
  const writable = options?.writable ?? false;
  if (typeof writable !== 'boolean') throw R.invalidArgType('options.writable', 'boolean', writable);
  return { writable, flags: fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK |
    (writable ? fs.constants.O_RDWR : fs.constants.O_RDONLY) };
}
function sourcePath(filename) {
  const { path, url } = R.builtins;
  if (url?.URL && filename instanceof url.URL) filename = url.fileURLToPath(filename);
  if (filename instanceof Uint8Array) {
    if (!isUtf8(filename)) unsupported('non-UTF-8 archive path');
    filename = Buffer.from(filename).toString();
  }
  requireString('path', filename);
  if (!filename || filename.includes('\0')) invalidValue('path', 'must be a valid file name');
  if (filename.split(/[\\/]/).includes('..')) unsupported('parent reference in source path');
  const absolute = path.resolve(filename);
  return { absolute, parent: path.dirname(absolute) };
}
async function checkedSource(filename) {
  const { absolute, parent } = sourcePath(filename);
  if (await fs.promises.realpath(parent) !== parent) unsupported('symbolic link in source path');
  return absolute;
}
function checkRegular(stat) {
  if (!stat.isFile()) unsupported('archive input must be a regular file');
  return checkSize(stat.size);
}
async function writeAll(fd, offset, buffer) {
  for (let written = 0; written < buffer.length;) {
    const count = await io(fs.write, fd, buffer, written, buffer.length - written, offset + written);
    if (!count) fail('EIO', 'ZIP write made no progress');
    written += count;
  }
}
function writeAllSync(fd, offset, buffer) {
  for (let written = 0; written < buffer.length;) {
    const count = fs.writeSync(fd, buffer, written, buffer.length - written, offset + written);
    if (!count) fail('EIO', 'ZIP write made no progress');
    written += count;
  }
}
function archiveRecord(item, offset = item.offset, payload = item.payload) {
  return { item, offset, payload, flags: item.flags, entry: null };
}
function entryFor(record) {
  return record.entry ??= new ZipEntry(internal, record.item);
}
function* directoryRecords(records, start, comment, handle) {
  const headers = [];
  for (const [name, { item, offset, payload, flags }] of records) {
    const header = headerBytes(item, true, offset, flags);
    headers.push(header);
    // Build the next index on the private copy. New lookups must read
    // persisted bytes, even if the caller later modifies its input Buffer.
    const next = centralMember(header, 0, 0);
    next.handle = handle;
    next.payload = payload;
    records.set(name, archiveRecord(next));
  }
  yield* indexChunks(headers, start, comment);
}
function openArchiveSync(filename, options) {
  const { writable, flags } = archiveFlags(options);
  const { absolute, parent } = sourcePath(filename);
  if (fs.realpathSync(parent) !== parent) unsupported('symbolic link in source path');
  const file = lease.openSync(absolute, flags);
  try {
    const size = checkRegular(fs.fstatSync(file.fd));
    const reader = readIndex(size, undefined, writable);
    let step = reader.next();
    while (!step.done) step = reader.next(readExactSync(file.fd, ...step.value));
    return new ZipFile(internal, file, step.value, writable);
  } catch (error) {
    lease.closeSync(file);
    throw error;
  }
}
async function openArchive(filename, options) {
  const { writable, flags } = archiveFlags(options);
  const file = await lease.open(await checkedSource(filename), flags);
  try {
    const size = checkRegular(await io(fs.fstat, file.fd));
    const reader = readIndex(size, undefined, writable);
    let step = reader.next();
    while (!step.done) step = reader.next(await readExact(file.fd, ...step.value));
    return new ZipFile(internal, file, step.value, writable);
  } catch (error) {
    await lease.close(file);
    throw error;
  }
}
class ZipFile {
  #file;
  #handle;
  #records = new Map();
  #comment;
  #writable;
  #start;
  #length;
  #closing = false;
  #closed;
  #tail = Promise.resolve();
  #pending = 0;
  constructor(key = undefined, file, index, writable) {
    if (key !== internal) fail('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor', TypeError);
    this.#file = file;
    this.#handle = { fd: file.fd, state: descriptor.create(file.fd), closed: false };
    cleanupArchive.register(this.#handle, file, this.#handle);
    this.#comment = index.comment;
    this.#writable = writable;
    this.#start = index.start;
    this.#length = index.length;
    for (const item of index.entries) {
      item.handle = this.#handle;
      this.#records.set(item.name, archiveRecord(item));
    }
  }
  static open(...args) { warn(); return openArchive(...args); }
  static openSync(...args) { warn(); return openArchiveSync(...args); }
  get writable() { return this.#writable; }
  get comment() { return text(this.#comment); }
  #assertOpen() {
    if (this.#closing) stateError('the ZipFile has been closed');
  }
  #writableNow(sync) {
    if (!this.#writable) fail('ERR_ZIP_NOT_WRITABLE', 'this archive was not opened for writing', TypeError);
    this.#assertOpen();
    if (sync) this.#assertIdle();
  }
  #assertIdle() {
    if (this.#pending) stateError('a ZipFile mutation is still pending');
  }
  #enqueue(fn) {
    ++this.#pending;
    const result = this.#tail.then(fn).finally(() => { --this.#pending; });
    this.#tail = result.then(() => {}, () => {});
    return result;
  }
  has(name) {
    this.#assertOpen();
    return this.#records.has(requireString('name', name));
  }
  getSync(name) {
    this.#assertOpen();
    this.#assertIdle();
    return entryFor(lookup(this.#records, name));
  }
  async get(name) {
    this.#assertOpen();
    return entryFor(lookup(this.#records, name));
  }
  async stream(name, options) {
    const entry = await this.get(name);
    return Readable.from(entry.contentIterator(options), { objectMode: false });
  }
  get size() { this.#assertOpen(); return this.#records.size; }
  keys() { this.#assertOpen(); return this.#records.keys(); }
  *valuesSync() { for (const name of this.keys()) yield this.getSync(name); }
  *entriesSync() { for (const name of this.keys()) yield [name, this.getSync(name)]; }
  *values() { for (const name of this.keys()) yield this.get(name); }
  *entries() { for (const name of this.keys()) yield [name, this.get(name)]; }
  [Symbol.iterator]() { return this.entries(); }
  async *[Symbol.asyncIterator]() { for (const promise of this.values()) yield await promise; }
  get [Symbol.toStringTag]() { return 'ZipFile'; }
  forEach(fn, receiver) {
    callback(fn);
    for (const [name, promise] of this.entries()) {
      fn.call(receiver === undefined ? this : receiver, promise, name, this);
    }
  }
  forEachSync(fn, receiver) {
    callback(fn);
    for (const [name, entry] of this.entriesSync()) {
      fn.call(receiver === undefined ? this : receiver, entry, name, this);
    }
  }
  compact(comment) {
    this.#assertOpen();
    // Capture membership when compact() is called. Updates append member
    // data, so existing offsets remain readable until the archive closes.
    const entries = Array.from(this.#records.values(), entryFor);
    return archiveStream(entries, { comment: comment ?? this.#comment });
  }
  compactSync(comment) {
    this.#assertOpen();
    this.#assertIdle();
    return Buffer.concat([...encodeSync(this.valuesSync(), { comment: comment ?? this.#comment })]);
  }
  #install(records, start, end, entry, payload) {
    if (entry) {
      const item = asEntry(entry);
      if (item.streaming) {
        item.handle = this.#handle;
        item.offset = this.#start;
        item.payload = payload;
        item.source = null;
        item.streaming = false;
        item.flags &= ~8;
      }
    }
    // Preserve live keys() iterators across a successful rewrite.
    for (const name of this.#records.keys()) {
      if (!records.has(name)) this.#records.delete(name);
    }
    for (const [name, record] of records) this.#records.set(name, record);
    this.#start = start;
    this.#length = end;
    return entry ?? true;
  }
  // Only overwrite the previous central directory. Keep its bytes until all
  // writes and the final truncate have succeeded so a failing source can be
  // rolled back without modifying the earlier members.
  async #update(entry, removed) {
    const records = new Map(this.#records);
    if (!entry && !records.delete(removed)) return false;
    const fd = this.#file.fd;
    const old = await readExact(fd, this.#start, this.#length - this.#start);
    let pos = this.#start, payload;
    try {
      if (entry) {
        const item = asEntry(entry);
        for await (const chunk of entry) {
          const next = checkSize(pos + chunk.length);
          await writeAll(fd, pos, chunk);
          pos = next;
          payload ??= pos;
        }
        records.set(item.name, archiveRecord(item, this.#start, payload));
      }
      const start = pos;
      for (const chunk of directoryRecords(records, start, this.#comment, this.#handle)) {
        await writeAll(fd, pos, chunk);
        pos += chunk.length;
      }
      await io(fs.ftruncate, fd, pos);
      return this.#install(records, start, pos, entry, payload);
    } catch (error) {
      try {
        await writeAll(fd, this.#start, old);
        await io(fs.ftruncate, fd, this.#length);
      } catch (restore) { throw new AggregateError([error, restore], 'Failed to restore ZIP index'); }
      throw error;
    }
  }
  #updateSync(entry, removed) {
    const records = new Map(this.#records);
    if (!entry && !records.delete(removed)) return false;
    const fd = this.#file.fd;
    const old = readExactSync(fd, this.#start, this.#length - this.#start);
    let pos = this.#start, payload;
    try {
      if (entry) {
        const item = asEntry(entry);
        for (const chunk of entry) {
          const next = checkSize(pos + chunk.length);
          writeAllSync(fd, pos, chunk);
          pos = next;
          payload ??= pos;
        }
        records.set(item.name, archiveRecord(item, this.#start, payload));
      }
      const start = pos;
      for (const chunk of directoryRecords(records, start, this.#comment, this.#handle)) {
        writeAllSync(fd, pos, chunk);
        pos += chunk.length;
      }
      fs.ftruncateSync(fd, pos);
      return this.#install(records, start, pos, entry);
    } catch (error) {
      try {
        writeAllSync(fd, this.#start, old);
        fs.ftruncateSync(fd, this.#length);
      } catch (restore) { throw new AggregateError([error, restore], 'Failed to restore ZIP index'); }
      throw error;
    }
  }
  async addEntry(entry) {
    this.#writableNow(false);
    asEntry(entry);
    return this.#enqueue(() => this.#update(entry));
  }
  addEntrySync(entry) {
    this.#writableNow(true);
    asEntry(entry);
    return this.#updateSync(entry);
  }
  async add(filename, data, options) {
    this.#writableNow(false);
    return this.#enqueue(async () => this.#update(await ZipEntry.create(filename, data, options)));
  }
  addSync(filename, data, options) {
    this.#writableNow(true);
    return this.#updateSync(ZipEntry.createSync(filename, data, options));
  }
  async delete(name) {
    this.#writableNow(false);
    requireString('name', name);
    return this.#enqueue(() => this.#update(null, name));
  }
  deleteSync(name) {
    this.#writableNow(true);
    return this.#updateSync(null, requireString('name', name));
  }
  #release() {
    this.#handle.closed = true;
    this.#records.clear();
    cleanupArchive.unregister(this.#handle);
    descriptor.release(this.#handle.state);
  }
  close() {
    if (this.#closing) return this.#closed ?? Promise.resolve();
    this.#closing = true;
    this.#closed = this.#tail.then(async () => {
      if (descriptor.close(this.#handle.state)) {
        await new Promise(resolve => { this.#handle.notify = resolve; });
      }
      this.#release();
      try { await lease.close(this.#file); }
      finally { descriptor.closed(this.#handle.state); }
    });
    return this.#closed;
  }
  closeSync() {
    if (this.#closing) return;
    this.#assertIdle();
    if (descriptor.transferStatus(this.#handle.state) === 'busy') {
      stateError('cannot synchronously close a ZipFile while an asynchronous read is still in flight');
    }
    this.#closing = true;
    descriptor.close(this.#handle.state);
    this.#release();
    try { lease.closeSync(this.#file); }
    finally { descriptor.closed(this.#handle.state); }
  }
  [Symbol.dispose]() { this.closeSync(); }
  [Symbol.asyncDispose]() { return this.close(); }
}

// Caller-selected source files only. Do not follow symlink components or
// interpret an archive key as a path. Directory entries have no payload.
async function* diskEntries(files, follow) {
  const { promises, constants } = fs;
  for await (const pair of files) {
    const source = requireString('sourcePath', pair[0]);
    const name = requireString('name', pair[1]);
    validateName(name);
    const absolute = await checkedSource(source);
    const stat = await promises.lstat(absolute);
    const options = { mode: stat.mode & 0o7777, modified: stat.mtime };
    if (stat.isSymbolicLink()) {
      if (follow) unsupported('following a symbolic link source');
      yield ZipEntry.createSymlink(name, await promises.readlink(absolute), options);
      continue;
    }
    if (stat.isDirectory()) {
      yield ZipEntry.createSync(name.endsWith('/') ? name : name + '/', EMPTY, options);
      continue;
    }
    checkRegular(stat);
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
    const virtual = R.virtualRoute?.(absolute);
    const handle = virtual ?
      await promises.open(absolute, flags) : await R.fsLease.openFile(absolute, flags);
    let sourceStream;
    try {
      const current = await handle.stat();
      checkRegular(current);
      if ((stat.dev !== current.dev || stat.ino !== current.ino) &&
          !(virtual && R.sameVirtualFile(stat, current))) stateError('the source file changed during open');
      sourceStream = handle.createReadStream({ autoClose: false });
      yield ZipEntry.createStream(name, sourceStream, { mode: current.mode & 0o7777, modified: current.mtime });
    } finally {
      sourceStream?.destroy();
      await handle.close();
    }
  }
}
function zipFiles(files, options) {
  const follow = options?.followSymlinks ?? true;
  if (typeof follow !== 'boolean') throw R.invalidArgType('options.followSymlinks', 'boolean', follow);
  return archiveStream(diskEntries(files, follow), options);
}

function experimental(fn) {
  return function (...args) { warn(); return fn(...args); };
}
// Opening an archive for a VFS mount does not opt the application into
// the public zlib ZIP API or consume that API's first-use warning.
R.openZipForVfs = openArchiveSync;
const zipAPI = {
  ZipEntry, ZipBuffer, ZipFile, zipFiles: experimental(zipFiles),
  createZipArchive: experimental(archiveStream),
  createZipArchiveSync: experimental(encodeSync),
  getMaxZipContentSize: experimental(() => maxContent),
  setMaxZipContentSize: experimental(size => { maxContent = number(size, 'size'); }),
};
for (const [name, value] of Object.entries(zipAPI)) {
  Object.defineProperty(zlib, name, { value, enumerable: true, configurable: true });
}
