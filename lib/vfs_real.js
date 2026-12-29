// The host-backed provider uses ordinary fs for I/O. Keep a real descriptor
// in each entry: renaming, replacing or unlinking the original path must
// not redirect an already-open file. Only the virtual descriptor is public.
R.createRealVfs = ({ VirtualProvider, VirtualFileHandle, mountable, ioError, checkOpen,
                    unimplemented, vfsBase }) => {
  const fs = R.builtins.fs;
  const path = { ...R.builtins.path.posix };
  const U = R.virtualFsUtils;
  const V = R.virtualFsCore;

  // Use the public callback methods so instrumentation of read/write/fsync
  // sees each operation on the same descriptor.
  function call(name, ...args) {
    return new Promise((resolve, reject) => {
      fs[name](...args, (error, result) => error ? reject(error) : resolve(result));
    });
  }
  function checkAbort(signal) {
    if (signal?.aborted) throw U.abortError(signal);
  }
  function readResult(chunks, length, options) {
    const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length);
    const encoding = typeof options === 'string' ? options : options?.encoding;
    return encoding ? buffer.toString(encoding) : buffer;
  }
  // Whole-file reads start at offset zero. Reading through a position
  // instead of seeking the descriptor leaves the sequential cursor intact.
  // A zero st_size may also mean that only EOF identifies the actual end.
  function* readChunks(size, options) {
    const chunks = [];
    let offset = 0;
    while (!size || offset < size) {
      const length = size ? Math.min(65536, size - offset) : 8192;
      const bytes = Buffer.alloc(length);
      const count = yield { bytes, offset };
      if (!count) break;
      chunks.push(bytes.subarray(0, count));
      offset += count;
    }
    return readResult(chunks, offset, options);
  }

  class RealFileHandle extends VirtualFileHandle {
    #fd;
    constructor(file, flags, mode, fd) {
      super(file, flags, mode);
      this.#fd = fd;
    }
    readSync(buffer, offset, length, position) {
      checkOpen(this, 'read');
      return fs.readSync(this.#fd, buffer, offset, length, position);
    }
    async read(buffer, offset, length, position) {
      checkOpen(this, 'read');
      const bytesRead = await call('read', this.#fd, buffer, offset, length, position);
      return { __proto__: null, bytesRead, buffer };
    }
    writeSync(buffer, offset, length, position) {
      checkOpen(this, 'write');
      return fs.writeSync(this.#fd, buffer, offset, length, position);
    }
    async write(buffer, offset, length, position) {
      checkOpen(this, 'write');
      const bytesWritten = await call('write', this.#fd, buffer, offset, length, position);
      return { __proto__: null, bytesWritten, buffer };
    }
    readFileSync(options) {
      checkOpen(this, 'read');
      const source = readChunks(this.statSync().size, options);
      let part = source.next();
      while (!part.done) {
        const { bytes, offset } = part.value;
        part = source.next(this.readSync(bytes, 0, bytes.length, offset));
      }
      return part.value;
    }
    async readFile(options) {
      checkOpen(this, 'read');
      const source = readChunks((await this.stat()).size, options);
      let part = source.next();
      while (!part.done) {
        const { bytes, offset } = part.value;
        part = source.next((await this.read(bytes, 0, bytes.length, offset)).bytesRead);
      }
      return part.value;
    }
    writeFileSync(data, options) {
      checkOpen(this, 'write');
      fs.writeFileSync(this.#fd, data, options);
    }
    async writeFile(data, options) {
      checkOpen(this, 'write');
      if (typeof data === 'string' || ArrayBuffer.isView(data) ||
          !(data?.[Symbol.iterator] || data?.[Symbol.asyncIterator])) {
        await call('writeFile', this.#fd, data, options);
        return;
      }
      const opts = U.getOptions(options);
      const flush = opts.flush ?? false;
      if (typeof flush !== 'boolean') throw R.invalidArgType('options.flush', 'boolean', flush);
      U.mode(opts.mode, 0o666);
      checkAbort(opts.signal);
      // Finish (and check for cancellation of) the current write before
      // requesting another chunk. Flush only once after the last chunk.
      for await (const chunk of data) {
        const bytes = ArrayBuffer.isView(chunk) ? chunk : Buffer.from(chunk, opts.encoding || 'utf8');
        let start = 0;
        while (start < bytes.byteLength) {
          checkAbort(opts.signal);
          const length = Math.min(bytes.byteLength - start, 512 * 1024);
          const { bytesWritten } = await this.write(bytes, start, length, null);
          if (bytesWritten === 0) throw ioError('EIO', 'write');
          start += bytesWritten;
        }
        checkAbort(opts.signal);
      }
      if (flush) {
        checkOpen(this, 'fsync');
        await call('fsync', this.#fd);
      }
    }
    statSync(options) {
      checkOpen(this, 'fstat');
      return fs.fstatSync(this.#fd, options);
    }
    async stat(options) {
      checkOpen(this, 'fstat');
      return call('fstat', this.#fd, options);
    }
    truncateSync(len = 0) {
      checkOpen(this, 'ftruncate');
      fs.ftruncateSync(this.#fd, len);
    }
    async truncate(len = 0) {
      checkOpen(this, 'ftruncate');
      await call('ftruncate', this.#fd, len);
    }
    closeSync() {
      if (this.closed) return;
      super.closeSync();
      fs.closeSync(this.#fd);
    }
    async close() {
      if (this.closed) return;
      super.closeSync();
      await call('close', this.#fd);
    }
    [Symbol.dispose]() { this.closeSync(); }
    [Symbol.asyncDispose]() { return this.close(); }
  }

  class RealFSProvider extends VirtualProvider {
    #root;
    constructor(rootPath) {
      super();
      this.#root = path.resolve(U.pathOf(rootPath, 'rootPath'));
      Object.defineProperties(this, {
        readonly: { value: false, enumerable: true, writable: true, configurable: true },
        supportsSymlinks: { value: true, enumerable: true, writable: true, configurable: true },
      });
      if (new.target === RealFSProvider) mountable.add(this);
    }
    get rootPath() { return this.#root; }

    // A guest name has at most one leading separator. Resolve it relative
    // to the provider root and check components, including existing parents
    // of a new file. Never send a virtual mount back through its own router.
    #host(file, follow = true, operation = 'open') {
      const name = file.startsWith('/') ? file.slice(1) : file;
      const local = path.resolve(this.#root, name);
      if (!V.within(this.#root, local) || V.within(vfsBase(), local))
        throw ioError('ENOENT', 'open', file);
      let rest = path.relative(this.#root, local).split('/').filter(Boolean);
      if (!follow) rest.pop();
      let cursor = this.#root;
      let links = 0;
      while (rest.length) {
        const component = path.join(cursor, rest.shift());
        const info = fs.lstatSync(component, { throwIfNoEntry: false });
        if (!info) break;
        if (info.isSymbolicLink()) {
          if (++links > 40) throw ioError('ELOOP', operation, file);
          const target = path.resolve(cursor, fs.readlinkSync(component));
          if (!V.within(this.#root, target) || V.within(vfsBase(), target))
            throw ioError('EACCES', operation, file);
          rest = path.relative(this.#root, target).split('/').filter(Boolean).concat(rest);
          cursor = this.#root;
        } else cursor = component;
      }
      return local;
    }
    #link(file, target) {
      if (path.isAbsolute(target)) throw ioError('EACCES', 'symlink', file);
      const local = this.#host(file, false);
      const dest = path.resolve(path.dirname(local), target);
      if (!V.within(this.#root, dest)) throw ioError('EACCES', 'symlink', file);
      return local;
    }
    #virtual(name) {
      if (!path.isAbsolute(name) || !V.within(this.#root, name)) return name;
      return '/' + path.relative(this.#root, name);
    }
    openSync(file, flags = 'r', mode) {
      const fd = fs.openSync(this.#host(file), flags, mode);
      try { return new RealFileHandle(file, flags, mode, fd); }
      catch (err) { fs.closeSync(fd); throw err; }
    }
    async open(file, flags = 'r', mode) {
      const fd = await call('open', this.#host(file), flags, mode);
      try { return new RealFileHandle(file, flags, mode, fd); }
      catch (err) { await call('close', fd); throw err; }
    }
    statSync(file, options) { return fs.statSync(this.#host(file), options); }
    async stat(file, options) { return fs.promises.stat(this.#host(file), options); }
    lstatSync(file, options) { return fs.lstatSync(this.#host(file, false), options); }
    async lstat(file, options) { return fs.promises.lstat(this.#host(file, false), options); }
    readdirSync(file, options) { return fs.readdirSync(this.#host(file), options); }
    async readdir(file, options) { return fs.promises.readdir(this.#host(file), options); }
    mkdirSync(file, options) { return fs.mkdirSync(this.#host(file), options); }
    async mkdir(file, options) { return fs.promises.mkdir(this.#host(file), options); }
    rmdirSync(file) { fs.rmdirSync(this.#host(file)); }
    async rmdir(file) { return fs.promises.rmdir(this.#host(file)); }
    unlinkSync(file) { fs.unlinkSync(this.#host(file, false)); }
    async unlink(file) { return fs.promises.unlink(this.#host(file, false)); }
    renameSync(src, dst) { fs.renameSync(this.#host(src, false), this.#host(dst, false)); }
    async rename(src, dst) { return fs.promises.rename(this.#host(src, false), this.#host(dst, false)); }
    readlinkSync(file, options) { return this.#virtual(fs.readlinkSync(this.#host(file, false), options)); }
    async readlink(file, options) { return this.#virtual(await fs.promises.readlink(this.#host(file, false), options)); }
    symlinkSync(target, file, type) { fs.symlinkSync(target, this.#link(file, target), type); }
    async symlink(target, file, type) { return fs.promises.symlink(target, this.#link(file, target), type); }
    #real(file, resolved) {
      if (!V.within(this.#root, resolved)) throw ioError('EACCES', 'realpath', file);
      return this.#virtual(resolved);
    }
    realpathSync(file, options) {
      return this.#real(file, fs.realpathSync(this.#host(file, true, 'realpath'), options));
    }
    async realpath(file, options) {
      return this.#real(file, await fs.promises.realpath(this.#host(file, true, 'realpath'), options));
    }
    accessSync(file, mode) { fs.accessSync(this.#host(file), mode); }
    async access(file, mode) { return fs.promises.access(this.#host(file), mode); }
    lchmodSync(file, mode) {
      if (!fs.lchmodSync) unimplemented('lchmodSync');
      fs.lchmodSync(this.#host(file, false), mode);
    }
    copyFileSync(src, dst, mode) { fs.copyFileSync(this.#host(src), this.#host(dst), mode); }
    async copyFile(src, dst, mode) { return fs.promises.copyFile(this.#host(src), this.#host(dst), mode); }
    get supportsWatch() { return true; }
    watch(file, options) { return fs.watch(this.#host(file), options); }
    watchAsync(file, options) { return fs.promises.watch(this.#host(file), options); }
    watchFile(file, options, listener) { return fs.watchFile(this.#host(file), options, listener); }
    unwatchFile(file, listener) { fs.unwatchFile(this.#host(file), listener); }
  }
  return { RealFSProvider, RealFileHandle };
};
