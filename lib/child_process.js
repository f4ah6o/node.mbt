// Only an explicit application request may launch a child. The default
// executable for fork-like calls is always the current runtime executable.
const { events: EventEmitter, stream: { Readable, Writable }, os, url } = R.builtins;
const core = R.child;
const created = R.builtins.diagnostics_channel.channel('child_process');
const spawning = R.builtins.diagnostics_channel.tracingChannel('child_process.spawn');
const signals = os.constants.signals;
const names = Object.create(null);
for (const name of Object.keys(signals)) names[signals[name]] ??= name;
const custom = Symbol.for('nodejs.util.promisify.custom');
function invalid(name, value, code = 'ERR_INVALID_ARG_TYPE') {
  throw Object.assign(new TypeError('Invalid ' + name + ': ' + String(value)), { code });
}
function signalNumber(signal = 'SIGTERM') {
  if (typeof signal === 'number' && Number.isInteger(signal) && (signal === 0 || names[signal])) return signal;
  if (typeof signal !== 'string') invalid('signal', signal);
  if (Object.hasOwn(signals, signal.toUpperCase())) return signals[signal.toUpperCase()];
  invalid('signal', signal, 'ERR_UNKNOWN_SIGNAL');
}
function string(value, name) {
  if (typeof value !== 'string') invalid(name, value);
  if (value.includes('\0')) invalid(name, '<contains NUL>', 'ERR_INVALID_ARG_VALUE');
  return value;
}
function mode(entry, fd) {
  if (entry == null || entry === -1) return -1;
  if (typeof entry === 'object' && typeof entry.fd === 'number') entry = entry.fd;
  if (Number.isInteger(entry) && entry >= 0 && entry < 2147483648) return entry;
  if (typeof entry === 'string') {
    const normalized = core.stdio(entry, fd);
    if (normalized !== -3) return normalized;
  }
  invalid('stdio', entry, 'ERR_INVALID_ARG_VALUE');
}
function validateAbortSignal(signal) {
  if (signal === undefined) return;
  if (signal === null || typeof signal !== 'object' || !('aborted' in signal)) {
    invalid('options.signal', signal);
  }
}
function optionsFor(file, args, opts, { maxBuffer: checkMaxBuffer = false, signal: checkSignal = false } = {}) {
  string(file, 'file');
  if (!file) invalid('file', file, 'ERR_INVALID_ARG_VALUE');
  if (args != null && !Array.isArray(args)) {
    if (typeof args !== 'object') invalid('args', args);
    opts = args;
    args = [];
  }
  opts = { ...opts };
  if (opts.uid !== undefined || opts.gid !== undefined) R.unsupported('child_process uid/gid');
  args = (args || []).map(x => string(String(x), 'args'));
  if (opts.shell) {
    args = ['-c', [file, ...args].join(' ')];
    file = typeof opts.shell === 'string' ? string(opts.shell, 'shell') : '/bin/sh';
  }
  const stdio = opts.stdio ?? 'pipe';
  const ipc = Array.isArray(stdio) && stdio[3] === 'ipc';
  if (Array.isArray(stdio)) {
    if (stdio.filter(type => type === 'ipc').length > 1)
      throw Object.assign(new Error('Child process can have only one IPC pipe'), {code:'ERR_IPC_ONE_PIPE'});
    if (stdio.length > 4 || (stdio.length === 4 && !ipc))
      R.unsupported('child_process additional stdio descriptors');
  }
  if (ipc && opts.serialization != null && !['json','advanced'].includes(opts.serialization))
    invalid('options.serialization', opts.serialization, 'ERR_INVALID_ARG_VALUE');
  let env = opts.env ?? process.env;
  if (ipc) env = {...env, NODE_CHANNEL_FD: '3', NODE_CHANNEL_SERIALIZATION_MODE: opts.serialization ?? 'json'};
  const pairs = [];
  for (const key of Object.keys(env)) {
    const value = env[key];
    if (value !== undefined) pairs.push(string(key + '=' + value, 'env'));
  }
  const argv = [string(opts.argv0 ?? file, 'argv0'), ...args];
  let cwd = opts.cwd ?? null;
  if (cwd instanceof URL) cwd = url.fileURLToPath(cwd);
  if (cwd !== null) string(cwd, 'cwd');
  const modes = [0, 1, 2].map(i => mode(Array.isArray(stdio) ? stdio[i] : stdio, i));
  const rawMax = opts.maxBuffer;
  let max = 1024 * 1024;
  if (checkMaxBuffer && rawMax != null) {
    max = rawMax;
    // Validate type before range; Node.js v26.15.0 treats both undefined and null
    // as the default maxBuffer (maxBuffer != null) while rejecting other non-numbers
    // with ERR_INVALID_ARG_TYPE instead of ERR_OUT_OF_RANGE.
    if (typeof max !== 'number') invalid('options.maxBuffer', max);
    if (Number.isNaN(max) || max < 0) {
      throw Object.assign(new RangeError('Invalid maxBuffer'), { code:'ERR_OUT_OF_RANGE' });
    }
  }
  if (checkSignal) validateAbortSignal(opts.signal);
  const timeout = opts.timeout ?? 0;
  if (typeof timeout !== 'number') invalid('options.timeout', timeout);
  if (!Number.isSafeInteger(timeout) || timeout < 0)
    throw Object.assign(new RangeError('Invalid timeout'), { code:'ERR_OUT_OF_RANGE' });
  const descriptors = [...modes, ipc ? -1 : -2];
  return { file, argv, args, opts, ipc, native: [file, argv, pairs, cwd, descriptors, !!opts.detached],
    modes, max, timeout, signal: signalNumber(opts.killSignal) };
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
  const spec = optionsFor(file, args, opts, { maxBuffer: true, signal: false });
  const { encoding, input } = spec.opts;
  if (spec.ipc) throw Object.assign(new Error('IPC cannot be used with synchronous forks'),
                                    {code: 'ERR_IPC_SYNC_FORK'});
  const syncMaxBuffer = spec.max > 0 && Number.isFinite(spec.max) && spec.max <= Number.MAX_SAFE_INTEGER
    ? Math.floor(spec.max) : -1;
  const result = H.spawn(...spec.native, null, bytes(input, encoding),
                         syncMaxBuffer, spec.timeout, spec.signal);
  if (result.error) failure(result.error, spec, true);
  result.signal = names[result.signal] ?? null;
  result.pid ??= 0;
  for (const name of ['stdout', 'stderr']) {
    const data = result[name];
    if (data != null) {
      const b = Buffer.from(data);
      result[name] = encoding && encoding !== 'buffer' ? b.toString(encoding) : b;
    }
  }
  result.output = result.error && !result.pid ? null : [null, result.stdout, result.stderr];
  return result;
}
function execFileSync(file, args, opts) {
  if (!Array.isArray(args)) { opts = args ?? opts; args = []; }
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

function pipe(child, fd) {
  const control = (op, ...args) => H.child(child._id, op, fd, ...args);
  const destroy = (error, done) => { control(2); done(error); };
  const stream = fd === 0 ? new Writable({
    write(chunk, encoding, done) {
      if (!control(4, bytes(chunk, encoding), R.captureAsync(done, 'WRITEWRAP')))
        done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE', syscall: 'write' }));
    },
    final(done) { control(2); done(); }, destroy
  }) : new Readable({
    read() { control(3, true); }, destroy
  });
  let referenced = true;
  const forget = R.trackHandle(stream, 'PipeWrap', () => referenced);
  stream.once('close', forget);
  stream.ref = function() { referenced = true; control(5, true); return this; };
  stream.unref = function() { referenced = false; control(5, false); return this; };
  return stream;
}
// Only construct the JS view for subscribers. The native pipe handles stay
// in libuv, while their direction and descriptor metadata are observable.
function spawnOptions(spec, args) {
  const { opts, file } = spec;
  const stdio = spec.modes.map((mode, fd) => {
    if (mode >= 0) return { type: 'fd', fd: mode };
    if (mode === -2) return { type: 'ignore' };
    return { type: 'pipe', readable: fd === 0, writable: fd !== 0 };
  });
  if (spec.ipc) stdio.push({ type: 'pipe', ipc: true });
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
    this._id = 0;
    this._referenced = true;
    if (created.hasSubscribers) created.publish({ process: this });
  }
  _start(spec) {
    this.spawnfile = spec.file;
    this.spawnargs = spec.argv.slice();
    const {signal} = spec.opts;
    const gates = core.state(spec.modes[1] === -1, spec.modes[2] === -1, !!spec.ipc);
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
      if (fd === 3 && event !== 'exit') {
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
          for (const output of [this.stdout, this.stderr]) {
            if (output && !output.destroyed && output.readableFlowing == null) output.resume();
          }
        });
      } else if (event === 'close') { forget?.(); done(); }
      else if (event === 'end') this.stdio[fd].push(null);
      else if (event === 'error') this.stdio[fd].destroy(value);
      else if (event === 'data' && !this.stdio[fd].push(Buffer.from(value))) H.child(this._id, 3, fd, false);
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
    this.stdio = spec.modes.map((mode, fd) => mode === -1 ? pipe(this, fd) : null);
    [this.stdin, this.stdout, this.stderr] = this.stdio;
    this.stdout?.once('close', done);
    this.stderr?.once('close', done);
    if (result.error) {
      if (spec.ipc) done();
      this.exitCode = result.error.errno;
      process.nextTick(() => {
        for (const stream of this.stdio) stream?.destroy();
        this.emit('error', failure(result.error, spec, false));
        done();
      });
      return;
    }
    if (spec.ipc) {
      this.stdio.push(null);
      receive = R.attachIPC(this, this._id, 3, true, spec.opts.serialization);
    }
    process.nextTick(() => this.emit('spawn'));
    if (spec.timeout) timer = setTimeout(() => this.kill(spec.signal), spec.timeout).unref();
    if (signal?.aborted) process.nextTick(abort);
    else if (signal) {
      signal.addEventListener('abort', abort, {once:true});
      abortRegistered = true;
    }
  }
  kill(signal) {
    const ok = H.child(this._id, 0, signalNumber(signal));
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
  const child = new ChildProcess();
  child._start(optionsFor(file, args, opts, { maxBuffer: false, signal: true }));
  return child;
}
function execFile(file, args, opts, callback) {
  if (!Array.isArray(args)) {
    if (typeof args === 'function') { callback = args; opts = undefined; }
    else if (args != null) { callback = opts; opts = args; }
    args = [];
  }
  if (typeof opts === 'function') { callback = opts; opts = undefined; }
  const options = { encoding: 'utf8', ...opts };
  const spec = optionsFor(file, args, options, { maxBuffer: true, signal: true });
  const child = new ChildProcess();
  child._start(spec);
  const cmd = [file, ...args].join(' ');
  let pendingError;
  const encoding = options.encoding !== 'buffer' && Buffer.isEncoding(options.encoding)
    ? options.encoding : null;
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
        child.kill(spec.signal);
        child.stdout?.destroy();
        child.stderr?.destroy();
      } else chunks.push(chunk);
    });
    return () => encoding || stream?.readableEncoding ? chunks.join('') : Buffer.concat(chunks);
  };
  const out = collect(child.stdout, 'stdout');
  const err = collect(child.stderr, 'stderr');
  child.on('error', error => { pendingError ??= error; });
  child.once('close', (code, signal) => {
    if (!callback) return;
    const stdout = out(), stderr = err();
    if (!pendingError && (code !== 0 || signal)) {
      pendingError = Object.assign(new Error('Command failed: ' + cmd + '\n' + stderr),
        {code, signal, killed: child.killed});
    }
    if (pendingError) pendingError.cmd = cmd;
    callback(pendingError || null, stdout, stderr);
  });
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
    if (args != null && typeof args !== 'object') invalid('args', args);
    opts = args ?? opts;
    args = [];
  }
  opts = {...opts, shell:false};
  const execArgv = opts.execArgv ?? process.execArgv;
  if (!Array.isArray(execArgv)) invalid('options.execArgv', execArgv);
  const inherited = execArgv.slice();
  if (opts.execArgv === undefined && process._eval !== undefined) {
    const i = inherited.lastIndexOf(process._eval);
    if (i > 0) inherited.splice(i - 1, 2);
  }
  if (!Array.isArray(opts.stdio)) {
    const mode = opts.stdio ?? (opts.silent ? 'pipe' : 'inherit');
    opts.stdio = [mode, mode, mode, 'ipc'];
  } else if (!opts.stdio.includes('ipc')) {
    throw Object.assign(new Error('Forked processes must have an IPC channel'), {code:'ERR_CHILD_PROCESS_IPC_REQUIRED'});
  }
  return spawn(opts.execPath ?? process.execPath, [...inherited, modulePath, ...args], opts);
}
R.builtins.child_process = {
  ChildProcess, spawn, spawnSync, exec, execSync, execFile, execFileSync,
  fork
};
