// The browser adapter serves a finite snapshot. No lookup falls through to a
// network URL or to the machine hosting the page.
const {path, events: EventEmitter} = R.builtins;
Object.setPrototypeOf(process, EventEmitter.prototype);
EventEmitter.call(process);
const fs = R.builtins.fs = {};
const promises = fs.promises = R.builtins['fs/promises'] = {};
const constants = fs.constants = promises.constants = Object.freeze({F_OK:0, X_OK:1, W_OK:2, R_OK:4});
const messages = {ENOENT:'no such file or directory', EISDIR:'illegal operation on a directory',
  ENOTDIR:'not a directory', EACCES:'permission denied', EROFS:'read-only file system'};
function fail(code, syscall, name) {
  throw Object.assign(new Error(code + ': ' + messages[code] + ', ' + syscall + " '" + name + "'"),
    {code, syscall, path:name});
}
function canonical(name) {
  if (name instanceof URL) name = R.builtins.url.fileURLToPath(name);
  if (Buffer.isBuffer(name)) name = name.toString();
  if (typeof name !== 'string') throw Object.assign(new TypeError('Expected path'), {code:'ERR_INVALID_ARG_TYPE'});
  if (name.includes('\0')) throw Object.assign(new TypeError('Invalid path'), {code:'ERR_INVALID_ARG_VALUE'});
  if (!name) return '';
  return path.resolve(name);
}
function lookup(name, syscall, optional = false) {
  const file = canonical(name);
  const kind = R.files.kind(file);
  if (kind === 1 && typeof name === 'string' && name.endsWith('/')) fail('ENOTDIR', syscall, name);
  if (!kind) {
    let parent = path.dirname(file);
    while (parent !== '/' && parent !== '.') {
      if (R.files.kind(parent) === 1) fail('ENOTDIR', syscall, name);
      parent = path.dirname(parent);
    }
    if (!optional) fail('ENOENT', syscall, name);
  }
  return {file, kind};
}
function encoding(options) {
  return typeof options === 'string' ? options : options?.encoding;
}
function asName(name, options) {
  const enc = encoding(options);
  if (!enc || enc === 'utf8' || enc === 'utf-8') return name;
  const value = Buffer.from(name);
  return enc === 'buffer' ? value : value.toString(enc);
}
class EntryType {
  #kind;
  constructor(kind) { this.#kind = kind; }
  isFile() { return this.#kind === 1; }
  isDirectory() { return this.#kind === 2; }
  isSymbolicLink() { return this.#kind === 3; }
  isFIFO() { return this.#kind === 4; }
  isSocket() { return this.#kind === 5; }
  isCharacterDevice() { return this.#kind === 6; }
  isBlockDevice() { return this.#kind === 7; }
}
class Dirent extends EntryType {
  constructor(kind, name, parentPath) { super(kind); this.name = name; this.parentPath = parentPath; }
}
class Stats extends EntryType {
  constructor(kind, file, big) {
    super(kind);
    this.mode = kind === 1 ? 0o100444 : 0o40555;
    if (kind === 1) this.size = Buffer.byteLength(H.bytes(file));
    if (big) {
      this.mode = BigInt(this.mode);
      if (kind === 1) this.size = BigInt(this.size);
    }
  }
}
Object.assign(fs, {
  Dirent, Stats,
  existsSync(name) {
    try { return lookup(name, 'stat', true).kind !== 0; } catch { return false; }
  },
  statSync(name, options) {
    const {file, kind} = lookup(name, 'stat', options?.throwIfNoEntry === false);
    return kind ? new Stats(kind, file, options?.bigint) : undefined;
  },
  accessSync(name, mode = constants.F_OK) {
    const {kind} = lookup(name, 'access');
    if ((mode & constants.W_OK) || ((mode & constants.X_OK) && kind === 1)) fail('EACCES', 'access', name);
  },
  realpathSync(name, options) {
    return asName(lookup(name, 'realpath').file, options);
  },
  readdirSync(name, options) {
    const {file, kind} = lookup(name, 'scandir');
    if (kind !== 2) fail('ENOTDIR', 'scandir', name);
    const entries = [], parents = [file];
    for (const parent of parents) {
      for (const child of R.files.names(parent)) {
        const key = path.join(parent, child);
        const type = R.files.kind(key);
        entries.push(options?.withFileTypes
          ? new Dirent(type, asName(child, options), parent)
          : asName(path.relative(file, key), options));
        if (options?.recursive && type === 2) parents.push(key);
      }
    }
    return entries;
  },
  readFileSync(name, options) {
    if (options?.flag != null && !['r','rs','sr',0].includes(options.flag)) fail('EROFS', 'open', name);
    const {file, kind} = lookup(name, 'open');
    if (kind === 2) fail('EISDIR', 'read', name);
    const enc = encoding(options);
    const data = Buffer.from(H.bytes(file));
    return enc ? data.toString(enc) : data;
  }
});
fs.lstatSync = fs.statSync;
for (const name of ['readFile','readdir','realpath','stat','lstat','access']) {
  const sync = fs[name + 'Sync'];
  promises[name] = async (...args) => sync(...args);
  fs[name] = (...args) => {
    const cb = args.pop();
    if (typeof cb !== 'function') throw Object.assign(new TypeError('Expected callback'), {code:'ERR_INVALID_ARG_TYPE'});
    process.nextTick(() => {
      let value;
      try { value = sync(...args); } catch (err) { cb(err); return; }
      if (name === 'access') cb(null); else cb(null, value);
    });
  };
}
fs.realpath.native = fs.realpath;
fs.realpathSync.native = fs.realpathSync;
// A package may load child_process to define an optional subcommand, but
// starting one is impossible in a browser.
const child = R.builtins.child_process = {};
for (const method of ['spawn','exec','fork','execFile','spawnSync','execSync','execFileSync'])
  child[method] = () => R.unsupported('child_process.' + method);
