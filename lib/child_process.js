// Only an explicit application request may launch a child. The default
// executable for fork-like calls is always the current runtime executable.
const { events: EventEmitter, os, url } = R.builtins;
const core = R.child;
const created = R.builtins.diagnostics_channel.channel('child_process');
const spawning = R.builtins.diagnostics_channel.tracingChannel('child_process.spawn');
const signals = os.constants.signals;
const names = Object.create(null);
for (const name of Object.keys(signals)) names[signals[name]] ??= name;
const custom = Symbol.for('nodejs.util.promisify.custom');
function invalid(name, value, code = 'ERR_INVALID_ARG_TYPE') {
  throw R.codedError(new TypeError('Invalid ' + name + ': ' + String(value)), code);
}
function typeError(name, expected, value) {
  const kind = name.includes('.') ? 'property' : 'argument';
  return R.codedError(new TypeError('The "' + name + '" ' + kind + ' must be ' + expected +
    '. Received ' + R.received(value)), 'ERR_INVALID_ARG_TYPE');
}
function valueError(name, reason, value) {
  const kind = name.includes('.') ? 'property' : 'argument';
  return R.codedError(new TypeError('The ' + kind + " '" + name + "' " + reason +
    '. Received ' + R.builtins.util.inspect(value)), 'ERR_INVALID_ARG_VALUE');
}
function rangeError(name, allowed, value) {
  const given = Number.isInteger(value) && Math.abs(value) > 0x100000000
    ? R.builtins.util.inspect(value, {numericSeparator:true}) : String(value);
  return R.codedError(new RangeError('The value of "' + name + '" is out of range. It must be ' +
    allowed + '. Received ' + given), 'ERR_OUT_OF_RANGE');
}
function integer(name, value, min, max) {
  if (typeof value !== 'number') throw R.invalidArgType(name, 'number', value);
  if (!Number.isInteger(value)) throw rangeError(name, 'an integer', value);
  if (value < min || value > max) throw rangeError(name, '>= ' + min + ' && <= ' + max, value);
  return value;
}
function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw R.invalidArgType(name, 'object', value);
}
function signalNumber(signal = 'SIGTERM') {
  if (typeof signal === 'number' && Object.hasOwn(names, signal)) return signal;
  if (typeof signal === 'string' && Object.hasOwn(signals, signal.toUpperCase()))
    return signals[signal.toUpperCase()];
  const desc = typeof signal === 'string' ? signal : R.builtins.util.inspect(signal);
  throw R.codedError(new TypeError('Unknown signal: ' + desc), 'ERR_UNKNOWN_SIGNAL');
}
function killSignal(value) {
  if (value == null) return signals.SIGTERM;
  if (typeof value !== 'string' && typeof value !== 'number')
    throw typeError('options.killSignal', 'one of type string or number', value);
  return signalNumber(value);
}
function string(value, name) {
  if (typeof value !== 'string') throw R.invalidArgType(name, 'string', value);
  if (value.includes('\0')) throw valueError(name, 'must be a string without null bytes', value);
  return value;
}
function directory(value) {
  if (value == null) return null;
  if (value instanceof URL) value = url.fileURLToPath(value);
  const bytes = value instanceof Uint8Array;
  if (!bytes && typeof value !== 'string')
    throw typeError('options.cwd', 'of type string or an instance of Buffer or URL', value);
  if (value.includes(bytes ? 0 : '\0'))
    throw valueError('options.cwd', 'must be a string, Uint8Array, or URL without null bytes', value);
  return bytes ? Buffer.from(value).toString() : value;
}
function mode(entry, fd) {
  if (entry == null) return fd < 3 ? -1 : -2;
  if (typeof entry === 'number' && entry < 0) return -1;
  if (typeof entry === 'object' && typeof entry.fd === 'number') entry = entry.fd;
  if (Number.isInteger(entry) && entry >= 0 && entry < 2147483648) return entry;
  if (typeof entry === 'string') {
    const normalized = core.stdio(entry, fd);
    if (normalized !== -3) return normalized;
  }
  throw valueError('stdio', 'is invalid', entry);
}
function validateAbortSignal(signal) {
  if (signal === undefined) return;
  if (signal === null || typeof signal !== 'object' || !('aborted' in signal)) {
    throw typeError('options.signal', 'an instance of AbortSignal', signal);
  }
}
function validateIdentity(key, value) {
  if (value == null) return;
  integer('options.' + key, value, -2147483648, 2147483647);
  // Only accept a no-op identity request. Do not change process credentials.
  if (value !== process['get' + key]() || value !== process['gete' + key]())
    R.unsupported('child_process uid/gid');
}
function validateMaxBuffer(value) {
  if (value == null) return;
  if (typeof value !== 'number') throw R.invalidArgType('options.maxBuffer', 'number', value);
  if (Number.isNaN(value) || value < 0) throw rangeError('options.maxBuffer', '>= 0', value);
}
function stdioFor(opts, sync) {
  const stdio = opts.stdio || 'pipe';
  if (!Array.isArray(stdio) && typeof stdio !== 'string')
    throw valueError('stdio', 'is invalid', stdio);
  const count = Array.isArray(stdio) ? Math.max(3, stdio.length) : 3;
  if (count > 4096) R.unsupported('child_process stdio descriptors above 4096');
  let ipcFd = -1;
  const modes = Array.from({ length: count }, (_, i) => {
    const entry = Array.isArray(stdio) ? stdio[i] : stdio;
    if (entry !== 'ipc' || !Array.isArray(stdio)) return mode(entry, i);
    if (sync)
      throw R.codedError(new Error('IPC cannot be used with synchronous forks'), 'ERR_IPC_SYNC_FORK');
    if (ipcFd !== -1)
      throw R.codedError(new Error('Child process can have only one IPC pipe'), 'ERR_IPC_ONE_PIPE');
    ipcFd = i;
    return -3;
  });
  if (!sync && opts.serialization !== undefined &&
      opts.serialization !== 'json' && opts.serialization !== 'advanced')
    throw valueError('options.serialization', "must be one of: undefined, 'json', 'advanced'", opts.serialization);
  return { modes, ipc: ipcFd !== -1, ipcFd };
}
function envPairs(env) {
  const pairs = [];
  // Include enumerable inherited environment keys. Read each value only once.
  for (const key in env) {
    const value = env[key];
    if (value === undefined) continue;
    const name = "options.env['" + key + "']";
    string(key, name);
    pairs.push(key + '=' + string('' + value, name));
  }
  return pairs;
}
function baseSpec(file, argv, opts, cwd, pairs, channels) {
  const { modes, ipc, ipcFd } = channels;
  if (ipc) pairs.push('NODE_CHANNEL_FD=' + ipcFd, 'NODE_CHANNEL_SERIALIZATION_MODE=' + (opts.serialization ?? 'json'));
  const native = [file, argv, pairs, cwd, modes, !!opts.detached];
  return { file, argv, args: argv.slice(1), opts, ipc, ipcFd, modes, native };
}
function optionsFor(file, args, opts, { sync = false } = {}) {
  string(file, 'file');
  if (!file) throw valueError('file', 'cannot be empty', file);
  if (args != null && !Array.isArray(args)) {
    object(args, 'args');
    opts = args;
    args = [];
  }
  args = Array.from(args ?? [], (x, i) => string('' + x, 'args[' + i + ']'));
  if (opts !== undefined) object(opts, 'options');
  opts = { __proto__: null, ...opts };
  const cwd = directory(opts.cwd);
  if (opts.detached != null && typeof opts.detached !== 'boolean')
    throw R.invalidArgType('options.detached', 'boolean', opts.detached);
  validateIdentity('uid', opts.uid);
  validateIdentity('gid', opts.gid);
  if (opts.shell != null && typeof opts.shell !== 'boolean' && typeof opts.shell !== 'string')
    throw typeError('options.shell', 'one of type boolean or string', opts.shell);
  if (opts.argv0 != null) string(opts.argv0, 'options.argv0');
  for (const key of ['windowsHide', 'windowsVerbatimArguments']) {
    if (opts[key] != null && typeof opts[key] !== 'boolean')
      throw R.invalidArgType('options.' + key, 'boolean', opts[key]);
  }
  if (opts.shell) {
    args = ['-c', [file, ...args].join(' ')];
    file = typeof opts.shell === 'string' ? string(opts.shell, 'options.shell') : '/bin/sh';
  }
  const argv = [opts.argv0 ?? file, ...args];
  const pairs = envPairs(opts.env || process.env);
  const timeout = integer('timeout', opts.timeout ?? 0, 0, Number.MAX_SAFE_INTEGER);
  // A missing option has a limit. Explicit undefined disables it, and null
  // is zero for execFile's byte counter but unlimited in spawnSync.
  const max = Object.hasOwn(opts, 'maxBuffer') ? opts.maxBuffer : 1024 * 1024;
  if (sync) validateMaxBuffer(max);
  if (!sync) validateAbortSignal(opts.signal);
  const signal = killSignal(opts.killSignal);
  return { ...baseSpec(file, argv, opts, cwd, pairs, stdioFor(opts, sync)), max, timeout, signal };
}
// ChildProcess.spawn takes the already-assembled argv (including argv[0])
// and environment. Never reapply shell expansion to this low-level form.
function rawOptions(opts) {
  object(opts, 'options');
  const channels = stdioFor(opts, false);
  if (channels.ipc && opts.envPairs !== undefined && !Array.isArray(opts.envPairs))
    throw typeError('options.envPairs', 'an instance of Array', opts.envPairs);
  const file = string(opts.file, 'options.file');
  if (opts.args !== undefined && !Array.isArray(opts.args))
    throw typeError('options.args', 'an instance of Array', opts.args);
  if (opts.envPairs !== undefined && !Array.isArray(opts.envPairs))
    throw typeError('options.envPairs', 'an instance of Array', opts.envPairs);
  validateIdentity('uid', opts.uid);
  validateIdentity('gid', opts.gid);
  const args = opts.args ?? [];
  const argv = Array.from(args, (x, i) => string('' + x, 'options.args[' + i + ']'));
  const pairs = opts.envPairs === undefined
    ? (channels.ipc ? [] : envPairs(process.env))
    : Array.from(opts.envPairs, (entry, index) => string('' + entry, 'options.envPairs[' + index + ']'));
  const spec = baseSpec(file, argv, {detached:opts.detached, serialization:opts.serialization},
    directory(opts.cwd), pairs, channels);
  spec.argv = args;
  spec.signal = signals.SIGTERM;
  if (channels.ipc) {
    opts.envPairs ??= [];
    opts.envPairs.push(...pairs.slice(-2));
  }
  opts.stdio = spawnOptions(spec, args).stdio;
  return spec;
}
function bytes(input, encoding) {
  if (input == null) return null;
  if (typeof input === 'string') input = Buffer.from(input, encoding === 'buffer' ? undefined : encoding);
  if (!ArrayBuffer.isView(input)) invalid('input', input);
  return input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
}
function failure(error, spec, sync) {
  error.path = spec.file;
  error.syscall = (sync ? 'spawnSync ' : 'spawn ') + spec.file;
  error.spawnargs = spec.args;
  error.message = error.syscall + ' ' + error.code;
  return error;
}
function spawnSync(file, args, opts) {
  const spec = optionsFor(file, args, opts, { sync: true });
  const { encoding, input } = spec.opts;
  const syncMaxBuffer = spec.max > 0 && Number.isFinite(spec.max) && spec.max <= Number.MAX_SAFE_INTEGER
    ? Math.floor(spec.max) : -1;
  const payload = bytes(input, encoding);
  R.traceSyncIO?.();
  const result = H.spawn(...spec.native, null, payload,
                         syncMaxBuffer, spec.timeout, spec.signal);
  if (result.error) failure(result.error, spec, true);
  result.signal = names[result.signal] ?? null;
  result.pid ??= 0;
  result.output = result.error && !result.pid ? null : result.output.map(data => {
    if (data == null) return null;
    const b = Buffer.from(data);
    return encoding && encoding !== 'buffer' ? b.toString(encoding) : b;
  });
  result.stdout = result.output?.[1] ?? null;
  result.stderr = result.output?.[2] ?? null;
  return result;
}
function execFileSync(file, args, opts) {
  ({ args, opts } = execArguments(args, opts));
  const result = spawnSync(file, args, opts);
  if (opts?.stdio === undefined && result.stderr?.length) process.stderr.write(result.stderr);
  if (result.error || result.status !== 0) {
    const msg = 'Command failed: ' + [file, ...args].join(' ') + '\n' + (result.stderr ?? '');
    const {error, ...details} = result;
    throw Object.assign(error || new Error(msg), details);
  }
  return result.stdout;
}
function execSync(command, options) {
  const opts = typeof options === 'string' ? {encoding:options} : options;
  return execFileSync(command, [], {...opts, shell: typeof opts?.shell === 'string' ? opts.shell : true});
}

// A uv_spawn pipe is a connected socketpair. Its descriptor in the parent
// is distinct from the fd index assigned to the child. The inherited end
// uses channel zero in a private, one-channel host record.
function pipeHandle(id, index) {
  const control = (op, ...args) => H.child(id, op, index, ...args);
  const handle = new R.pipeBridge.JSStream();
  let referenced = true;
  const forget = R.trackHandle(handle, 'PipeWrap', () => referenced);
  Object.defineProperties(handle, {
    fd: { value: control(8) },
    writeQueueSize: { get: () => control(6) || 0 },
  });
  handle.ref = () => { referenced = true; control(5, true); };
  handle.unref = () => { referenced = false; control(5, false); };
  handle.hasRef = () => referenced;
  handle.onreadstart = () => { control(3, true); return 0; };
  handle.onreadstop = () => { control(3, false); return 0; };
  handle.onwrite = (request, chunks) => {
    const data = bytes(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks));
    try {
      if (control(4, data, error => handle.finishWrite(request, error?.errno ?? 0))) return 0;
    } catch (error) { return error.errno ?? -os.constants.errno.EPIPE; }
    return -os.constants.errno.EPIPE;
  };
  handle.onshutdown = request => {
    const code = control(7, status => handle.finishShutdown(request, status));
    return code === false ? -os.constants.errno.ENOTCONN : code;
  };
  handle.close = callback => {
    control(2);
    forget();
    R.pipeBridge.release(handle);
    if (callback) process.nextTick(callback);
  };
  return handle;
}
function pipeEvent(handle, event, value) {
  if (event === 'end') handle.emitEOF();
  else if (event === 'data') R.pipeBridge.read(handle, value.byteLength, value, 0);
  else if (event === 'error') R.pipeBridge.read(handle, value.errno, undefined, 0);
}
R.inheritedPipe = fd => {
  let handle;
  const receive = (event, index, value) => pipeEvent(handle, event, value);
  let id;
  try { id = H.adoptPipe(fd, R.captureAsync(receive, 'PIPEWRAP', true), false); }
  catch (err) {
    if (err.code === 'EBADF') return null;
    throw err;
  }
  return handle = pipeHandle(id, 0);
};
// Only construct the JS view for subscribers. The native pipe handles stay
// in libuv, while their direction and descriptor metadata are observable.
function spawnOptions(spec, args) {
  const { opts, file } = spec;
  const stdio = spec.modes.map((mode, fd) => {
    if (mode >= 0) return { type: 'fd', fd: mode };
    if (mode === -2) return { type: 'ignore' };
    if (mode === -3) return { type: 'pipe', ipc: true };
    return { type: 'pipe', readable: fd === 0, writable: fd !== 0 };
  });
  return { __proto__: null, ...opts, args, cwd: spec.native[3] ?? undefined,
    detached: !!opts.detached, envPairs: spec.native[2].slice(), file,
    windowsHide: !!opts.windowsHide, windowsVerbatimArguments: !!opts.windowsVerbatimArguments,
    stdio };
}
class ChildProcess extends EventEmitter {
  constructor() {
    super();
    this.connected = false;
    this.signalCode = this.exitCode = null;
    this.killed = false;
    this.timedOut = false;
    this._id = 0;
    this._referenced = true;
    if (created.hasSubscribers) created.publish({ process: this });
  }
  spawn(options) {
    return this._start(rawOptions(options));
  }
  _start(spec) {
    this.spawnfile = spec.file;
    this.spawnargs = spec.argv;
    const {signal} = spec.opts;
    const outputs = spec.modes.slice(1).filter(mode => mode === -1).length;
    const gates = core.state(outputs, spec.ipc);
    const pipes = [];
    let timer;
    let abortRegistered = false;
    const disposeAbort = () => {
      if (!abortRegistered) return;
      abortRegistered = false;
      signal?.removeEventListener?.('abort', abort);
    };
    const done = () => {
      if (core.arrive(gates)) {
        clearTimeout(timer);
        disposeAbort();
        this.emit('close', this.exitCode, this.signalCode);
      }
    };
    let aborted = false;
    const abort = () => {
      if (aborted) return;
      aborted = true;
      clearTimeout(timer);
      if (this.kill(spec.signal)) this.emit('error', Object.assign(new Error('The operation was aborted',
        {cause:signal.reason}), {code:'ABORT_ERR', name:'AbortError'}));
    };
    let receive;
    const dispatch = (event, fd, value) => {
      if (fd === spec.ipcFd && event !== 'exit' && event !== 'close') {
        receive(event, value);
        if (event === 'end' || event === 'error') done();
        return;
      }
      if (event === 'exit') {
        clearTimeout(timer);
        disposeAbort();
        if (fd) this.signalCode = names[fd];
        else this.exitCode = value;
        this.stdin?.destroy();
        this.emit('exit', this.exitCode, this.signalCode);
        process.nextTick(() => {
          for (const output of this.stdio.slice(1)) {
            if (output && !output.destroyed && output.readableFlowing == null) output.resume();
          }
        });
      } else if (event === 'close') { forget?.(); done(); }
      else if (pipes[fd]) pipeEvent(pipes[fd], event, value);
    };
    if (spawning.start.hasSubscribers)
      spawning.start.publish({ process: this, options: spawnOptions(spec, this.spawnargs) });
    const result = H.spawn(...spec.native, R.captureAsync(dispatch, 'PROCESSWRAP', true), null, -1, 0, spec.signal);
    if (result.error) {
      if (spawning.error.hasSubscribers) {
        // The diagnostic error is synchronous and does not include the
        // command, unlike the later 'error' event on the child.
        const { errno, code } = result.error;
        const error = Object.assign(new Error('spawn ' + code), { errno, code, syscall: 'spawn' });
        spawning.error.publish({ process: this, error });
      }
    } else if (spawning.end.hasSubscribers) spawning.end.publish({ process: this });
    const forget = result.error ? null : R.trackHandle(this, 'ProcessWrap', () => this._referenced);
    this._id = result.id;
    this.pid = result.pid;
    this.stdio = spec.modes.map((mode, fd) => {
      if (mode !== -1) return null;
      const handle = pipes[fd] = pipeHandle(this._id, fd);
      const socket = new R.builtins.net.Socket({ handle, readable: fd !== 0 });
      if (fd !== 0) socket.once('close', done);
      return socket;
    });
    [this.stdin, this.stdout, this.stderr] = this.stdio;
    if (result.error) {
      if (spec.ipc) done();
      process.nextTick(() => {
        this.exitCode = result.error.errno;
        for (const stream of this.stdio) stream?.destroy();
        this.emit('error', failure(result.error, spec, false));
        done();
      });
      return result.error.errno;
    }
    if (spec.ipc) {
      receive = R.attachIPC(this, this._id, spec.ipcFd, true, spec.opts.serialization);
    }
    process.nextTick(() => this.emit('spawn'));
    if (spec.timeout) timer = setTimeout(() => {
      try { this.timedOut = this.kill(spec.signal); }
      catch (error) { this.emit('error', error); }
    }, spec.timeout).unref();
    if (signal?.aborted) process.nextTick(abort);
    else if (signal) {
      signal.addEventListener('abort', abort, {once:true});
      abortRegistered = true;
    }
    return 0;
  }
  kill(signal) {
    const ok = H.child(this._id, 0, signal === 0 ? 0 : signalNumber(signal));
    if (ok) this.killed = true;
    return ok;
  }
  ref() { this._referenced = true; H.child(this._id, 1, true); }
  unref() { this._referenced = false; H.child(this._id, 1, false); }
}
if (Symbol.dispose) ChildProcess.prototype[Symbol.dispose] = function() {
  if (this.exitCode === null && this.signalCode === null) this.kill();
};
function spawn(file, args, opts) {
  const spec = optionsFor(file, args, opts);
  const child = new ChildProcess();
  child._start(spec);
  return child;
}
function execArguments(args, opts, callback) {
  if (typeof args === 'function') {
    callback = args;
    args = opts = undefined;
  } else if (args != null && typeof args === 'object' && !Array.isArray(args)) {
    callback = opts;
    opts = args;
    args = undefined;
  }
  if (typeof opts === 'function') {
    callback = opts;
    opts = undefined;
  } else if (opts != null) {
    object(opts, 'options');
  }
  if (callback != null && typeof callback !== 'function')
    throw R.invalidArgType('callback', 'function', callback);
  if (opts?.argv0 != null) string(opts.argv0, 'options.argv0');
  return {args: args ?? [], opts: opts ?? {}, callback};
}
function execFile(file, args, opts, callback) {
  ({ args, opts, callback } = execArguments(args, opts, callback));
  const options = { __proto__: null, encoding: 'utf8', maxBuffer: 1024 * 1024, ...opts };
  const timeout = integer('timeout', options.timeout ?? 0, 0, Number.MAX_SAFE_INTEGER);
  validateMaxBuffer(options.maxBuffer);
  const signal = killSignal(options.killSignal);
  // execFile owns its timeout and pipes. A descendant can hold a pipe open
  // even after the immediate child has exited.
  const spec = optionsFor(file, args, {
    cwd: options.cwd, env: options.env, uid: options.uid, gid: options.gid,
    maxBuffer: options.maxBuffer,
    shell: options.shell, signal: options.signal, windowsHide: !!options.windowsHide,
    windowsVerbatimArguments: !!options.windowsVerbatimArguments
  });
  spec.signal = signal;
  const child = new ChildProcess();
  child._start(spec);
  const cmd = [file, ...args].join(' ');
  let pendingError;
  const encoding = options.encoding !== 'buffer' && Buffer.isEncoding(options.encoding)
    ? options.encoding : null;
  let timer, killed = false, completed = false;
  function stop() {
    child.stdout?.destroy();
    child.stderr?.destroy();
    killed = true;
    try { return child.kill(signal); }
    catch (error) { pendingError = error; finish(); return false; }
  }
  const collect = (stream, name) => {
    const chunks = [];
    let length = 0;
    if (encoding) stream?.setEncoding(encoding);
    stream?.on('data', chunk => {
      if (pendingError) return;
      if (spec.max === Infinity) { chunks.push(chunk); return; }
      // Node counts encoded bytes of the decoded chunk but truncates strings
      // in UTF-16 code units. Keep decoder state in the Readable, not raw bytes.
      const streamEncoding = stream.readableEncoding;
      const chunkLength = streamEncoding ? Buffer.byteLength(chunk, streamEncoding) : chunk.length;
      const count = Math.max(0, spec.max - length);
      length += chunkLength;
      if (length > spec.max) {
        chunks.push(chunk.slice(0, count));
        pendingError = Object.assign(new RangeError(name + ' maxBuffer length exceeded'),
          {code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'});
        stop();
      } else chunks.push(chunk);
    });
    return () => encoding || stream?.readableEncoding ? chunks.join('') : Buffer.concat(chunks);
  };
  const out = collect(child.stdout, 'stdout');
  const err = collect(child.stderr, 'stderr');
  function finish(code, exitSignal) {
    if (completed) return;
    completed = true;
    clearTimeout(timer);
    if (!callback) return;
    const stdout = out(), stderr = err();
    if (!pendingError && (code !== 0 || exitSignal)) {
      pendingError = Object.assign(new Error('Command failed: ' + cmd + '\n' + stderr),
        {code, signal:exitSignal, killed:child.killed || killed});
    }
    if (pendingError) {
      pendingError.cmd = cmd;
      pendingError.timedOut = child.timedOut;
    }
    callback(pendingError || null, stdout, stderr);
  }
  child.on('error', error => {
    pendingError = error;
    child.stdout?.destroy();
    child.stderr?.destroy();
    finish();
  });
  child.once('close', finish);
  if (timeout > 0) timer = setTimeout(() => { child.timedOut = stop(); }, timeout);
  return child;
}
function exec(command, options, callback) {
  if (typeof options === 'function') { callback = options; options = undefined; }
  const shell = typeof options?.shell === 'string' ? options.shell : true;
  return execFile(command, [], { ...options, shell }, callback);
}
for (const run of [exec, execFile]) run[custom] = function(...args) {
  let child;
  const promise = new Promise((resolve, reject) => {
    child = run(...args, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, {stdout, stderr}));
      else resolve({stdout, stderr});
    });
  });
  promise.child = child;
  return promise;
};
function fork(modulePath, args, opts) {
  if (modulePath instanceof URL) modulePath = url.fileURLToPath(modulePath);
  string(modulePath, 'modulePath');
  if (!Array.isArray(args)) {
    if (args != null && typeof args !== 'object') throw typeError('args', 'an instance of Array', args);
    opts = args ?? opts;
    args = [];
  }
  if (opts != null) object(opts, 'options');
  opts = {__proto__:null, ...opts, shell:false};
  const execArgv = opts.execArgv || process.execArgv;
  if (!Array.isArray(execArgv)) throw typeError('options.execArgv', 'an instance of Array', execArgv);
  const inherited = execArgv.slice();
  if (execArgv === process.execArgv && process._eval !== undefined) {
    const i = inherited.lastIndexOf(process._eval);
    if (i > 0) inherited.splice(i - 1, 2);
  }
  if (!Array.isArray(opts.stdio)) {
    const mode = opts.stdio ?? (opts.silent ? 'pipe' : 'inherit');
    opts.stdio = [mode, mode, mode, 'ipc'];
  } else if (!opts.stdio.includes('ipc')) {
    throw Object.assign(new Error('Forked processes must have an IPC channel'), {code:'ERR_CHILD_PROCESS_IPC_REQUIRED'});
  }
  return spawn(opts.execPath || process.execPath, [...inherited, modulePath, ...args], opts);
}
R.builtins.child_process = {
  ChildProcess, spawn, spawnSync, exec, execSync, execFile, execFileSync,
  fork
};
