// The virtual filesystem is opt-in. Paths in a memory provider always stay
// in that provider, including absolute symlink targets and failed lookups.
const V = R.virtualFsCore;
const U = R.virtualFsUtils;
const fs = R.builtins.fs;
const path = { ...R.builtins.path.posix };
const C = fs.constants;
const kAccess = Symbol('kAccess');
const kCursor = Symbol('kCursor');
const kRoot = Symbol('kRoot');
const kReserved = Symbol('reserved');
const kLoadLayer = Symbol('kLoadLayer');
const layers = new Map();
let rootVolume, nextLayer = 1;
function unimplemented(method) {
  throw R.codedError(new Error('The ' + method + ' method is not implemented'), 'ERR_METHOD_NOT_IMPLEMENTED');
}
function invalidState(reason) {
  return R.codedError(new Error('Invalid state: ' + reason), 'ERR_INVALID_STATE');
}
function ioError(code, syscall, file) {
  const errno = -R.builtins.os.constants.errno[code];
  const detail = R.builtins.util.getSystemErrorMessage(errno);
  if (code === 'EBADF') file = undefined;
  const suffix = file === undefined ? '' : " '" + file + "'";
  const error = new Error(code + ': ' + detail + ', ' + syscall + suffix);
  Object.assign(error, { errno, syscall, code });
  if (file !== undefined) error.path = file;
  return error;
}
const errors = {};
for (const code of ['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EISDIR', 'EBADF', 'EEXIST',
                    'EROFS', 'EINVAL', 'ELOOP', 'EACCES', 'EBUSY', 'EXDEV']) {
  errors['create' + code] = (syscall, file) => ioError(code, syscall, file);
}

// Use the same Stats classes, accessors and date conversions as host fs.
let nextInode = 1;
function makeStats(type, size, defaults, options = {}) {
  const now = Date.now();
  const fields = [
    4085, type | (options.mode ?? defaults),
    type === C.S_IFREG ? (options.nlink ?? 1) : 1,
    options.uid ?? process.getuid?.() ?? 0, options.gid ?? process.getgid?.() ?? 0,
    0, 4096, nextInode++, size, Math.ceil(size / 512),
  ];
  for (const key of ['atimeMs', 'mtimeMs', 'ctimeMs', 'birthtimeMs']) {
    const ms = options[key] ?? now;
    const seconds = Math.floor(ms / 1000);
    fields.push(seconds, Math.trunc((ms - 1000 * seconds) * 1e6));
  }
  return U.getStatsFromBinding(options.bigint ? BigInt64Array.from(fields, BigInt) : new Float64Array(fields));
}
const stats = {
  createFileStats(size, options) { return makeStats(C.S_IFREG, size, 0o644, options); },
  createDirectoryStats(options) { return makeStats(C.S_IFDIR, 4096, 0o755, options); },
  createSymlinkStats(size, options) { return makeStats(C.S_IFLNK, size, 0o777, options); },
  createZeroStats(options) {
    return U.getStatsFromBinding(options?.bigint ? new BigInt64Array(18) : new Float64Array(18));
  },
};
function decodeOpenFlags(value) {
  const mask = typeof value === 'number' ? value : U.flags(value);
  const access = mask & (C.O_WRONLY | C.O_RDWR);
  return {
    __proto__: null,
    readable: access !== C.O_WRONLY, writable: access !== C.O_RDONLY,
    create: !!(mask & C.O_CREAT), exclusive: !!(mask & C.O_EXCL),
    truncate: !!(mask & C.O_TRUNC), append: !!(mask & C.O_APPEND),
  };
}
function describeAccess(access) {
  if (!access.append && !access.truncate) return access.writable ? 'r+' : 'r';
  return (access.append ? 'a' : 'w') + (access.exclusive ? 'x' : '') +
    (access.readable && access.writable ? '+' : '');
}
function currentOffset(position) {
  return position == null || position === -1;
}
function checkOpen(handle, op) {
  if (handle.closed) throw ioError('EBADF', op);
}
function encodeContent(content, options) {
  const encoding = typeof options === 'string' ? options : options?.encoding;
  return encoding ? content.toString(encoding) : Buffer.from(content);
}
function asBytes(value, options) {
  if (typeof value === 'string') return Buffer.from(value, options?.encoding);
  if (ArrayBuffer.isView(value) && !Buffer.isBuffer(value))
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return value;
}
class VirtualFileHandle {
  #path;
  #flags;
  #mode;
  constructor(file, flags, mode) {
    const access = this[kAccess] = decodeOpenFlags(flags);
    this.#path = file;
    this.#flags = typeof flags === 'number' ? describeAccess(access) : flags;
    this.#mode = mode ?? 0o644;
    this[kCursor] = V.cursor(access.readable, access.writable, access.append);
  }
  get path() { return this.#path; }
  get flags() { return this.#flags; }
  get mode() { return this.#mode; }
  get position() { return V.position(this[kCursor]); }
  set position(value) { V.seek(this[kCursor], value); }
  get closed() { return V.closed(this[kCursor]); }
  async read() { checkOpen(this, 'read'); unimplemented('read'); }
  readSync() { checkOpen(this, 'read'); unimplemented('readSync'); }
  async write() { checkOpen(this, 'write'); unimplemented('write'); }
  writeSync() { checkOpen(this, 'write'); unimplemented('writeSync'); }
  async readFile() { checkOpen(this, 'read'); unimplemented('readFile'); }
  readFileSync() { checkOpen(this, 'read'); unimplemented('readFileSync'); }
  async writeFile() { checkOpen(this, 'write'); unimplemented('writeFile'); }
  writeFileSync() { checkOpen(this, 'write'); unimplemented('writeFileSync'); }
  async stat() { checkOpen(this, 'fstat'); unimplemented('stat'); }
  statSync() { checkOpen(this, 'fstat'); unimplemented('statSync'); }
  async truncate() { checkOpen(this, 'ftruncate'); unimplemented('truncate'); }
  truncateSync() { checkOpen(this, 'ftruncate'); unimplemented('truncateSync'); }
  chmodSync() {}
  async chmod(mode) { this.chmodSync(mode); }
  async chown() {}
  utimesSync() {}
  async utimes(atime, mtime) { this.utimesSync(atime, mtime); }
  async datasync() {}
  async sync() {}
  async #vector(buffers, position, write) {
    let total = 0;
    const key = write ? 'bytesWritten' : 'bytesRead';
    for (const buffer of buffers) {
      const at = position == null ? null : position + total;
      const result = await this[write ? 'write' : 'read'](buffer, 0, buffer.byteLength, at);
      total += result[key];
      if (result[key] < buffer.byteLength) break;
    }
    return { __proto__: null, [key]: total, buffers };
  }
  async readv(buffers, position) { return this.#vector(buffers, position, false); }
  async writev(buffers, position) { return this.#vector(buffers, position, true); }
  async appendFile(data, options) {
    const bytes = asBytes(data, options);
    await this.write(bytes, 0, bytes.byteLength, null);
  }
  readableWebStream() { unimplemented('readableWebStream'); }
  readLines() { unimplemented('readLines'); }
  createReadStream() { unimplemented('createReadStream'); }
  createWriteStream() { unimplemented('createWriteStream'); }
  async close() { this.closeSync(); }
  closeSync() { V.close(this[kCursor]); }
}
for (const [symbol, method] of [[Symbol.dispose, 'closeSync'], [Symbol.asyncDispose, 'close']]) {
  Object.defineProperty(VirtualFileHandle.prototype, symbol, {
    value: VirtualFileHandle.prototype[method], configurable: true, writable: true,
  });
}

function touch(entry) {
  entry.ctime = entry.mtime = Date.now();
}
function changeMode(entry, mode) {
  mode = U.mode(mode);
  if (entry) {
    entry.mode = (entry.mode & ~0o7777) | (mode & 0o7777);
    entry.ctime = Date.now();
  }
}
function changeTimes(entry, atime, mtime) {
  const a = U.timestamp(atime, 'atime') * 1000;
  const m = U.timestamp(mtime, 'mtime') * 1000;
  if (entry) {
    entry.atime = a;
    entry.mtime = m;
    entry.ctime = Date.now();
  }
}
// Keep spare capacity private. An entry exposes only the current file, never
// the spare tail, and a truncation must not reveal old bytes on later growth.
const allocated = new WeakMap();
function writableBytes(entry, length) {
  const current = entry.content;
  if (length <= current.length) return current;
  let bytes = allocated.get(entry);
  if (!bytes || bytes.buffer !== current.buffer || bytes.length < length) {
    bytes = Buffer.alloc(Math.max(length, current.length * 2));
    current.copy(bytes);
    allocated.set(entry, bytes);
  } else {
    bytes.fill(0, current.length, length);
  }
  return bytes.subarray(0, length);
}
class MemoryFileHandle extends VirtualFileHandle {
  #entry;
  #stats;
  #readonly;
  constructor(file, flags, mode, content, entry, getStats, isReadOnly) {
    super(file, flags, mode);
    // Keep data on the shared directory entry. A handle remains valid after
    // unlink or rename, and can see another handle's truncation immediately.
    this.#entry = entry ?? { content };
    this.#stats = getStats;
    this.#readonly = isReadOnly;
    if (this[kAccess].truncate) {
      this.#entry.content = Buffer.alloc(0);
      allocated.delete(this.#entry);
    }
  }
  #check(op, write = false) {
    const error = V.check(this[kCursor], write, write && !!this.#readonly?.());
    if (error) throw ioError(error, op, this.path);
  }
  get content() {
    return this.#entry.isDynamic?.() ? this.#entry.getContentSync() : this.#entry.content.subarray();
  }
  async getContentAsync() {
    return this.#entry.getContentAsync?.() ?? this.#entry.content;
  }
  readSync(buffer, offset, length, position) {
    this.#check('read');
    const bytes = this.content;
    const current = currentOffset(position);
    const start = V.offset(this[kCursor], Number(position), current, false, bytes.length);
    if (start >= bytes.length) return 0;
    const count = Math.min(length, bytes.length - start);
    bytes.copy(buffer, offset, start, start + count);
    if (current) this.position = start + count;
    return count;
  }
  async read(buffer, offset, length, position) {
    return { __proto__: null, bytesRead: this.readSync(buffer, offset, length, position), buffer };
  }
  writeSync(buffer, offset, length, position) {
    this.#check('write', true);
    const before = this.#entry.content;
    const current = currentOffset(position);
    const start = V.offset(this[kCursor], Number(position), current, true, before.length);
    const end = start + length;
    // Unlike the fd helpers, the in-memory handle uses Buffer methods
    // directly. A provider may supply its own subarray or copy method.
    const slice = buffer.subarray;
    if (typeof slice !== 'function') throw new TypeError('buffer.subarray is not a function');
    const data = Reflect.apply(slice, buffer, [offset, offset + length]);
    const copy = data.copy;
    if (typeof copy !== 'function') throw new TypeError('data.copy is not a function');
    const bytes = writableBytes(this.#entry, end);
    Reflect.apply(copy, data, [bytes, start]);
    this.#entry.content = bytes;
    touch(this.#entry);
    if (current) this.position = end;
    return length;
  }
  async write(buffer, offset, length, position) {
    return { __proto__: null, bytesWritten: this.writeSync(buffer, offset, length, position), buffer };
  }
  readFileSync(options) {
    this.#check('read');
    return encodeContent(this.content, options);
  }
  async readFile(options) {
    this.#check('read');
    return encodeContent(await this.getContentAsync(), options);
  }
  writeFileSync(data, options) {
    const bytes = typeof data === 'string' ? Buffer.from(data, options?.encoding) : data;
    this.writeSync(bytes, 0, bytes.length, null);
  }
  async writeFile(data, options) { this.writeFileSync(data, options); }
  statSync() {
    checkOpen(this, 'fstat');
    if (!this.#stats) throw invalidState('stats not available');
    return this.#stats(this.#entry.content.length);
  }
  chmodSync(mode) {
    checkOpen(this, 'fchmod');
    changeMode(this.#entry, mode);
  }
  utimesSync(atime, mtime) {
    checkOpen(this, 'futimes');
    changeTimes(this.#entry, atime, mtime);
  }
  async stat(options) { return this.statSync(options); }
  truncateSync(length = 0) {
    this.#check('ftruncate', true);
    const bytes = this.#entry.content;
    if (length > bytes.length) {
      this.#entry.content = writableBytes(this.#entry, length);
    } else {
      bytes.fill(0, length);
      this.#entry.content = bytes.subarray(0, length);
    }
    touch(this.#entry);
  }
  async truncate(length) { this.truncateSync(length); }
}

function allowMutation(provider, op, file) {
  if (provider.readonly) throw ioError('EROFS', op, file);
}
function allowAccess(file, stat, mode) {
  const mask = (mode & 7) << 6;
  if ((stat.mode & mask) !== mask) throw ioError('EACCES', 'access', file);
}
class VirtualProvider {
  get readonly() { return false; }
  get supportsSymlinks() { return false; }
  get supportsWatch() { return false; }
  async open() { unimplemented('open'); }
  openSync() { unimplemented('openSync'); }
  async stat() { unimplemented('stat'); }
  statSync() { unimplemented('statSync'); }
  async lstat(file, options) { return this.stat(file, options); }
  lstatSync(file, options) { return this.statSync(file, options); }
  async readdir() { unimplemented('readdir'); }
  readdirSync() { unimplemented('readdirSync'); }
  async mkdir(file) { allowMutation(this, 'mkdir', file); unimplemented('mkdir'); }
  mkdirSync(file) { allowMutation(this, 'mkdir', file); unimplemented('mkdirSync'); }
  async rmdir(file) { allowMutation(this, 'rmdir', file); unimplemented('rmdir'); }
  rmdirSync(file) { allowMutation(this, 'rmdir', file); unimplemented('rmdirSync'); }
  async unlink(file) { allowMutation(this, 'unlink', file); unimplemented('unlink'); }
  unlinkSync(file) { allowMutation(this, 'unlink', file); unimplemented('unlinkSync'); }
  async rename(file) { allowMutation(this, 'rename', file); unimplemented('rename'); }
  renameSync(file) { allowMutation(this, 'rename', file); unimplemented('renameSync'); }
  lchownSync(file, uid, gid) { return this.chownSync(file, uid, gid); }
  async readFile(file, options) {
    const handle = await this.open(file, options?.flag ?? 'r');
    try { return await handle.readFile(options); } finally { await handle.close(); }
  }
  readFileSync(file, options) {
    const handle = this.openSync(file, options?.flag ?? 'r');
    try { return handle.readFileSync(options); } finally { handle.closeSync(); }
  }
  async #write(file, data, options, flag) {
    allowMutation(this, 'open', file);
    const handle = await this.open(file, options?.flag ?? flag, options?.mode);
    try { await handle.writeFile(data, options); } finally { await handle.close(); }
  }
  #writeSync(file, data, options, flag) {
    allowMutation(this, 'open', file);
    const handle = this.openSync(file, options?.flag ?? flag, options?.mode);
    try { handle.writeFileSync(data, options); } finally { handle.closeSync(); }
  }
  async writeFile(file, data, options) { return this.#write(file, data, options, 'w'); }
  writeFileSync(file, data, options) { this.#writeSync(file, data, options, 'w'); }
  async appendFile(file, data, options) { return this.#write(file, data, options, 'a'); }
  appendFileSync(file, data, options) { this.#writeSync(file, data, options, 'a'); }
  async exists(file) {
    try { await this.stat(file); return true; } catch { return false; }
  }
  existsSync(file) {
    try { this.statSync(file); return true; } catch { return false; }
  }
  async copyFile(src, dest, mode) {
    allowMutation(this, 'copyfile', dest);
    if ((mode & C.COPYFILE_EXCL) && await this.exists(dest)) throw ioError('EEXIST', 'copyfile', dest);
    await this.writeFile(dest, await this.readFile(src));
  }
  copyFileSync(src, dest, mode) {
    allowMutation(this, 'copyfile', dest);
    if ((mode & C.COPYFILE_EXCL) && this.existsSync(dest)) throw ioError('EEXIST', 'copyfile', dest);
    this.writeFileSync(dest, this.readFileSync(src));
  }
  async realpath(file) { await this.stat(file); return file; }
  realpathSync(file) { this.statSync(file); return file; }
  async access(file, mode) { allowAccess(file, await this.stat(file), mode); }
  accessSync(file, mode) { allowAccess(file, this.statSync(file), mode); }
  async link(target, file) { allowMutation(this, 'link', file); unimplemented('link'); }
  linkSync(target, file) { allowMutation(this, 'link', file); unimplemented('linkSync'); }
  async readlink() { unimplemented('readlink'); }
  readlinkSync() { unimplemented('readlinkSync'); }
  async symlink(target, file) { allowMutation(this, 'symlink', file); unimplemented('symlink'); }
  symlinkSync(target, file) { allowMutation(this, 'symlink', file); unimplemented('symlinkSync'); }
  watch() { unimplemented('watch'); }
  watchAsync() { unimplemented('watchAsync'); }
  watchFile() { unimplemented('watchFile'); }
  unwatchFile() { unimplemented('unwatchFile'); }
}

const { RealFSProvider, RealFileHandle } = R.createRealVfs({
  VirtualProvider, VirtualFileHandle, ioError, checkOpen, unimplemented, vfsBase,
});
delete R.createRealVfs;

const FILE = 0, DIRECTORY = 1, SYMLINK = 2;
class MemoryEntry {
  constructor(type, options) {
    this.type = type;
    this.mode = options?.mode ?? (type === DIRECTORY ? 0o755 : 0o644);
    this.content = type === FILE ? Buffer.alloc(0) : null;
    this.contentProvider = this.target = this.populate = null;
    this.children = type === DIRECTORY ? new Map() : null;
    this.populated = true;
    this.nlink = 1;
    this.uid = this.gid = 0;
    this.atime = this.mtime = this.ctime = this.birthtime = Date.now();
  }
  isFile() { return this.type === FILE; }
  isDirectory() { return this.type === DIRECTORY; }
  isSymbolicLink() { return this.type === SYMLINK; }
  isDynamic() { return this.contentProvider !== null; }
  getContentSync() {
    if (!this.isDynamic()) return this.content;
    const value = this.contentProvider();
    if (value instanceof Promise) throw invalidState('cannot use sync API with async content provider');
    return asBytes(value);
  }
  async getContentAsync() {
    return this.isDynamic() ? asBytes(await this.contentProvider()) : this.content;
  }
}
function populate(entry) {
  if (entry.populated || !entry.populate) return;
  entry.populate({
    addFile(name, content, options) {
      const file = new MemoryEntry(FILE, options);
      if (typeof content === 'function') file.contentProvider = content;
      else file.content = asBytes(content);
      entry.children.set(name, file);
    },
    addDirectory(name, callback, options) {
      const dir = new MemoryEntry(DIRECTORY, options);
      if (typeof callback === 'function') {
        dir.populated = false;
        dir.populate = callback;
      }
      entry.children.set(name, dir);
    },
    addSymlink(name, target, options) {
      const link = new MemoryEntry(SYMLINK, options);
      link.target = target;
      entry.children.set(name, link);
    },
  });
  entry.populated = true;
}
// Virtual Stats have a fresh synthetic inode on each call. Track the
// underlying member privately so an open can still detect replacement
// without retaining file contents through user-visible Stats objects.
const memberIds = new WeakMap();
const statIds = new WeakMap();
function memberId(entry) {
  if (!memberIds.has(entry)) memberIds.set(entry, Symbol());
  return memberIds.get(entry);
}
function memberStats(id, info) {
  statIds.set(info, id);
  return info;
}
function entryStats(entry, bigint, size) {
  const opts = {
    mode: entry.mode, nlink: entry.nlink, uid: entry.uid, gid: entry.gid,
    atimeMs: entry.atime, mtimeMs: entry.mtime, ctimeMs: entry.ctime,
    birthtimeMs: entry.birthtime, bigint,
  };
  if (entry.isFile()) {
    return memberStats(memberId(entry), stats.createFileStats(size ?? entry.getContentSync().length, opts));
  }
  if (entry.isDirectory()) return stats.createDirectoryStats(opts);
  return stats.createSymlinkStats(entry.target.length, opts);
}
function absolute(file) {
  return path.normalize('/' + file.replaceAll('\\', '/'));
}
function segments(file) {
  // Keep a terminal empty component. It matters to provider lookups.
  return file === '/' ? [] : file.slice(1).split('/');
}
function targetPath(parent, target) {
  return absolute(target.startsWith('/') ? target : path.join(parent, target));
}
function changeOwner(entry, uid, gid) {
  if (uid >= 0) entry.uid = uid;
  if (gid >= 0) entry.gid = gid;
  entry.ctime = Date.now();
}
function changeEntryTimes(entry, a, m) {
  function ms(value) {
    return typeof value === 'number' ? value * 1000 : typeof value === 'string' ? Date.now() : +value;
  }
  entry.atime = ms(a);
  entry.mtime = ms(m);
  entry.ctime = Date.now();
}
class MemoryProvider extends VirtualProvider {
  #readonly = false;
  #statWatchers = new Map();
  constructor() {
    super();
    this[kRoot] = new MemoryEntry(DIRECTORY);
  }
  get readonly() { return this.#readonly; }
  get supportsWatch() { return true; }
  setReadOnly() { this.#readonly = true; }
  get supportsSymlinks() { return true; }

  // A link is relative to the directory containing it. Restart at the root
  // with the resolved target, preserving the as-yet unvisited suffix.
  #lookup(file, op, follow = true, requireDir = false, original = file) {
    let entry = this[kRoot];
    const resolved = [];
    let names = segments(absolute(file));
    let links = 0;
    for (let i = 0; i < names.length; i++) {
      if (!entry.isDirectory()) {
        if (requireDir) throw ioError('ENOTDIR', op, original);
        return null;
      }
      populate(entry);
      const child = entry.children.get(names[i]);
      if (!child) return null;
      if (child.isSymbolicLink() && (follow || i + 1 < names.length)) {
        if (++links > 40) throw ioError('ELOOP', op, original);
        const target = targetPath('/' + resolved.join('/'), child.target);
        names = segments(target).concat(names.slice(i + 1));
        i = -1;
        resolved.length = 0;
        entry = this[kRoot];
      } else {
        resolved.push(names[i]);
        entry = child;
      }
    }
    return { entry, resolved: '/' + resolved.join('/') };
  }
  #find(file, op, follow = true) {
    const found = this.#lookup(file, op, follow);
    if (!found) throw ioError('ENOENT', op, file);
    return found;
  }
  #parent(file, op) {
    const dir = this.#lookup(path.dirname(file), op, true, true, file);
    if (!dir) throw ioError('ENOENT', op, file);
    if (!dir.entry.isDirectory()) throw ioError('ENOTDIR', op, file);
    populate(dir.entry);
    return dir;
  }
  #insert(file, op, child) {
    const { entry } = this.#parent(file, op);
    entry.children.set(path.basename(file), child);
    touch(entry);
  }
  openSync(file, flags, mode) {
    const name = absolute(file);
    const access = decodeOpenFlags(flags);
    if (access.writable || access.create) allowMutation(this, 'open', file);
    let entry = this.#lookup(name, 'open')?.entry;
    if (entry && access.create && access.exclusive) throw ioError('EEXIST', 'open', file);
    if (!entry) {
      if (!access.create) throw ioError('ENOENT', 'open', name);
      entry = new MemoryEntry(FILE, { mode });
      this.#insert(name, 'open', entry);
    }
    if (entry.isDirectory()) throw ioError('EISDIR', 'open', file);
    return new MemoryFileHandle(name, flags, mode ?? entry.mode, entry.content, entry,
      size => entryStats(entry, false, size), () => this.readonly);
  }
  async open(file, flags, mode) { return this.openSync(file, flags, mode); }
  statSync(file, options) {
    return entryStats(this.#find(file, 'stat').entry, options?.bigint);
  }
  async stat(file, options) { return this.statSync(file, options); }
  lstatSync(file, options) {
    return entryStats(this.#find(file, 'lstat', false).entry, options?.bigint);
  }
  async lstat(file, options) { return this.lstatSync(file, options); }

  readdirSync(file, options) {
    const base = absolute(file);
    const root = this.#find(file, 'scandir').entry;
    if (!root.isDirectory()) throw ioError('ENOTDIR', 'scandir', file);
    const result = [];
    // Track the active ancestry only. Sibling links can each enumerate the
    // same directory, but a link to an ancestor cannot restart the traversal.
    const active = new Set();
    const stack = [];
    function enter(entry, prefix) {
      populate(entry);
      active.add(entry);
      stack.push({ entry, prefix, children: [...entry.children].values() });
    }
    enter(root, '');
    while (stack.length) {
      const top = stack[stack.length - 1];
      const next = top.children.next();
      if (next.done) {
        active.delete(top.entry);
        stack.pop();
        continue;
      }
      const [name, child] = next.value;
      const key = top.prefix + name;
      result.push(options?.withFileTypes === true ? new fs.Dirent(key, child.type + 1, base) : key);
      if (options?.recursive !== true) continue;
      let dir = child;
      if (child.isSymbolicLink()) {
        try { dir = this.#lookup(path.join(base, key), 'scandir')?.entry; }
        catch (error) { if (error.code !== 'ELOOP') throw error; }
      }
      if (dir?.isDirectory() && !active.has(dir)) enter(dir, key + '/');
    }
    return result;
  }
  async readdir(file, options) { return this.readdirSync(file, options); }
  mkdirSync(file, options) {
    allowMutation(this, 'mkdir', file);
    const name = absolute(file);
    const found = this.#lookup(name, 'mkdir');
    if (found) {
      if (options?.recursive === true && found.entry.isDirectory()) return;
      throw ioError('EEXIST', 'mkdir', file);
    }
    if (options?.recursive !== true) return this.#insert(name, 'mkdir', new MemoryEntry(DIRECTORY, options));
    const logical = [];
    let first, entry = this[kRoot], resolved = [];
    for (const part of segments(name)) {
      logical.push(part);
      populate(entry);
      let child = entry.children.get(part);
      if (!child) {
        child = new MemoryEntry(DIRECTORY, options);
        entry.children.set(part, child);
        first ??= '/' + logical.join('/').replace(/\/$/, '');
      }
      if (child.isSymbolicLink()) {
        const target = this.#lookup(targetPath('/' + resolved.join('/'), child.target), 'mkdir', true, false, file);
        if (!target) throw ioError('ENOENT', 'mkdir', file);
        child = target.entry;
        resolved = segments(target.resolved);
      } else {
        resolved.push(part);
      }
      if (!child.isDirectory()) throw ioError('ENOTDIR', 'mkdir', file);
      entry = child;
    }
    return first;
  }
  async mkdir(file, options) { return this.mkdirSync(file, options); }
  #remove(file, op, directory) {
    allowMutation(this, op, file);
    const name = absolute(file);
    const { entry } = this.#find(name, op, false);
    if (directory && !entry.isDirectory()) throw ioError('ENOTDIR', op, file);
    if (!directory && entry.isDirectory()) throw ioError('EISDIR', op, file);
    if (directory && entry.children.size) throw ioError('ENOTEMPTY', op, file);
    const parent = this.#parent(name, op).entry;
    parent.children.delete(path.basename(name));
    if (!directory) entry.nlink--;
    touch(parent);
  }
  rmdirSync(file) { this.#remove(file, 'rmdir', true); }
  async rmdir(file) { this.rmdirSync(file); }
  unlinkSync(file) { this.#remove(file, 'unlink', false); }
  async unlink(file) { this.unlinkSync(file); }
  renameSync(file, dest) {
    allowMutation(this, 'rename', file);
    const src = absolute(file), dst = absolute(dest);
    const { entry, resolved } = this.#find(src, 'rename', false);
    const parent = this.#parent(dst, 'rename');
    const replace = parent.entry.children.get(path.basename(dst));
    if (replace?.isDirectory() && replace !== entry) populate(replace);
    const decision = V.rename(entry.isDirectory(), resolved, parent.resolved, entry === replace,
      !!replace, !!replace?.isDirectory(), !!replace?.children?.size);
    if (decision === 'same') return;
    if (decision !== 'move') throw ioError(decision, 'rename', decision === 'EINVAL' ? file : dest);
    const old = this.#parent(src, 'rename').entry;
    if (replace && !replace.isDirectory()) replace.nlink--;
    old.children.delete(path.basename(src));
    parent.entry.children.set(path.basename(dst), entry);
    touch(old);
    if (parent.entry !== old) touch(parent.entry);
  }
  async rename(file, dest) { this.renameSync(file, dest); }
  linkSync(target, file) {
    allowMutation(this, 'link', file);
    const { entry } = this.#find(absolute(target), 'link');
    if (!entry.isFile()) throw ioError('EINVAL', 'link', target);
    if (this.#lookup(file, 'link', false)) throw ioError('EEXIST', 'link', file);
    this.#insert(absolute(file), 'link', entry);
    entry.nlink++;
  }
  async link(target, file) { this.linkSync(target, file); }
  readlinkSync(file) {
    const { entry } = this.#find(absolute(file), 'readlink', false);
    if (!entry.isSymbolicLink()) throw ioError('EINVAL', 'readlink', file);
    return entry.target;
  }
  async readlink(file) { return this.readlinkSync(file); }
  symlinkSync(target, file) {
    allowMutation(this, 'symlink', file);
    if (this.#lookup(file, 'symlink', false)) throw ioError('EEXIST', 'symlink', file);
    const entry = new MemoryEntry(SYMLINK);
    entry.target = target;
    this.#insert(absolute(file), 'symlink', entry);
  }
  async symlink(target, file) { this.symlinkSync(target, file); }
  realpathSync(file) { return this.#find(file, 'realpath').resolved; }
  async realpath(file) { return this.realpathSync(file); }
  chmodSync(file, mode) { changeMode(this.#find(file, 'chmod').entry, mode); }
  lchmodSync(file, mode) { changeMode(this.#find(file, 'chmod', false).entry, mode); }
  chownSync(file, uid, gid) { changeOwner(this.#find(file, 'chown').entry, uid, gid); }
  lchownSync(file, uid, gid) { changeOwner(this.#find(file, 'chown', false).entry, uid, gid); }
  utimesSync(file, a, m) { changeEntryTimes(this.#find(file, 'utime').entry, a, m); }
  lutimesSync(file, a, m) { changeEntryTimes(this.#find(file, 'utime', false).entry, a, m); }
  watch(file, options) { return new VFSWatcher(this, absolute(file), options); }
  watchAsync(file, options) { return new VFSWatchAsyncIterable(this, absolute(file), options); }
  watchFile(file, options, listener) {
    const name = absolute(file);
    let watcher = this.#statWatchers.get(name);
    if (!watcher) {
      watcher = new VFSStatWatcher(this, name, options);
      this.#statWatchers.set(name, watcher);
    }
    if (listener) watcher.addListener('change', listener);
    return watcher;
  }
  unwatchFile(file, listener) {
    const name = absolute(file);
    const watcher = this.#statWatchers.get(name);
    if (!watcher) return;
    if (listener) watcher.removeListener('change', listener);
    else watcher.removeAllListeners('change');
    if (watcher.hasNoListeners()) {
      watcher.stop();
      this.#statWatchers.delete(name);
    }
  }
}

// Archive handles edit a private member snapshot. Mutations become visible
// to a second open only when the first handle publishes the entry on close.
class ZipFileHandle extends VirtualFileHandle {
  #id;
  #archive;
  #name;
  #entry;
  #dirty;
  #mode;
  #modified;
  constructor(file, flags, mode, archive, name, bytes, entry, dirty) {
    super(file, flags, mode);
    this.#archive = archive;
    this.#name = name;
    this.#entry = { content: Buffer.from(bytes) };
    this.#dirty = dirty;
    this.#mode = entry ? entry.mode || 0o644 : this.mode;
    this.#modified = entry?.modified;
    this.#id = memberId(entry ?? this.#entry);
  }
  #allow(write) {
    if (!(write ? this[kAccess].writable : this[kAccess].readable))
      throw ioError('EBADF', write ? 'write' : 'read');
  }
  #at(position, write) {
    return V.offset(this[kCursor], Number(position), currentOffset(position), write, this.#entry.content.length);
  }
  async read(buffer, offset, length, position) {
    const bytesRead = this.readSync(buffer, offset, length, position);
    return { __proto__: null, bytesRead, buffer };
  }
  readSync(buffer, offset, length, position) {
    this.#allow(false);
    const bytes = this.#entry.content, start = this.#at(position, false);
    const count = Math.min(Math.max(bytes.length - start, 0), length);
    if (count > 0) bytes.copy(buffer, offset, start, start + count);
    if (currentOffset(position)) this.position = start + count;
    return count;
  }
  async write(buffer, offset, length, position) {
    const bytesWritten = this.writeSync(buffer, offset, length, position);
    return { __proto__: null, bytesWritten, buffer };
  }
  writeSync(buffer, offset, length, position) {
    this.#allow(true);
    const start = this.#at(position, true);
    const bytes = writableBytes(this.#entry, start + length);
    asBytes(buffer).copy(bytes, start, offset, offset + length);
    this.#entry.content = bytes;
    this.#dirty = true;
    if (currentOffset(position)) this.position = start + length;
    return length;
  }
  async readFile(options) { return this.readFileSync(options); }
  readFileSync(options) {
    this.#allow(false);
    const encoding = typeof options === 'string' ? options : options?.encoding;
    return encodeContent(this.#entry.content, encoding === 'buffer' ? null : encoding);
  }
  async writeFile(data, options) { this.writeFileSync(data, options); }
  writeFileSync(data, options) {
    const bytes = typeof data === 'string' ? Buffer.from(data, options?.encoding) : Buffer.from(data);
    this.writeSync(bytes, 0, bytes.length, null);
  }
  async stat() { return this.statSync(); }
  statSync() {
    return memberStats(this.#id, stats.createFileStats(this.#entry.content.length, {
      mode: this.#mode, mtimeMs: this.#dirty ? undefined : this.#modified?.getTime(),
    }));
  }
  async truncate(length) { this.truncateSync(length); }
  truncateSync(length = 0) {
    this.#allow(true);
    this.#entry.content = writableBytes(this.#entry, length).subarray(0, length);
    this.#dirty = true;
  }
  async close() {
    if (this.#dirty && decodeOpenFlags(this.flags).writable)
      await this.#archive.add(this.#name, this.#entry.content, { mode: this.#mode });
    super.closeSync();
  }
  closeSync() {
    if (this.#dirty && decodeOpenFlags(this.flags).writable)
      this.#archive.addSync(this.#name, this.#entry.content, { mode: this.#mode });
    super.closeSync();
  }
}
function memberName(file) { return file.startsWith('/') ? file.slice(1) : file; }
function memberOptions(entry) {
  const method = entry.method === 0 ? 'store' : entry.method === 93 ? 'zstd' : 'deflate';
  return { mode: entry.mode || undefined, modified: entry.modified, method };
}
class ZipProvider extends VirtualProvider {
  #archive;
  constructor(source) {
    super();
    // zlib is optional and loaded after this module at bootstrap.
    const { ZipBuffer, ZipFile } = R.builtins.zlib;
    if (!(source instanceof ZipBuffer) && !(source instanceof ZipFile))
      throw providerType('source', 'ZipBuffer or ZipFile', source);
    this.#archive = source;
  }
  get readonly() { return !this.#archive.writable; }
  // A ZipFile owns its descriptor. File-backed async mutations must stay
  // on its write queue, and sync operations must respect pending writes.
  #getSync(name) {
    if (!this.#archive.has(name)) return null;
    return this.#archive.getSync ? this.#archive.getSync(name) : this.#archive.get(name);
  }
  async #get(name) { return this.#archive.has(name) ? this.#archive.get(name) : null; }
  #deleteSync(name) {
    return this.#archive.deleteSync ? this.#archive.deleteSync(name) : this.#archive.delete(name);
  }
  #directory(name) {
    const prefix = name + '/';
    for (const key of this.#archive.keys()) if (key.startsWith(prefix)) return true;
    return false;
  }
  #parents(file, op) {
    const name = memberName(file);
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) {
      if (this.#archive.has(name.slice(0, i))) throw ioError('ENOTDIR', op, file);
    }
  }
  #prepare(file, flags, entry) {
    const name = memberName(file);
    if (!entry && this.#directory(name)) throw ioError('EISDIR', 'open', file);
    const access = decodeOpenFlags(flags);
    if (access.writable || access.create) allowMutation(this, 'open', file);
    if (entry && access.create && access.exclusive) throw ioError('EEXIST', 'open', file);
    if (!entry && !access.create) throw ioError('ENOENT', 'open', file);
    if (!entry) this.#parents(file, 'open');
    return { name, entry, dirty: !entry || access.truncate };
  }
  async open(file, flags, mode) {
    const { name, entry, dirty } = this.#prepare(file, flags, await this.#get(memberName(file)));
    const initial = dirty ? Buffer.alloc(0) : await entry.content();
    return new ZipFileHandle(file, flags, mode, this.#archive, name, initial, entry, dirty);
  }
  openSync(file, flags, mode) {
    const { name, entry, dirty } = this.#prepare(file, flags, this.#getSync(memberName(file)));
    const initial = dirty ? Buffer.alloc(0) : entry.contentSync();
    return new ZipFileHandle(file, flags, mode, this.#archive, name, initial, entry, dirty);
  }
  async stat(file) {
    const name = memberName(file);
    if (!name) return stats.createDirectoryStats();
    return this.#stat(file, name, await this.#get(name) ?? await this.#get(name + '/'));
  }
  statSync(file) {
    const name = memberName(file);
    if (!name) return stats.createDirectoryStats();
    return this.#stat(file, name, this.#getSync(name) ?? this.#getSync(name + '/'));
  }
  #stat(file, name, entry) {
    if (!entry) {
      if (this.#directory(name)) return stats.createDirectoryStats();
      throw ioError('ENOENT', 'stat', file);
    }
    const mtimeMs = entry.modified.getTime();
    return entry.isDirectory ? stats.createDirectoryStats({ mtimeMs, mode: entry.mode || 0o755 }) :
      memberStats(memberId(entry), stats.createFileStats(entry.size, { mtimeMs, mode: entry.mode || 0o644 }));
  }
  #entries(file, options, info) {
    if (!info.isDirectory()) throw ioError('ENOTDIR', 'scandir', file);
    const name = memberName(file), prefix = name ? name + '/' : '';
    const entries = new Map();
    for (const key of this.#archive.keys()) {
      if (!key.startsWith(prefix)) continue;
      const relative = key.slice(prefix.length);
      if (!relative) continue;
      const pieces = relative.split('/');
      const depth = options?.recursive === true ? pieces.length : 1;
      for (let i = 0; i < depth; i++) {
        if (i + 1 < pieces.length) entries.set(pieces.slice(0, i + 1).join('/'), C.UV_DIRENT_DIR);
        else if (pieces[i] && !entries.has(relative)) entries.set(relative, C.UV_DIRENT_FILE);
      }
    }
    if (options?.withFileTypes !== true) return [...entries.keys()];
    return Array.from(entries, ([child, type]) => new fs.Dirent(child, type, name));
  }
  async readdir(file, options) { return this.#entries(file, options, await this.stat(file)); }
  readdirSync(file, options) { return this.#entries(file, options, this.statSync(file)); }
  #createDir(file, options, exists) {
    const name = memberName(file);
    if (!exists) return name + '/';
    if (options?.recursive && this.#directory(name)) return;
    throw ioError('EEXIST', 'mkdir', file);
  }
  async mkdir(file, options) {
    allowMutation(this, 'mkdir', file);
    this.#parents(file, 'mkdir');
    const name = this.#createDir(file, options, await this.exists(file));
    if (name) await this.#archive.add(name, Buffer.alloc(0), { mode: options?.mode });
  }
  mkdirSync(file, options) {
    allowMutation(this, 'mkdir', file);
    this.#parents(file, 'mkdir');
    const name = this.#createDir(file, options, this.existsSync(file));
    if (name) this.#archive.addSync(name, Buffer.alloc(0), { mode: options?.mode });
  }
  #emptyDirectory(file, info) {
    if (!info.isDirectory()) throw ioError('ENOTDIR', 'rmdir', file);
    const prefix = memberName(file) + '/';
    for (const name of this.#archive.keys()) {
      if (name !== prefix && name.startsWith(prefix)) throw ioError('ENOTEMPTY', 'rmdir', file);
    }
    if (!this.#archive.has(prefix)) throw ioError('ENOENT', 'rmdir', file);
    return prefix;
  }
  async rmdir(file) {
    allowMutation(this, 'rmdir', file);
    await this.#archive.delete(this.#emptyDirectory(file, await this.stat(file)));
  }
  rmdirSync(file) {
    allowMutation(this, 'rmdir', file);
    this.#deleteSync(this.#emptyDirectory(file, this.statSync(file)));
  }
  #fileKey(file) {
    allowMutation(this, 'unlink', file);
    const name = memberName(file);
    if (!this.#archive.has(name))
      throw ioError(this.#directory(name) ? 'EISDIR' : 'ENOENT', 'unlink', file);
    return name;
  }
  async unlink(file) { await this.#archive.delete(this.#fileKey(file)); }
  unlinkSync(file) { this.#deleteSync(this.#fileKey(file)); }
  #renames(src, dst) {
    allowMutation(this, 'rename', src);
    const from = memberName(src), to = memberName(dst);
    const moves = [];
    if (this.#archive.has(from)) {
      if (this.#directory(to)) throw ioError('EISDIR', 'rename', dst);
      moves.push([from, to]);
    } else {
      const prefix = from + '/';
      for (const name of this.#archive.keys()) {
        if (name.startsWith(prefix)) moves.push([name, to + name.slice(from.length)]);
      }
      if (!moves.length) throw ioError('ENOENT', 'rename', src);
      if (to.startsWith(prefix)) throw ioError('EINVAL', 'rename', src);
    }
    if (from === to) return [];
    this.#parents(dst, 'rename');
    return moves;
  }
  async rename(src, dst) {
    const moves = this.#renames(src, dst);
    for (const [name, target] of moves) {
      const entry = await this.#archive.get(name);
      await this.#archive.add(target, await entry.content(), memberOptions(entry));
    }
    for (const [name] of moves) await this.#archive.delete(name);
  }
  renameSync(src, dst) {
    const moves = this.#renames(src, dst);
    for (const [name, target] of moves) {
      const entry = this.#getSync(name);
      this.#archive.addSync(target, entry.contentSync(), memberOptions(entry));
    }
    for (const [name] of moves) this.#deleteSync(name);
  }
  async close() { await this.#archive.close?.(); }
  closeSync() { this.#archive.closeSync?.(); }
}
ZipProvider.prototype[Symbol.dispose] = ZipProvider.prototype.closeSync;
ZipProvider.prototype[Symbol.asyncDispose] = ZipProvider.prototype.close;

function entryType(entry) {
  // ComposableProvider uses the uv binding. MemoryProvider obtains dirent
  // constants from fs instead. The two sets differ in Node v26.15.0.
  const uv = R.uvConstants();
  if (entry.isDirectory()) return uv.UV_DIRENT_DIR;
  if (entry.isFile()) return uv.UV_DIRENT_FILE;
  if (entry.isSymbolicLink()) return uv.UV_DIRENT_LINK;
  if (entry.isBlockDevice()) return uv.UV_DIRENT_BLOCK;
  if (entry.isCharacterDevice()) return uv.UV_DIRENT_CHAR;
  if (entry.isFIFO()) return uv.UV_DIRENT_FIFO;
  if (entry.isSocket()) return uv.UV_DIRENT_SOCKET;
  return uv.UV_DIRENT_UNKNOWN;
}
function providerType(name, expected, value) {
  return R.codedError(new TypeError('The "' + name + '" argument must be an instance of ' +
    expected + '. Received ' + R.received(value)), 'ERR_INVALID_ARG_TYPE');
}
function localName(file) { return path.resolve('/', file); }
function lookupLayer(provider, file) {
  try { return provider.lstatSync(file); }
  catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
}
class ComposableProvider extends VirtualProvider {
  #layers;
  #hidden = new Set();
  constructor(providers) {
    super();
    if (!Array.isArray(providers)) throw providerType('providers', 'Array', providers);
    if (providers.length === 0) throw U.outOfRange('providers.length', '>= 1', 0);
    for (let i = 0; i < providers.length; i++) {
      if (!(providers[i] instanceof VirtualProvider))
        throw providerType('providers[' + i + ']', 'VirtualProvider', providers[i]);
    }
    this.#layers = providers.slice();
  }
  get #upper() { return this.#layers[0]; }
  get providers() { return this.#layers.slice(); }
  get readonly() { return this.#upper.readonly; }
  get supportsSymlinks() { return this.#upper.supportsSymlinks; }
  get supportsWatch() { return this.#upper.supportsWatch; }

  // Deleting from the overlay hides lower entries, including their descendants.
  // Entries subsequently created on the writable layer remain visible.
  #hiddenBelow(file) {
    for (let target = file; target !== '/'; target = path.dirname(target)) {
      if (this.#hidden.has(target)) return true;
    }
    return false;
  }
  #lookup(file, op = 'stat') {
    const pieces = segments(file);
    let current = '/', hidden = false, found;
    for (let i = -1; i < pieces.length; i++) {
      if (i >= 0) {
        current += (i ? '/' : '') + pieces[i];
        if (!found.info.isDirectory()) throw ioError('ENOTDIR', op, current);
        hidden ||= this.#hidden.has(current);
      }
      found = undefined;
      for (let index = 0; index < (hidden ? 1 : this.#layers.length); index++) {
        const provider = this.#layers[index];
        const info = lookupLayer(provider, current);
        if (info) { found = { index, provider, info }; break; }
      }
      if (!found) throw ioError('ENOENT', op, current);
    }
    return found;
  }
  #optional(file) {
    try { return this.#lookup(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  #parents(file) {
    const dir = path.dirname(file);
    if (dir === '/') return;
    if (!this.#lookup(dir, 'open').info.isDirectory()) throw ioError('ENOTDIR', 'open', file);
    const absent = [];
    for (let name = dir; name !== '/' && !lookupLayer(this.#upper, name); name = path.dirname(name))
      absent.push(name);
    while (absent.length) this.#upper.mkdirSync(absent.pop());
  }
  #promote(file) {
    const { index, info, provider } = this.#lookup(file, 'open');
    if (index === 0) return;
    this.#parents(file);
    if (info.isDirectory()) this.#upper.mkdirSync(file);
    else if (info.isSymbolicLink()) this.#upper.symlinkSync(provider.readlinkSync(file), file);
    else this.#upper.writeFileSync(file, provider.readFileSync(file), { mode: info.mode });
  }
  #promoteTree(file) {
    const pending = [file];
    while (pending.length) {
      const name = pending.pop();
      const { info } = this.#lookup(name);
      this.#promote(name);
      if (info.isDirectory()) {
        const children = this.readdirSync(name);
        for (let i = children.length - 1; i >= 0; i--) pending.push(path.join(name, children[i]));
      }
    }
  }
  #forOpen(file, flags) {
    const access = decodeOpenFlags(flags);
    const found = this.#optional(file);
    const action = V.openLayer(found?.index ?? -1, access.writable, access.create,
      access.exclusive, access.truncate, this.readonly);
    switch (action) {
      case 'source': return found.provider;
      case 'copy': this.#promote(file); break;
      case 'create': this.#parents(file); break;
      default: throw ioError(action, 'open', file);
    }
    return this.#upper;
  }
  openSync(file, flags = 'r', mode) {
    file = localName(file);
    return this.#forOpen(file, flags).openSync(file, flags, mode);
  }
  async open(file, flags = 'r', mode) {
    file = localName(file);
    return this.#forOpen(file, flags).open(file, flags, mode);
  }
  #delegate(file, op, method, ...args) {
    file = localName(file);
    return this.#lookup(file, op).provider[method](file, ...args);
  }
  statSync(file, options) { return this.#delegate(file, 'stat', 'statSync', options); }
  async stat(file, options) { return this.#delegate(file, 'stat', 'stat', options); }
  lstatSync(file, options) { return this.#delegate(file, 'stat', 'lstatSync', options); }
  async lstat(file, options) { return this.#delegate(file, 'stat', 'lstat', options); }

  #children(file) {
    if (!this.#lookup(file, 'scandir').info.isDirectory()) throw ioError('ENOTDIR', 'scandir', file);
    const seen = new Map();
    const limit = this.#hiddenBelow(file) ? 1 : this.#layers.length;
    for (let i = 0; i < limit; i++) {
      const layer = this.#layers[i];
      if (!lookupLayer(layer, file)?.isDirectory()) continue;
      for (const entry of layer.readdirSync(file, { withFileTypes: true })) {
        if (seen.has(entry.name) || (i > 0 && this.#hidden.has(path.join(file, entry.name)))) continue;
        seen.set(entry.name, new fs.Dirent(entry.name, entryType(entry), file));
      }
    }
    return seen;
  }
  readdirSync(file, options) {
    file = localName(file);
    const entries = this.#children(file);
    if (!options?.recursive) return [...(options?.withFileTypes ? entries.values() : entries.keys())];
    const result = [];
    const stack = [{ prefix: '', list: entries.values() }];
    while (stack.length) {
      const { prefix, list } = stack[stack.length - 1];
      const { value: child, done } = list.next();
      if (done) { stack.pop(); continue; }
      const name = prefix + child.name;
      result.push(options.withFileTypes ? new fs.Dirent(name, entryType(child), file) : name);
      if (child.isDirectory()) {
        stack.push({ prefix: name + '/', list: this.#children(path.join(file, name)).values() });
      }
    }
    return result;
  }
  async readdir(file, options) { return this.readdirSync(file, options); }
  mkdirSync(file, options) {
    file = localName(file);
    allowMutation(this, 'mkdir', file);
    const found = this.#optional(file);
    if (found) {
      if (options?.recursive && found.info.isDirectory()) return;
      throw ioError('EEXIST', 'mkdir', file);
    }
    if (options?.recursive && path.dirname(file) !== '/') this.mkdirSync(path.dirname(file), options);
    this.#parents(file);
    return this.#upper.mkdirSync(file, options);
  }
  async mkdir(file, options) { return this.mkdirSync(file, options); }
  unlinkSync(file) {
    file = localName(file);
    allowMutation(this, 'unlink', file);
    const { info, index } = this.#lookup(file, 'unlink');
    if (index === 0) this.#upper.unlinkSync(file);
    if (info.isDirectory()) throw ioError('EISDIR', 'unlink', file);
    this.#hidden.add(file);
  }
  async unlink(file) { this.unlinkSync(file); }
  rmdirSync(file) {
    file = localName(file);
    allowMutation(this, 'rmdir', file);
    const { index } = this.#lookup(file, 'rmdir');
    if (this.#children(file).size > 0) throw ioError('ENOTEMPTY', 'rmdir', file);
    if (index === 0) this.#upper.rmdirSync(file);
    this.#hidden.add(file);
  }
  async rmdir(file) { this.rmdirSync(file); }
  renameSync(src, dst) {
    src = localName(src);
    dst = localName(dst);
    allowMutation(this, 'rename', src);
    const source = this.#lookup(src, 'rename');
    if (src === dst) return;
    const target = this.#optional(dst);
    const directory = source.info.isDirectory();
    if (target) {
      if (directory !== target.info.isDirectory()) throw ioError(directory ? 'ENOTDIR' : 'EISDIR', 'rename', dst);
      if (directory) {
        if (this.#children(dst).size) throw ioError('ENOTEMPTY', 'rename', dst);
        if (target.index !== 0) throw ioError('EXDEV', 'rename', dst);
      }
    }
    if (directory) this.#promoteTree(src);
    else this.#promote(src);
    this.#parents(dst);
    this.#upper.renameSync(src, dst);
    this.#hidden.add(src);
    this.#hidden.add(dst);
  }
  async rename(src, dst) { this.renameSync(src, dst); }
  copyFileSync(src, dst, mode) {
    src = localName(src);
    dst = localName(dst);
    allowMutation(this, 'copyfile', dst);
    const found = this.#optional(dst);
    if (found && (mode & C.COPYFILE_EXCL)) throw ioError('EEXIST', 'copyfile', dst);
    if (found?.info.isDirectory()) throw ioError('EISDIR', 'copyfile', dst);
    const bytes = this.readFileSync(src);
    this.#parents(dst);
    this.#upper.writeFileSync(dst, bytes);
  }
  async copyFile(src, dst, mode) { this.copyFileSync(src, dst, mode); }
  linkSync(src, dst) {
    src = localName(src);
    dst = localName(dst);
    allowMutation(this, 'link', dst);
    if (this.#optional(dst)) throw ioError('EEXIST', 'link', dst);
    this.#promote(src);
    this.#parents(dst);
    this.#upper.linkSync(src, dst);
  }
  async link(src, dst) { this.linkSync(src, dst); }
  symlinkSync(target, file, type) {
    file = localName(file);
    allowMutation(this, 'symlink', file);
    if (this.#optional(file)) throw ioError('EEXIST', 'symlink', file);
    this.#parents(file);
    this.#upper.symlinkSync(target, file, type);
  }
  async symlink(target, file, type) { this.symlinkSync(target, file, type); }
  readlinkSync(file, options) { return this.#delegate(file, 'readlink', 'readlinkSync', options); }
  async readlink(file, options) { return this.#delegate(file, 'readlink', 'readlink', options); }
  realpathSync(file, options) { return this.#delegate(file, 'realpath', 'realpathSync', options); }
  async realpath(file, options) { return this.#delegate(file, 'realpath', 'realpath', options); }
  accessSync(file, mode) { return this.#delegate(file, 'access', 'accessSync', mode); }
  async access(file, mode) { return this.#delegate(file, 'access', 'access', mode); }
  #metadata(file, method, ...args) {
    file = localName(file);
    allowMutation(this, method, file);
    this.#promote(file);
    return this.#upper[method](file, ...args);
  }
  chmodSync(file, mode) { return this.#metadata(file, 'chmodSync', mode); }
  lchmodSync(file, mode) { return this.#metadata(file, 'lchmodSync', mode); }
  chownSync(file, uid, gid) { return this.#metadata(file, 'chownSync', uid, gid); }
  lchownSync(file, uid, gid) { return this.#metadata(file, 'lchownSync', uid, gid); }
  utimesSync(file, a, m) { return this.#metadata(file, 'utimesSync', a, m); }
  lutimesSync(file, a, m) { return this.#metadata(file, 'lutimesSync', a, m); }
  watch(file, options) { return this.#delegate(file, 'watch', 'watch', options); }
  watchAsync(file, options) { return this.#delegate(file, 'watch', 'watchAsync', options); }
  watchFile(file, options, listener) { return this.#delegate(file, 'watch', 'watchFile', options, listener); }
  unwatchFile(file, listener) { return this.#delegate(file, 'watch', 'unwatchFile', listener); }
}

// Poll provider metadata instead of intercepting writes: a custom content
// callback can change independently of our handle and descriptor operations.
function snapshot(provider, file, bigint) {
  try { return provider.statSync(file, { bigint }); }
  catch { return null; }
}
function eventKind(before, now) {
  if (!!before !== !!now) return 'rename';
  if (now && (now.mtimeMs !== before.mtimeMs || now.size !== before.size)) return 'change';
}
class PollingWatcher extends R.builtins.events {
  #timer;
  start(options, interval, poll) {
    this.#timer = setInterval(poll, options.interval ?? interval);
    if (options.persistent === false) this.unref();
  }
  cancel() {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }
  ref() { this.#timer?.ref(); return this; }
  unref() { this.#timer?.unref(); return this; }
}
class VFSWatcher extends PollingWatcher {
  #provider;
  #file;
  #recursive;
  #buffer;
  #signal;
  #abort;
  #last;
  #entries = new Map();
  #closed = false;
  constructor(provider, file, options = {}) {
    super();
    this.#provider = provider;
    this.#file = file;
    this.#recursive = options.recursive === true;
    this.#buffer = options.encoding === 'buffer';
    this.#signal = options.signal;
    if (this.#signal?.aborted) { this.close(); return; }
    if (this.#signal) {
      this.#abort = () => this.close();
      this.#signal.addEventListener('abort', this.#abort, { once: true });
    }
    this.#last = snapshot(provider, file);
    if (this.#last?.isDirectory()) this.#discover(false);
    this.start(options, 100, () => this.#poll());
  }
  #notify(event, name) {
    if (event && !this.#closed) this.emit('change', event, this.#buffer ? Buffer.from(name) : name);
  }
  #discover(announce) {
    const pending = [''];
    while (pending.length && !this.#closed) {
      const prefix = pending.pop();
      let children;
      try {
        const dir = prefix ? path.join(this.#file, prefix.slice(0, -1)) : this.#file;
        children = this.#provider.readdirSync(dir, { withFileTypes: true });
      } catch { continue; }
      for (const child of children) {
        const relative = prefix + child.name;
        if (this.#recursive && child.isDirectory()) {
          pending.push(relative + '/');
        } else if (!this.#entries.has(relative)) {
          const info = snapshot(this.#provider, path.join(this.#file, relative));
          this.#entries.set(relative, info);
          if (announce) this.#notify('rename', relative);
        }
      }
    }
  }
  #poll() {
    if (this.#closed) return;
    if (!this.#last?.isDirectory()) {
      const now = snapshot(this.#provider, this.#file);
      this.#notify(eventKind(this.#last, now), path.basename(this.#file));
      this.#last = now;
      return;
    }
    this.#discover(true);
    for (const [relative, previous] of this.#entries) {
      const now = snapshot(this.#provider, path.join(this.#file, relative));
      const event = eventKind(previous, now);
      if (event === 'rename' && !now) this.#entries.delete(relative);
      else if (event) this.#entries.set(relative, now);
      this.#notify(event, relative);
    }
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.cancel();
    this.#entries.clear();
    if (this.#abort) this.#signal.removeEventListener('abort', this.#abort);
    this.emit('close');
  }
}
class VFSStatWatcher extends PollingWatcher {
  #closed = false;
  constructor(provider, file, options = {}) {
    super();
    const bigint = options.bigint === true;
    const current = () => snapshot(provider, file, bigint) ?? stats.createZeroStats({ bigint });
    let last = current();
    this.start(options, 5007, () => {
      if (this.#closed) return;
      const now = current();
      if (eventKind(last, now) || now.ctimeMs !== last.ctimeMs) {
        const before = last;
        last = now;
        this.emit('change', now, before);
      }
    });
  }
  hasNoListeners() { return this.listenerCount('change') === 0; }
  stop() {
    if (this.#closed) return;
    this.#closed = true;
    this.cancel();
    this.emit('stop');
  }
}
function watchDone() { return { value: undefined, done: true }; }
class VFSWatchAsyncIterable {
  #watcher;
  #waiting = [];
  #events = [];
  #failure;
  #closed = false;
  constructor(provider, file, options = {}) {
    const { signal, ...rest } = options;
    const watcher = this.#watcher = new VFSWatcher(provider, file, rest);
    watcher.on('change', (eventType, filename) => {
      const item = { value: { eventType, filename }, done: false };
      if (this.#waiting.length) this.#waiting.shift().resolve(item);
      else if (this.#events.length < 1024) this.#events.push(item);
    });
    const abort = () => {
      const error = U.abortError(signal);
      // Only the first outstanding next() observes the abort. Remaining
      // consumers see a completed iterator when the watcher closes.
      if (this.#waiting.length) this.#waiting.shift().reject(error);
      else this.#failure = error;
      watcher.close();
    };
    watcher.once('close', () => {
      this.#closed = true;
      this.#events.length = 0;
      for (const waiter of this.#waiting) waiter.resolve(watchDone());
      this.#waiting.length = 0;
      signal?.removeEventListener('abort', abort);
    });
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  }
  [Symbol.asyncIterator]() { return this; }
  next() {
    if (this.#failure) {
      const failure = this.#failure;
      this.#failure = undefined;
      return Promise.reject(failure);
    }
    if (this.#closed) return Promise.resolve(watchDone());
    if (this.#events.length) return Promise.resolve(this.#events.shift());
    return new Promise((resolve, reject) => this.#waiting.push({ resolve, reject }));
  }
  return() { this.#watcher.close(); return Promise.resolve(watchDone()); }
  throw() { return this.return(); }
}

// Memory descriptors occupy a separate namespace. A lookup here never falls
// through to a host file, even after a handle has been closed.
const VFS_FD_MASK = 0x40000000;
let nextFd = 0;
const descriptors = new Map();
class VirtualFD {
  #fd;
  #entry;
  constructor(fd, entry) { this.#fd = fd; this.#entry = entry; }
  get fd() { return this.#fd; }
  get entry() { return this.#entry; }
  getAsyncId() { return this.#fd; }
  async close() { await this.#entry.close(); closeVirtualFd(this.#fd); }
  closeSync() { this.#entry.closeSync(); closeVirtualFd(this.#fd); }
}
function openVirtualFd(entry) {
  const fd = VFS_FD_MASK | nextFd++;
  descriptors.set(fd, new VirtualFD(fd, entry));
  return fd;
}
function getVirtualFd(fd) { return descriptors.get(fd); }
function closeVirtualFd(fd) { return descriptors.delete(fd); }
function requireFd(fd, op) {
  const vfd = getVirtualFd(fd);
  if (!vfd) throw ioError('EBADF', op);
  return vfd;
}
function notRoot(file, op, normalize) {
  const name = normalize(file);
  if (name === '/') throw ioError('EBUSY', op, file);
  return name;
}
function encodeName(file, options) {
  const { encoding } = U.getOptions(options);
  if (!encoding || encoding === 'utf8' || encoding === 'utf-8') return file;
  const bytes = Buffer.from(file);
  return encoding === 'buffer' ? bytes : bytes.toString(encoding);
}
function formatDirents(entries, file, options) {
  if (options?.withFileTypes === true) {
    for (const child of entries) {
      child.parentPath = file;
      if (options.recursive === true && child.name.includes('/')) {
        child.parentPath = path.join(file, path.dirname(child.name));
        child.name = path.basename(child.name);
      }
    }
  }
  return entries;
}
function temporaryName(prefix, normalize) {
  const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let name = normalize(prefix);
  if (prefix.endsWith('/') && !name.endsWith('/')) name += '/';
  for (let i = 0; i < 6; i++) name += chars[Math.floor(Math.random() * chars.length)];
  return name;
}
function deliver(promise, cb, result = true) {
  promise.then(value => result ? cb(null, value) : cb(null), error => cb(error));
}
function deferred(cb, operation, result = false) {
  try {
    const value = operation();
    if (result) process.nextTick(cb, null, value);
    else process.nextTick(cb, null);
  } catch (error) { process.nextTick(cb, error); }
}
class VirtualDir {
  #path;
  #iterator;
  constructor(file, entries) {
    this.#path = file;
    this.#iterator = entries.values();
  }
  get path() { return this.#path; }
  #assertOpen() {
    if (!this.#iterator)
      throw R.codedError(new Error('Directory handle was closed'), 'ERR_DIR_CLOSED');
  }
  readSync() {
    this.#assertOpen();
    return this.#iterator.next().value ?? null;
  }
  async read(cb) {
    if (typeof cb !== 'function') return this.readSync();
    deferred(cb, () => this.readSync(), true);
  }
  closeSync() {
    this.#assertOpen();
    this.#iterator = null;
  }
  async close(cb) {
    this.closeSync();
    if (typeof cb === 'function') process.nextTick(cb, null);
  }
  async *entries() {
    this.#assertOpen();
    try {
      for (let item; (item = this.readSync()) !== null;) yield item;
    } finally { this[Symbol.dispose](); }
  }
  [Symbol.dispose]() { if (this.#iterator) this.closeSync(); }
  async [Symbol.asyncDispose]() { this[Symbol.dispose](); }
}
VirtualDir.prototype[Symbol.asyncIterator] = VirtualDir.prototype.entries;

function streamClosed(state, error, done) {
  if (state.close && state.fd !== null) {
    // The caller may already have closed a supplied fd. Preserve the original
    // read/write error if closing it again reports EBADF.
    try { state.vfs.closeSync(state.fd); } catch {}
    state.fd = null;
  }
  done(error);
}
class VirtualReadStream extends R.builtins.stream.Readable {
  #state;
  #bytes;
  #offset;
  #until;
  constructor(vfs, file, options = {}) {
    const { start = 0, end = Infinity, fd, highWaterMark = 65536, encoding, ...rest } = options;
    U.integer(start, 'start', 0, Number.MAX_SAFE_INTEGER);
    if (end !== Infinity) U.integer(end, 'end', 0, Number.MAX_SAFE_INTEGER);
    if (start > end) throw U.outOfRange('start', '<= "end" (here: ' + end + ')', start);
    super({ ...rest, highWaterMark, encoding });
    this.#state = { vfs, file, fd: fd ?? null, close: options.autoClose !== false };
    this.#offset = start;
    this.#until = end + 1;
    this.bytesRead = 0;
    this.pending = true;
  }
  get path() { return this.#state.file; }
  _construct(done) {
    const state = this.#state;
    try { state.fd ??= state.vfs.openSync(state.file); }
    catch (error) { done(error); return; }
    done();
    this.emit('open', state.fd);
    this.emit('ready');
  }
  _read(size) {
    if (this.destroyed || this.#state.fd === null) return this.destroy(ioError('EBADF', 'read'));
    if (!this.#bytes) {
      try { this.#bytes = requireFd(this.#state.fd, 'read').entry.readFileSync(); }
      catch (error) { this.destroy(error); return; }
      this.pending = false;
      this.#until = Math.min(this.#until, this.#bytes.length);
    }
    if (this.#offset < this.#until) {
      const next = Math.min(this.#offset + size, this.#until);
      const chunk = this.#bytes.subarray(this.#offset, next);
      this.#offset = next;
      this.bytesRead += chunk.length;
      this.push(chunk);
    }
    if (this.#offset >= this.#until) this.push(null);
  }
  _destroy(error, done) { streamClosed(this.#state, error, done); }
}
class VirtualWriteStream extends R.builtins.stream.Writable {
  #state;
  constructor(vfs, file, options = {}) {
    const { highWaterMark = 65536, ...rest } = options;
    if (options.start !== undefined) U.integer(options.start, 'start', 0, Number.MAX_SAFE_INTEGER);
    super({ ...rest, highWaterMark });
    this.bytesWritten = 0;
    this.pending = true;
    const state = this.#state = { vfs, file, fd: options.fd ?? null, close: options.autoClose !== false };
    try {
      state.fd ??= vfs.openSync(file, options.flags || 'w');
      const vfd = getVirtualFd(state.fd);
      if (vfd && options.start !== undefined) vfd.entry.position = options.start;
    } catch (error) {
      process.nextTick(() => this.destroy(error));
      return;
    }
    process.nextTick(() => { this.emit('open', state.fd); this.emit('ready'); });
  }
  get path() { return this.#state.file; }
  _write(chunk, encoding, done) {
    const { vfs, fd } = this.#state;
    if (this.destroyed || fd === null) return done(ioError('EBADF', 'write'));
    try {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk;
      vfs.writeSync(fd, buffer, 0, buffer.length, null);
      this.bytesWritten += buffer.length;
      this.pending = false;
    } catch (error) { done(error); return; }
    done();
  }
  _final(done) { done(); }
  _destroy(error, done) { streamClosed(this.#state, error, done); }
}
let warned = false;
class VirtualFileSystem {
  #provider;
  #promises;
  #mount = null;
  #id;
  constructor(providerOrOptions, options = {}) {
    if (typeof providerOrOptions?.openSync === 'function') this.#provider = providerOrOptions;
    else if (providerOrOptions && typeof providerOrOptions === 'object') options = providerOrOptions;
    const warn = options.emitExperimentalWarning;
    if (warn !== undefined && typeof warn !== 'boolean')
      throw R.invalidArgType('options.emitExperimentalWarning', 'boolean', warn);
    if (warn !== false && !warned) {
      warned = true;
      process.emitWarning('VirtualFileSystem is an experimental feature and might change at any time', 'ExperimentalWarning');
    }
    this.#provider ??= new MemoryProvider();
    if (options[kReserved] === true) {
      this.#id = -1;
      this.#mount = vfsBase();
    } else {
      // A Worker needs to reuse exactly the same source path even when
      // preloads created a different number of mounts in each context.
      this.#id = options[kLoadLayer] === true ? 0 : nextLayer++;
    }
  }
  get provider() { return this.#provider; }
  get mountPoint() { return this.#mount; }
  get mountPointURL() { return this.#mount && R.builtins.url.pathToFileURL(this.#mount).href; }
  get mounted() { return this.#mount !== null; }
  get readonly() { return this.#provider.readonly; }
  mount() {
    if (this.mounted) throw invalidState('VFS is already mounted');
    rootVolume ??= new VirtualFileSystem(new ReservedRootProvider(), {
      emitExperimentalWarning: false, [kReserved]: true,
    });
    // The layer owns its path regardless of provider type. Defer provider
    // methods to the actual request, including for user-defined providers.
    this.#mount = getLayerRoot(this.#id);
    layers.set(this.#id, this);
    R.vfsHandlers = publicHandlers;
    return this.#mount;
  }
  unmount() {
    if (this.mounted) R.purgeModules?.(this.#mount);
    layers.delete(this.#id);
    if (layers.size === 0) R.vfsHandlers = null;
    this.#mount = null;
  }
  [Symbol.dispose]() { if (this.mounted) this.unmount(); }
  shouldHandleNormalized(file) {
    return this.mounted && (file === this.#mount || file.startsWith(this.#mount + '/'));
  }
  #local = file => {
    if (!this.mounted) return path.normalize(file);
    const resolved = path.resolve(file);
    if (!this.shouldHandleNormalized(resolved)) throw ioError('ENOENT', 'open', file);
    return getRelativePath(resolved, this.#mount);
  };
  #public = file => {
    if (!this.mounted || file === undefined) return file;
    return file === '/' ? this.#mount : path.join(this.#mount, file);
  };
  existsSync(file) {
    try { return this.#provider.existsSync(this.#local(file)); } catch { return false; }
  }
  statSync(file, options) { return this.#provider.statSync(this.#local(file), options); }
  lstatSync(file, options) { return this.#provider.lstatSync(this.#local(file), options); }
  readFileSync(file, options) { return this.#provider.readFileSync(this.#local(file), options); }
  writeFileSync(file, data, options) { this.#provider.writeFileSync(this.#local(file), data, options); }
  appendFileSync(file, data, options) { this.#provider.appendFileSync(this.#local(file), data, options); }
  readdirSync(file, options) {
    return formatDirents(this.#provider.readdirSync(this.#local(file), options), file, options);
  }
  mkdirSync(file, options) { return this.#public(this.#provider.mkdirSync(this.#local(file), options)); }
  rmdirSync(file) { this.#provider.rmdirSync(notRoot(file, 'rmdir', this.#local)); }
  unlinkSync(file) { this.#provider.unlinkSync(this.#local(file)); }
  renameSync(src, dst) { this.#provider.renameSync(notRoot(src, 'rename', this.#local), notRoot(dst, 'rename', this.#local)); }
  copyFileSync(src, dst, mode) { this.#provider.copyFileSync(this.#local(src), this.#local(dst), mode); }
  realpathSync(file, options) { return encodeName(this.#public(this.#provider.realpathSync(this.#local(file))), options); }
  readlinkSync(file, options) { return encodeName(this.#provider.readlinkSync(this.#local(file)), options); }
  symlinkSync(target, file, type) { this.#provider.symlinkSync(target, this.#local(file), type); }
  accessSync(file, mode) { this.#provider.accessSync(this.#local(file), mode); }
  rmSync(file, options) {
    let info;
    try { info = this.lstatSync(file); }
    catch (error) {
      if (options?.force === true && error.code === 'ENOENT') return;
      throw error;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) return this.unlinkSync(file);
    if (options?.recursive !== true) throw ioError('EISDIR', 'rm', file);
    for (const name of this.readdirSync(file)) this.rmSync(path.join(file, name), options);
    this.rmdirSync(file);
  }
  truncateSync(file, len = 0) {
    const handle = this.#provider.openSync(this.#local(file), 'r+');
    try { handle.truncateSync(len < 0 ? 0 : len); } finally { handle.closeSync(); }
  }
  ftruncateSync(fd, len = 0) { requireFd(fd, 'ftruncate').entry.truncateSync(len); }
  linkSync(src, dst) { this.#provider.linkSync(this.#local(src), this.#local(dst)); }
  chmodSync(file, mode) { this.#provider.chmodSync(this.#local(file), mode); }
  chownSync(file, uid, gid) { this.#provider.chownSync(this.#local(file), uid, gid); }
  lchownSync(file, uid, gid) { this.#provider.lchownSync(this.#local(file), uid, gid); }
  utimesSync(file, a, m) { this.#provider.utimesSync(this.#local(file), a, m); }
  lutimesSync(file, a, m) { this.#provider.lutimesSync(this.#local(file), a, m); }
  mkdtempSync(prefix) {
    const name = temporaryName(prefix, this.#local);
    this.#provider.mkdirSync(name);
    return this.#public(name);
  }
  mkstempSync(prefix) {
    const name = temporaryName(prefix, this.#local);
    return { path: this.#public(name), fd: openVirtualFd(this.#provider.openSync(name, 'wx+', 0o600)) };
  }
  opendirSync(file, options) {
    return new VirtualDir(file, this.readdirSync(file, { withFileTypes: true, recursive: options?.recursive }));
  }
  openAsBlob(file, options) {
    return new R.builtins.buffer.Blob([this.readFileSync(file)], { type: options?.type || '' });
  }
  openSync(file, flags = 'r', mode) {
    return openVirtualFd(this.#provider.openSync(this.#local(file), flags, mode));
  }
  closeSync(fd) { requireFd(fd, 'close').closeSync(); }
  readSync(fd, buffer, offset, length, position) {
    return requireFd(fd, 'read').entry.readSync(buffer, offset, length, position);
  }
  writeSync(fd, buffer, offset, length, position) {
    return requireFd(fd, 'write').entry.writeSync(buffer, offset, length, position);
  }
  fstatSync(fd, options) { return requireFd(fd, 'fstat').entry.statSync(options); }

  #callback(method, file, options, cb) {
    if (typeof options === 'function') { cb = options; options = undefined; }
    // Translate links and mount paths before applying the public encoding.
    const encode = method === 'realpath' || method === 'readlink';
    let promise = this.#provider[method](this.#local(file), encode ? undefined : options);
    if (method === 'readdir') promise = promise.then(value => formatDirents(value, file, options));
    if (method === 'realpath') promise = promise.then(this.#public);
    if (encode) promise = promise.then(value => encodeName(value, options));
    deliver(promise, cb, method !== 'access');
  }
  readFile(file, options, cb) { this.#callback('readFile', file, options, cb); }
  writeFile(file, data, options, cb) {
    if (typeof options === 'function') { cb = options; options = undefined; }
    deliver(this.#provider.writeFile(this.#local(file), data, options), cb, false);
  }
  stat(file, options, cb) { this.#callback('stat', file, options, cb); }
  lstat(file, options, cb) { this.#callback('lstat', file, options, cb); }
  readdir(file, options, cb) { this.#callback('readdir', file, options, cb); }
  realpath(file, options, cb) { this.#callback('realpath', file, options, cb); }
  readlink(file, options, cb) { this.#callback('readlink', file, options, cb); }
  access(file, mode, cb) { this.#callback('access', file, mode, cb); }
  open(file, flags, mode, cb) {
    if (typeof flags === 'function') { cb = flags; flags = 'r'; mode = undefined; }
    else if (typeof mode === 'function') { cb = mode; mode = undefined; }
    this.#provider.open(this.#local(file), flags, mode)
      .then(handle => cb(null, openVirtualFd(handle)), err => cb(err));
  }
  close(fd, cb) {
    const handle = getVirtualFd(fd);
    if (!handle) return process.nextTick(cb, ioError('EBADF', 'close'));
    handle.entry.close().then(() => { closeVirtualFd(fd); cb(null); }, err => cb(err));
  }
  #io(op, fd, buffer, offset, length, position, cb) {
    const handle = getVirtualFd(fd);
    if (!handle) return process.nextTick(cb, ioError('EBADF', op));
    handle.entry[op](buffer, offset, length, position)
      .then(value => cb(null, op === 'read' ? value.bytesRead : value.bytesWritten, buffer), err => cb(err));
  }
  read(fd, buffer, offset, length, position, cb) { this.#io('read', fd, buffer, offset, length, position, cb); }
  write(fd, buffer, offset, length, position, cb) { this.#io('write', fd, buffer, offset, length, position, cb); }
  rm(file, options, cb) {
    if (typeof options === 'function') { cb = options; options = undefined; }
    deferred(cb, () => this.rmSync(file, options));
  }
  fstat(fd, options, cb) {
    if (typeof options === 'function') { cb = options; options = undefined; }
    const handle = getVirtualFd(fd);
    if (!handle) return process.nextTick(cb, ioError('EBADF', 'fstat'));
    deliver(handle.entry.stat(options), cb);
  }
  truncate(file, len, cb) {
    if (typeof len === 'function') { cb = len; len = 0; }
    deferred(cb, () => this.truncateSync(file, len));
  }
  ftruncate(fd, len, cb) {
    if (typeof len === 'function') { cb = len; len = 0; }
    deferred(cb, () => this.ftruncateSync(fd, len));
  }
  link(src, dst, cb) { deferred(cb, () => this.linkSync(src, dst)); }
  mkdtemp(prefix, options, cb) {
    deferred(typeof options === 'function' ? options : cb, () => this.mkdtempSync(prefix), true);
  }
  mkstemp(prefix, options, cb) {
    deferred(typeof options === 'function' ? options : cb, () => this.mkstempSync(prefix), true);
  }
  opendir(file, options, cb) {
    if (typeof options === 'function') { cb = options; options = undefined; }
    deferred(cb, () => this.opendirSync(file, options), true);
  }
  createReadStream(file, options) { return new VirtualReadStream(this, file, options); }
  createWriteStream(file, options) { return new VirtualWriteStream(this, file, options); }
  watch(file, options, listener) {
    if (typeof options === 'function') { listener = options; options = {}; }
    const watcher = this.#provider.watch(this.#local(file), options);
    if (listener) watcher.on('change', listener);
    return watcher;
  }
  watchFile(file, options, listener) {
    if (typeof options === 'function') { listener = options; options = {}; }
    return this.#provider.watchFile(this.#local(file), options, listener);
  }
  unwatchFile(file, listener) { this.#provider.unwatchFile(this.#local(file), listener); }
  get promises() {
    if (!this.#promises) this.#promises = promisesFor(this.#provider, this.#local, this.#public);
    return this.#promises;
  }
}
function promisesFor(provider, normalize, publicName) {
  return Object.freeze({
    async readFile(file, options) { return provider.readFile(normalize(file), options); },
    async writeFile(file, data, options) { return provider.writeFile(normalize(file), data, options); },
    async appendFile(file, data, options) { return provider.appendFile(normalize(file), data, options); },
    async stat(file, options) { return provider.stat(normalize(file), options); },
    async lstat(file, options) { return provider.lstat(normalize(file), options); },
    async readdir(file, options) {
      return formatDirents(await provider.readdir(normalize(file), options), file, options);
    },
    async mkdir(file, options) { return publicName(await provider.mkdir(normalize(file), options)); },
    async rmdir(file) { return provider.rmdir(notRoot(file, 'rmdir', normalize)); },
    async unlink(file) { return provider.unlink(normalize(file)); },
    async rename(src, dst) { return provider.rename(notRoot(src, 'rename', normalize), notRoot(dst, 'rename', normalize)); },
    async copyFile(src, dst, mode) { return provider.copyFile(normalize(src), normalize(dst), mode); },
    async realpath(file, options) { return encodeName(publicName(await provider.realpath(normalize(file))), options); },
    async readlink(file, options) { return encodeName(await provider.readlink(normalize(file)), options); },
    async symlink(target, file, type) { return provider.symlink(target, normalize(file), type); },
    async access(file, mode) { return provider.access(normalize(file), mode); },
    async rm(file, options) {
      const local = normalize(file);
      let info;
      try { info = await provider.lstat(local); }
      catch (error) {
        if (options?.force === true && error.code === 'ENOENT') return;
        throw error;
      }
      if (!info.isDirectory() || info.isSymbolicLink()) return provider.unlink(local);
      if (options?.recursive !== true) throw ioError('EISDIR', 'rm', file);
      for (const name of await provider.readdir(local)) await this.rm(path.join(file, name), options);
      await this.rmdir(file);
    },
    async truncate(file, len = 0) {
      const handle = await provider.open(normalize(file), 'r+');
      try { await handle.truncate(len); } finally { await handle.close(); }
    },
    async link(src, dst) { return provider.link(normalize(src), normalize(dst)); },
    async mkdtemp(prefix) {
      const file = temporaryName(prefix, normalize);
      await provider.mkdir(file);
      return publicName(file);
    },
    async mkstemp(prefix) {
      const file = temporaryName(prefix, normalize);
      return { __proto__: null, path: publicName(file), fd: openVirtualFd(provider.openSync(file, 'wx+', 0o600)) };
    },
    async chmod(file, mode) { provider.chmodSync(normalize(file), mode); },
    async chown(file, uid, gid) { provider.chownSync(normalize(file), uid, gid); },
    async lchown(file, uid, gid) { provider.lchownSync(normalize(file), uid, gid); },
    async utimes(file, a, m) { provider.utimesSync(normalize(file), a, m); },
    async lutimes(file, a, m) { provider.lutimesSync(normalize(file), a, m); },
    async open(file, flags, mode) { return openVirtualFd(provider.openSync(normalize(file), flags, mode)); },
    async lchmod(file, mode) { provider.lchmodSync(normalize(file), mode); },
    watch(file, options) { return provider.watchAsync(normalize(file), options); },
  });
}
function create(provider, options) {
  if (provider && typeof provider === 'object' && !(provider instanceof VirtualProvider))
    return new VirtualFileSystem(undefined, provider);
  return new VirtualFileSystem(provider, options);
}
let reservedPath;
function vfsBase() { return reservedPath ??= R.builtins.os.devNull + '/vfs'; }
function getRelativePath(file, mount) { return file === mount ? '/' : '/' + path.relative(mount, file); }
function getNormalizedVfsRoot() { return path.resolve(vfsBase()); }
function getLayerRoot(id) { return vfsBase() + '/' + id; }
function getLayerIdFromPath(file) {
  const component = file.slice(getNormalizedVfsRoot().length + 1).split(/[\\/]/, 1)[0];
  return /^[0-9]+$/.test(component) ? Number(component) : -1;
}
function isLayerId(segment) {
  const id = +segment;
  return Number.isInteger(id) && id >= 0 && String(id) === segment;
}
// The directory above the mounted layers has no host counterpart. Only a
// layer itself may service names below its mount, including symlink targets.
class ReservedRootProvider extends VirtualProvider {
  get readonly() { return true; }
  #check(file, op) {
    if (file === '/') return;
    const id = file.slice(1);
    if (!isLayerId(id) || !layers.has(Number(id))) throw ioError('ENOENT', op, file);
  }
  #deny(file, op) {
    this.#check(file, op);
    throw ioError('EROFS', op, file);
  }
  openSync(file, flags = 'r') {
    const access = decodeOpenFlags(flags);
    if (access.create || access.writable) throw ioError('EROFS', 'open', file);
    this.#check(file, 'open');
    throw ioError('EISDIR', 'open', file);
  }
  async open(...args) { return this.openSync(...args); }
  statSync(file, options) {
    this.#check(file, 'stat');
    return stats.createDirectoryStats({ mode: 0o555, bigint: options?.bigint });
  }
  async stat(...args) { return this.statSync(...args); }
  readdirSync(file, options) {
    if (file !== '/') throw ioError('ENOENT', 'scandir', file);
    const ids = [...layers.keys()].sort((a, b) => a - b);
    const typed = options?.withFileTypes === true;
    const result = ids.map(id => typed ? new fs.Dirent(String(id), C.UV_DIRENT_DIR, '/') : String(id));
    if (options?.recursive) {
      for (const id of ids) {
        const provider = layers.get(id).provider;
        for (const child of provider.readdirSync('/', { recursive: true, withFileTypes: typed })) {
          // Keep the provider's actual Dirent type. formatDirents will
          // distribute the prefix between parentPath and name.
          if (typed) child.name = id + '/' + child.name;
          result.push(typed ? child : id + '/' + child);
        }
      }
    }
    return result;
  }
  async readdir(...args) { return this.readdirSync(...args); }
  readlinkSync(file) {
    this.#check(file, 'readlink');
    throw ioError('EINVAL', 'readlink', file);
  }
  async readlink(...args) { return this.readlinkSync(...args); }
  realpathSync(file) { this.#check(file, 'realpath'); return file; }
  async realpath(file) { return this.realpathSync(file); }
  mkdirSync(file, options) {
    if (!this.existsSync(file)) throw ioError('EROFS', 'mkdir', file);
    if (!options?.recursive) throw ioError('EEXIST', 'mkdir', file);
  }
  async mkdir(...args) { return this.mkdirSync(...args); }
  unlinkSync(file) { this.#deny(file, 'unlink'); }
  async unlink(file) { this.unlinkSync(file); }
  rmdirSync(file) { this.#deny(file, 'rmdir'); }
  async rmdir(file) { this.rmdirSync(file); }
  chmodSync(file) { this.#deny(file, 'chmod'); }
  lchmodSync(file) { this.chmodSync(file); }
  chownSync(file) { this.#deny(file, 'chown'); }
  utimesSync(file) { this.#deny(file, 'utime'); }
  lutimesSync(file) { this.utimesSync(file); }
}

// Buffers and file URLs can identify the same mount as a string. Do not
// reinterpret real paths or send a virtual path to the host after ".."
// traverses out of the reserved namespace.
function route(input) {
  let file;
  if (typeof input === 'string') file = input;
  else if (input instanceof Uint8Array) file = Buffer.from(input).toString();
  else if (input instanceof R.builtins.url.URL) file = R.builtins.url.fileURLToPath(input);
  else return null;
  if (!file.includes('vfs')) return null;
  const root = vfsBase();
  const resolved = path.resolve(file);
  if (resolved !== root && !resolved.startsWith(root + '/')) {
    if (!file.includes('..')) return null;
    const absolute = file.startsWith('/') ? file : process.cwd() + '/' + file;
    const components = [];
    const depth = root.split('/').length - 1;
    for (const part of absolute.split('/')) {
      if (part === '..') {
        if (components.length === depth && '/' + components.join('/') === root)
          return { file, volume: null };
        components.pop();
      } else if (part && part !== '.') components.push(part);
    }
    return null;
  }
  U.pathOf(input);
  if (!layers.size || (input instanceof Uint8Array && !Buffer.isBuffer(input)))
    return { file, volume: null };
  const owner = layers.get(getLayerIdFromPath(resolved));
  const volume = owner?.shouldHandleNormalized(resolved) ? owner : rootVolume;
  return { file, volume, reserved: volume === rootVolume };
}

// The public cp walker owns filter ordering, ancestry checks, overwrite
// policy, permissions and timestamps. Restrict all of its requests to the
// two named memory volumes, even parent lookups and link destinations.
function virtualCopy(src, dest, opts, synchronous) {
  const source = route(src);
  const target = route(dest);
  if (!source && !target) return;
  return request => {
    const [op, file, value, mode] = request;
    // Native cpSync and unfiltered directory creation bypass the JS hooks
    // in Node. Report the non-directory component without calling the OS.
    if (synchronous) throw ioError('ENOTDIR', opts.dereference ? 'stat' : 'lstat',
                                   source?.file ?? target.file);
    if (!source?.volume?.mounted) throw ioError('ENOTDIR', op, file);
    if (!target?.volume?.mounted) throw ioError('EXDEV', 'copyfile', source.file);
    const volume = op === 'readdir' || op === 'closedir' ? source.volume :
      route(op === 'symlink' ? value : file)?.volume;
    if (volume !== source.volume && volume !== target.volume) {
      if (op === 'stat' || op === 'lstat') throw ioError('ENOENT', op, file);
      throw ioError('EXDEV', op, file);
    }
    const api = volume.promises;
    switch (op) {
      case 'stat':
      case 'lstat': return api[op](String(file), { bigint: value === true });
      case 'mkdir':
        if (request.promised === false) throw ioError('ENOTDIR', op, file);
        return api.mkdir(file, { mode: value });
      case 'opendir': return { id: volume.opendirSync(file) };
      case 'readdir': {
        const names = [];
        for (let i = 0; i < value; i++) {
          const child = file.readSync();
          if (!child) break;
          names.push(child.name, entryType(child));
        }
        return names;
      }
      case 'closedir': return file.closeSync();
      case 'scandir':
        return volume.readdirSync(file, { withFileTypes: true }).flatMap(child => [child.name, entryType(child)]);
      case 'copyfile':
        if (route(value)?.volume !== volume) throw ioError('EXDEV', op, file);
        return api.copyFile(file, value, mode);
      case 'readlink': return api.readlink(file, 'buffer');
      case 'symlink': return api.symlink(String(file), value);
      case 'utime': return api.utimes(file, value, mode);
      case 'unlink':
      case 'rmdir':
      case 'chmod': return api[op](file, value);
      default: return R.unsupported('fs.cp virtual operation ' + op);
    }
  };
}
function isVirtualFd(fd) {
  return Number.isInteger(fd) && fd >= VFS_FD_MASK && fd - VFS_FD_MASK < nextFd;
}
// Public scalar and vector methods already validate and normalize their
// arguments in fs.js. The native operations and this adapter both return a
// span for a read and the number of bytes consumed for a write.
function mountedFd(fd, op) {
  // Once the last volume is unmounted, public numeric descriptors are
  // inactive. The handle's own methods can still use its provider entry.
  if (!layers.size) throw ioError('EBADF', op);
  return requireFd(fd, op);
}
function virtualFdIO([op, fd, value, position, views, span], sync) {
  const { entry } = mountedFd(fd, op);
  // Scalar fs calls expose the original view and its range to providers.
  // Whole-file transfers instead use the internal byte-oriented protocol.
  if (span) {
    if (sync) return entry[op + 'Sync'](...span);
    return entry[op](...span).then(result => op === 'read' ? result.bytesRead : result.bytesWritten);
  }
  if (op === 'read') {
    const buffer = Buffer.alloc(value);
    if (sync) return buffer.subarray(0, entry.readSync(buffer, 0, value, position));
    return entry.read(buffer, 0, value, position).then(({ bytesRead }) => buffer.subarray(0, bytesRead));
  }
  const buffer = views ? Buffer.concat(views) :
    Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (sync) return entry.writeSync(buffer, 0, buffer.length, position);
  return entry.write(buffer, 0, buffer.length, position).then(({ bytesWritten }) => bytesWritten);
}
function vectorSync(write, fd, buffers, position) {
  const { entry } = mountedFd(fd, write ? 'write' : 'read');
  let total = 0;
  for (const buffer of buffers) {
    const offset = position == null ? null : position + total;
    const count = write ? entry.writeSync(buffer, 0, buffer.byteLength, offset) :
      entry.readSync(buffer, 0, buffer.byteLength, offset);
    total += count;
    if (count < buffer.byteLength) break;
  }
  return total;
}
function fileHandle(fd) {
  const vfd = requireFd(fd, 'open');
  const handle = U.fileHandle(vfd);
  const entry = vfd.entry;
  for (const name of ['appendFile', 'chmod', 'chown', 'datasync', 'sync', 'read', 'readv',
                      'readFile', 'stat', 'truncate', 'utimes', 'write', 'writev', 'writeFile']) {
    Object.defineProperty(handle, name, {
      value: entry[name].bind(entry), configurable: true, writable: true,
    });
  }
  return handle;
}
const fdOps = new Set(['close', 'fstat', 'ftruncate', 'fchmod', 'fchown', 'futimes',
                       'fdatasync', 'fsync', 'readFile', 'writeFile', 'appendFile']);
function descriptorOp(name, fd, args, sync) {
  const op = name === 'readFile' ? 'read' : name === 'writeFile' || name === 'appendFile' ? 'write' : name;
  const vfd = mountedFd(fd, op);
  const entry = vfd.entry;
  if (name === 'close') return sync ? vfd.closeSync() : vfd.close();
  if (name === 'fchown' || name === 'fdatasync' || name === 'fsync') return;
  if (name === 'writeFile' || name === 'appendFile') {
    const [value, options] = args;
    // Synchronous whole-fd writes adapt views to raw bytes and honor
    // short writes. The caller retains ownership of the descriptor.
    const data = ArrayBuffer.isView(value) ? asBytes(value) : Buffer.from(value, options.encoding || 'utf8');
    let offset = 0;
    while (offset < data.length) {
      const written = entry.writeSync(data, offset, data.length - offset, null);
      if (!(written > 0)) throw ioError('EIO', 'write');
      offset += written;
    }
    return;
  }
  const method = name.startsWith('f') ? name.slice(1) : name;
  return entry[method + (sync ? 'Sync' : '')](...args);
}
const syncLookups = {
  stat: 'stat', readdir: 'scandir', readFile: 'open', realpath: 'realpath', openAsBlob: 'stat',
};
const syscall = {
  copyFile: 'copyfile', readdir: 'scandir', readFile: 'open', writeFile: 'open', appendFile: 'open',
  createReadStream: 'open', createWriteStream: 'open', openAsBlob: 'open', exists: 'stat',
};
const bothPaths = new Set(['link', 'rename', 'copyFile']);
const syncMethods = new Set(['createReadStream', 'createWriteStream', 'watch', 'watchFile', 'unwatchFile']);
const returnsData = new Set(['open', 'stat', 'lstat', 'fstat', 'statfs', 'realpath', 'readlink',
  'readFile', 'readdir', 'opendir', 'mkdir', 'mkdtemp', 'mkstemp']);
function mapResult(value, transform) {
  return value instanceof Promise ? value.then(transform) : transform(value);
}
function publicOp(name, routeInfo, args, style, dest) {
  const { file, volume } = routeInfo;
  const sync = style === 'sync';
  const op = syscall[name] ?? name;
  if (!volume) {
    if (name === 'exists') return false;
    if (name === 'createReadStream' || name === 'createWriteStream') {
      // Preserve the stream error/close lifecycle even for a detached or
      // escaping path. Its open request cannot use any native descriptor.
      const deny = (...params) => process.nextTick(params.at(-1), ioError('ENOTDIR', 'open', file));
      const blocked = { open: deny, read: deny, write: deny, fsync: deny, close: deny };
      const options = { ...U.options(args[1]), fd: undefined, fs: blocked };
      const Stream = name === 'createReadStream' ? fs.ReadStream : fs.WriteStream;
      return new Stream(file, options);
    }
    const lookup = name === 'realpath' && style !== 'promise' && !routeInfo.native;
    throw ioError('ENOTDIR', lookup ? 'lstat' : op, dest?.file ?? file);
  }
  if (bothPaths.has(name)) {
    if (dest?.volume !== volume) throw ioError('EXDEV', op, file);
    args[1] = dest.file;
  }
  const index = name === 'symlink' ? 1 : 0;
  args[index] = file;
  if (name === 'mkdtempDisposable') {
    // Unlike mkdtemp, this native-only API does not create a VFS entry.
    const template = sync ? file + 'XXXXXX' : temporaryName(file, name => name);
    throw ioError('ENOTDIR', 'mkdtemp', template);
  }
  if (name === 'statfs') {
    if (!volume.existsSync(file)) throw ioError('ENOENT', 'statfs', file);
    const zero = args[1]?.bigint ? 0n : 0;
    return { __proto__: style === 'promise' ? null : Object.prototype,
             type: zero, bsize: args[1]?.bigint ? 4096n : 4096,
             blocks: zero, bfree: zero, bavail: zero, files: zero, ffree: zero };
  }
  if (name === 'watch' && !volume.existsSync(file)) throw ioError('ENOENT', 'watch', file);
  if (sync && syncLookups[name] && !volume.existsSync(file))
    throw ioError('ENOENT', syncLookups[name], file);
  if (name === 'exists') return volume.existsSync(file);
  if (name === 'rm' && volume === rootVolume) {
    try { volume.lstatSync(file); }
    catch (error) {
      if (error.code === 'ENOENT' && args[1]?.force) return;
      throw error;
    }
    throw ioError('EROFS', 'rm', file);
  }
  if (name === 'openAsBlob') {
    if (!sync && !volume.existsSync(file)) throw ioError('ENOTDIR', 'stat', file);
    return volume.openAsBlob(...args);
  }
  if (name === 'opendir') return volume.opendirSync(...args);
  if (name === 'open' && style === 'promise') return fileHandle(volume.openSync(...args));
  if (name === 'mkstemp') {
    const { path, fd } = volume.mkstempSync(file);
    const output = { path: encodeName(path, routeInfo.buffer ? 'buffer' : args[1]) };
    if (style === 'promise') output.handle = fileHandle(fd);
    else output.fd = fd;
    return sync ? output : Promise.resolve(output);
  }
  if (syncMethods.has(name) && style !== 'iterator') return volume[name](...args);
  const result = sync ? volume[name + 'Sync'](...args) : volume.promises[name](...args);
  const options = args[1];
  if (name === 'readdir' && !options?.withFileTypes &&
      (options?.encoding === 'buffer' || options === 'buffer')) {
    return mapResult(result, entries => entries.map(entry => Buffer.from(entry)));
  }
  if (name === 'mkdtemp') {
    return mapResult(result, value => encodeName(value, routeInfo.buffer ? 'buffer' : options));
  }
  // Void operations never expose a provider's private return value. A
  // recursive mkdir can return the first directory it created.
  if (!sync && result instanceof Promise) {
    if (name === 'mkdir') return result.then(dir => options?.recursive ? dir : undefined);
    if (!returnsData.has(name) && name !== 'writeFile' && name !== 'appendFile')
      return result.then(() => undefined);
  }
  return result;
}

// Validate before invoking a callback-based provider. Argument errors are
// synchronous while failures from an attempted operation reach the callback.
function validatePublicArgs(name, style, args, descriptor) {
  if (name === 'stat' || name === 'lstat') {
    if (style === 'callback' && (args.length === 1 ||
        (args[1] !== undefined && (args[1] === null || typeof args[1] !== 'object')))) {
      args[1] = Object.create(null);
    } else if (args[1] === undefined) {
      args[1] = name === 'lstat' && style !== 'sync'
        ? { __proto__: null, bigint: false }
        : { __proto__: null, bigint: false, throwIfNoEntry: true };
    }
    if (style === 'promise') U.objectOptions(args[1]);
    if (style !== 'sync') U.validateSignal(args[1]?.signal);
    if (style === 'promise' && args[1]?.signal?.aborted) throw U.abortError(args[1].signal);
  } else if (name === 'utimes' || name === 'lutimes' || name === 'futimes') {
    args[1] = U.timestamp(args[1], name === 'futimes' ? 'atime' : undefined);
    args[2] = U.timestamp(args[2], name === 'futimes' ? 'mtime' : undefined);
  } else if (name === 'readdir' || name === 'opendir' || name === 'mkstemp' || name === 'mkdtemp') {
    args[1] = U.getOptions(args[1]);
  } else if (name === 'open' && style !== 'promise') {
    args[1] = U.flags(args[1]);
    args[2] = U.mode(args[2], 0o666);
  } else if (name === 'openAsBlob') {
    const { type = '' } = U.objectOptions(args[1]);
    if (typeof type !== 'string') throw R.invalidArgType('options.type', 'string', type);
  } else if (name === 'access' && (style === 'callback' && args.length === 1 ||
      style === 'promise' && args[1] === undefined)) {
    args[1] = C.F_OK;
  } else if (name === 'access' && args[1] != null && typeof args[1] !== 'number') {
    throw R.codedError(new TypeError('The "mode" argument must be integer. Received ' +
      R.received(args[1])), 'ERR_INVALID_ARG_TYPE');
  } else if (name === 'chmod' || name === 'fchmod') {
    args[1] = U.mode(args[1] ?? undefined);
  } else if ((name === 'chown' || name === 'lchown' || name === 'fchown') && style !== 'promise') {
    U.owner(args[1], 'uid');
    U.owner(args[2], 'gid');
  } else if (name === 'ftruncate' || (name === 'truncate' && style === 'callback')) {
    const size = args[1] === undefined ? 0 : args[1];
    args[1] = Math.max(0, U.integer(size, 'len', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER));
  } else if (name === 'readFile' || name === 'writeFile' || name === 'appendFile') {
    const slot = name === 'readFile' ? 1 : 2;
    if (descriptor && style === 'promise' &&
        (slot === 2 || !layers.size || !descriptors.has(args[0]))) U.pathOf(args[0]);
    // A read provider sees exactly the options supplied by the caller.
    // Encoding validation occurs here, conversion inside the provider.
    if (slot === 1) {
      const opts = args[1];
      const encoding = typeof opts === 'string' ? opts : opts?.encoding;
      if (encoding !== 'buffer') U.assertEncoding(encoding);
      return;
    }
    const defaults = name === 'writeFile'
      ? { __proto__: null, encoding: 'utf8', mode: 0o666, flag: 'w', flush: false }
      : { __proto__: null, encoding: 'utf8', mode: 0o666, flag: 'a' };
    const options = args[slot] = U.getOptions(args[slot], defaults);
    if (name === 'writeFile') {
      const flush = options.flush ?? false;
      if (typeof flush !== 'boolean') throw R.invalidArgType('options.flush', 'boolean', flush);
    }
    U.mode(options.mode, 0o666);
    return options;
  }
}
// The public promise layer awaits provider work. Opening instead creates
// the handle synchronously and adopts the resolved handle promise.
async function promiseResult(name, value) {
  if (name === 'open') return Promise.resolve(value);
  return value instanceof Promise ? await value : value;
}
async function* watchIterator(info, args) {
  yield* publicOp('watch', info, args, 'iterator');
}

function dispatch(name, style, args, fallback, receiver) {
  if (!enabled) return Reflect.apply(fallback, receiver, args);
  const sync = style === 'sync';
  const descriptor = fdOps.has(name) && isVirtualFd(args[0]);
  const index = name === 'symlink' ? 1 : 0;
  const input = args[index];
  let info = descriptor ? null : route(input);
  const dest = bothPaths.has(name) && route(args[1]);
  if (!descriptor && !info && !dest) return Reflect.apply(fallback, receiver, args);
  if (descriptor && style === 'callback' && (name === 'writeFile' || name === 'appendFile')) {
    // Borrowed-fd whole writes delegate to public fs.write for each span.
    return Reflect.apply(fallback, receiver, args);
  }
  if (descriptor && name === 'readFile' && style === 'callback' &&
      (!layers.size || !descriptors.has(input))) {
    // Use the shared borrowed-fd completion path. Its preflight rejects
    // stale virtual descriptors locally, without issuing a host fstat.
    return Reflect.apply(fallback, receiver, args);
  }
  if (!info && dest) info = { file: input, volume: null };
  if (info) {
    info.buffer = Buffer.isBuffer(input);
    info.native = fallback.name === 'native';
  }
  if (name === 'watch' && style === 'iterator') return watchIterator(info, args);
  const cb = style === 'callback' ? U.validateCallback(args.pop()) : undefined;
  const read = name === 'readFile';
  const options = read ? args[1] : validatePublicArgs(name, style, args, descriptor);
  if (!sync && options?.signal?.aborted) {
    const error = U.abortError(options.signal);
    if (cb) { cb(error); return; }
    throw error;
  }
  if (read) validatePublicArgs(name, style, args, descriptor);
  const noThrow = (name === 'stat' || (sync && name === 'lstat')) && args[1]?.throwIfNoEntry === false;
  let value;
  try {
    value = descriptor ? descriptorOp(name, input, args.slice(1), sync) :
      publicOp(name, info, args, style, dest);
  } catch (error) {
    if (!(noThrow && error.code === 'ENOENT')) {
      if (!cb) throw error;
      process.nextTick(cb, error);
      return;
    }
  }
  if (noThrow && value instanceof Promise) {
    value = value.catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  if (style === 'promise') return promiseResult(name, value);
  if (!cb) return value;
  if (name === 'exists') process.nextTick(cb, value);
  else if (name === 'statfs' || name === 'opendir') process.nextTick(cb, null, value);
  else deliver(Promise.resolve(value), cb, returnsData.has(name));
}

// Install before user modules can destructure fs. Leave every host call on
// its original path, including the callback and this argument. Keep the
// original name, arity, native alternatives and custom promisifiers.
let installed = false;
const publicHandlers = Object.create(null);
function wrapMethod(owner, key, name, style) {
  const original = owner[key];
  if (typeof original !== 'function') return;
  function wrapper(...args) {
    try { return dispatch(name, style, args, original, this); }
    catch (error) {
      if (style === 'promise' && name !== 'openAsBlob') return Promise.reject(error);
      throw error;
    }
  }
  for (const prop of Reflect.ownKeys(original)) {
    if (prop === 'prototype' || prop === 'caller' || prop === 'arguments') continue;
    Object.defineProperty(wrapper, prop, Object.getOwnPropertyDescriptor(original, prop));
  }
  owner[key] = wrapper;
  if (owner === fs) publicHandlers[key] = wrapper;
}
function installRouter() {
  if (installed) return;
  installed = true;
  publicHandlers.readvSync = vectorSync.bind(null, false);
  publicHandlers.writevSync = vectorSync.bind(null, true);
  R.virtualRoute = route;
  R.sameVirtualFile = (a, b) => statIds.has(a) && statIds.get(a) === statIds.get(b);
  // Archive readers need a numeric fd for positional reads and writes,
  // plus an owner that can still dispose it after the volume unmounts.
  R.openVirtualArchive = (file, flags, sync) => {
    const info = route(file);
    if (!info) return;
    // A virtual provider may ignore O_NOFOLLOW. Keep the archive path
    // policy for the last component too, without falling back to host fs.
    if (info.volume && info.volume.lstatSync(file).isSymbolicLink()) {
      throw ioError('ELOOP', 'open', file);
    }
    const fd = publicOp('open', info, [file, flags, 0o600], sync ? 'sync' : 'callback');
    return mapResult(fd, number => requireFd(number, 'open'));
  };
  R.virtualCopy = virtualCopy;
  R.isVirtualFd = isVirtualFd;
  R.virtualFdIO = virtualFdIO;
  R.virtualFdError = op => ioError('EBADF', op);
  for (const name of ['exists', 'lstat', 'stat', 'statfs', 'readlink', 'realpath', 'readdir',
       'access', 'open', 'mkdir', 'rmdir', 'rm', 'unlink', 'rename', 'symlink', 'link',
       'copyFile', 'chmod', 'chown', 'lchown', 'utimes', 'lutimes', 'truncate', 'opendir',
       'mkdtemp', 'mkstemp', 'mkdtempDisposable', ...fdOps]) {
    if (name === 'realpath') {
      wrapMethod(fs.realpathSync, 'native', name, 'sync');
      wrapMethod(fs.realpath, 'native', name, 'callback');
    }
    wrapMethod(fs, name + 'Sync', name, 'sync');
    wrapMethod(fs, name, name, 'callback');
    wrapMethod(fs.promises, name, name, 'promise');
  }
  wrapMethod(fs.promises, 'lchmod', 'lchmod', 'promise');
  wrapMethod(fs.promises, 'watch', 'watch', 'iterator');
  for (const name of syncMethods) wrapMethod(fs, name, name, 'sync');
  wrapMethod(fs, 'openAsBlobSync', 'openAsBlob', 'sync');
  wrapMethod(fs, 'openAsBlob', 'openAsBlob', 'promise');
}

// User registrations are per context and take priority over both built-ins.
const registered = [];
function registerProvider(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry))
    throw R.invalidArgType('entry', 'object', entry);
  if (typeof entry.name !== 'string') throw R.invalidArgType('entry.name', 'string', entry.name);
  if (typeof entry.canHandle !== 'function') throw R.invalidArgType('entry.canHandle', 'function', entry.canHandle);
  if (typeof entry.create !== 'function') throw R.invalidArgType('entry.create', 'function', entry.create);
  registered.unshift({ name: entry.name, canHandle: entry.canHandle, create: entry.create });
}
function selectProvider(file, info) {
  for (const provider of registered) {
    if (provider.canHandle(file, info)) return provider.create(file, info);
  }
  if (info.isDirectory()) return new RealFSProvider(file);
  if (info.isFile() && R.openZipForVfs) {
    // Probe once by reading the central directory, independent of suffix.
    // The provider owns the resulting descriptor for the life of the mount.
    let archive;
    try { archive = R.openZipForVfs(file); }
    catch { return null; }
    return new ZipProvider(archive);
  }
  return null;
}
R.mountVfsSource = (source, main) => {
  process.emitWarning('--vfs-load is an experimental feature and might change at any time', 'ExperimentalWarning');
  const file = path.resolve(source);
  function invalidTarget() {
    return R.codedError(new Error(file +
      ' is not a valid --vfs-load source: must be an existing file or directory'), 'ERR_VFS_INVALID_TARGET');
  }
  let info;
  try { info = fs.statSync(file); }
  catch { throw invalidTarget(); }
  if (!info.isDirectory() && !info.isFile()) throw invalidTarget();
  const provider = selectProvider(file, info);
  if (provider === null) throw invalidTarget();
  const volume = new VirtualFileSystem(provider, { emitExperimentalWarning: false, [kLoadLayer]: true });
  const root = volume.mount();
  if (main) process.argv.splice(1, 0, file);
  return root;
};
const api = { create, vfsBase, registerProvider, VirtualFileSystem, VirtualProvider, MemoryProvider,
              ComposableProvider, ZipProvider, RealFSProvider };
const internals = {
  'internal/vfs/watcher': { VFSWatcher, VFSStatWatcher, VFSWatchAsyncIterable },
  'internal/vfs/streams': { VirtualReadStream, VirtualWriteStream },
  'internal/vfs/dir': { VirtualDir },
  'internal/vfs/stats': stats,
  'internal/vfs/errors': errors,
  'internal/vfs/file_handle': { VirtualFileHandle, MemoryFileHandle, decodeOpenFlags, kAccess },
  'internal/vfs/fd': { VFS_FD_MASK, VirtualFD, openVirtualFd, getVirtualFd, closeVirtualFd },
  'internal/vfs/provider': { VirtualProvider },
  'internal/vfs/root': { ReservedRootProvider },
  'internal/vfs/providers/memory': { MemoryProvider },
  'internal/vfs/providers/real': { RealFSProvider, RealFileHandle },
  'internal/vfs/providers/composable': { ComposableProvider },
  'internal/vfs/providers/ziparchive': { ZipProvider },
  'internal/vfs/provider_registry': { registerProvider, selectProvider },
  'internal/vfs/file_system': { VirtualFileSystem, kLoadLayer },
  'internal/vfs/router': { getVfsRoot: vfsBase, getNormalizedVfsRoot, getLayerRoot, getLayerIdFromPath,
                           getRelativePath, isLayerId },
};
let enabled = false, exposed = false;
function updateModules() {
  if (enabled) R.builtins.vfs = api;
  else delete R.builtins.vfs;
  for (const name of Object.keys(internals)) {
    if (enabled && exposed) R.builtins[name] = internals[name];
    else delete R.builtins[name];
  }
}
R.enableVfs = value => {
  enabled = value;
  if (enabled) {
    vfsBase();
    installRouter();
  }
  updateModules();
};
R.exposeVfs = () => { exposed = true; updateModules(); };
