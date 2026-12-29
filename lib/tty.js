// TTY reads travel through the same StreamBase bridge as other net.Socket
// handles. A stream owns a private libuv descriptor, never the caller's fd.
const { Socket } = R.builtins.net;
const { util } = R.builtins;
const { JSStream, read, release } = R.pipeBridge;
const { errno } = R.builtins.os.constants;
const tokens = new WeakMap();
const handles = new WeakMap();

function validFd(fd) {
  return Number.isInteger(fd) && fd >= 0 && fd <= 0x7fffffff;
}
function isatty(fd) { return validFd(fd) && H.isTTY(fd); }
function active(stream) { return stream._handle?.hasRef?.() ?? false; }

class TTY extends JSStream {
  constructor(fd, context) {
    super();
    let token;
    try { token = H.ttyOpen(fd); }
    catch (error) {
      release(this);
      if (!context || !error.errno) throw error;
      Object.assign(context, {
        errno: error.errno, code: error.code,
        message: util.getSystemErrorMessage(error.errno), syscall: 'uv_tty_init',
      });
      return;
    }
    tokens.set(this, token);
    // A raw tty_wrap handle may be used directly. When exposed through a
    // Socket, its stream becomes the one owner reported by process.
    handles.set(this, R.trackHandle(this, 'TTYWrap', handle => handle.hasRef(), { weak: true }));
    const receive = (count, data) => {
      if (!tokens.has(this)) return;
      if (count < 0) this.reading = false;
      if (count > 0 && R.pipeBridge.hasUserBuffer(this)) this.readBuffer(new Uint8Array(data));
      else read(this, count, data, 0);
    };
    this.onreadstart = () => H.ttyRead(token, receive);
    this.onreadstop = () => H.ttyRead(token, null);
    this.onwrite = (request, chunks) => {
      if (!tokens.has(this)) return -errno.EBADF;
      try {
        for (const chunk of chunks) H.write(H.ttyFd(token), chunk);
      } catch (error) { return error.errno ?? -errno.EIO; }
      this.finishWrite(request, 0);
      return 0;
    };
    this.onshutdown = () => 1;
  }
  get fd() { return tokens.has(this) ? H.ttyFd(tokens.get(this)) : -1; }
  get writeQueueSize() { return 0; }
  setBlocking(value) { return H.ttyBlocking(tokens.get(this), value); }
  ref() { H.ttyRef(tokens.get(this), true); }
  unref() { H.ttyRef(tokens.get(this), false); }
  hasRef() { return tokens.has(this) && H.ttyRef(tokens.get(this)); }
  close(callback) {
    const token = tokens.get(this);
    if (token) {
      tokens.delete(this);
      handles.get(this)?.();
      handles.delete(this);
      H.ttyClose(token);
      release(this);
    }
    if (callback) process.nextTick(callback);
  }
}
TTY.prototype.getWindowSize = function(size) { return H.ttySize(tokens.get(this), size); };
TTY.prototype.setRawMode = function(mode) { return H.ttyMode(tokens.get(this), mode); };
const binding = R.ttyBinding = {
  isTTY: isatty, UV_TTY_MODE_NORMAL: 0, UV_TTY_MODE_IO: 2, UV_TTY_MODE_RAW_VT: 3, TTY,
};
R.ttyHandle = TTY;

function attach(stream, fd, options) {
  if (!validFd(fd)) {
    throw R.codedError(new RangeError('"fd" must be a positive integer: ' +
      util.format('%s', fd)), 'ERR_INVALID_FD');
  }
  const context = {};
  const handle = new binding.TTY(fd, context);
  if (context.code !== undefined)
    throw new R.SystemError('ERR_TTY_INIT_FAILED', 'TTY initialization failed', context);
  try {
    Socket.call(stream, { readableHighWaterMark: 0, handle, manualStart: true, ...options });
    if (stream._handle === handle) {
      handles.get(handle)?.();
      handles.set(handle, R.trackHandle(stream, 'TTYWrap', active, { weak: true }));
    } else handle.close?.();
  } catch (error) {
    handle.close?.();
    throw error;
  }
}

function ReadStream(fd, options) {
  if (!(this instanceof ReadStream)) return new ReadStream(fd, options);
  attach(this, fd, options);
  this.isRaw = this.rawMode = false;
  this.isTTY = true;
}
function WriteStream(fd) {
  if (!(this instanceof WriteStream)) return new WriteStream(fd);
  attach(this, fd);
  this._handle.setBlocking(true);
  const size = [0, 0];
  if (!this._handle.getWindowSize(size)) [this.columns, this.rows] = size;
}
for (const ctor of [ReadStream, WriteStream]) {
  Object.setPrototypeOf(ctor, Socket);
  Object.setPrototypeOf(ctor.prototype, Socket.prototype);
}
ReadStream.prototype.setRawMode = function(mode) {
  if (typeof mode === 'string' && mode !== 'io' && mode !== 'raw') {
    throw R.codedError(new TypeError("The argument 'mode' must be true, false, 'raw', or 'io'. Received " +
      util.inspect(mode)), 'ERR_INVALID_ARG_VALUE');
  }
  const next = mode === 'io' ? 'io' : mode ? 'raw' : false;
  const code = next === 'io' ? binding.UV_TTY_MODE_IO :
    next ? binding.UV_TTY_MODE_RAW_VT : binding.UV_TTY_MODE_NORMAL;
  const status = this._handle?.setRawMode(code);
  if (status) this.emit('error', util._errnoException(status, 'setRawMode'));
  else {
    this.isRaw = !!next;
    this.rawMode = next;
  }
  return this;
};
Object.assign(WriteStream.prototype, {
  isTTY: true,
  getColorDepth: R.getColorDepth,
  hasColors: R.hasColors,
  _refreshSize() {
    const size = [0, 0];
    const status = this._handle.getWindowSize(size);
    if (status) return void this.emit('error', util._errnoException(status, 'getWindowSize'));
    if (size[0] === this.columns && size[1] === this.rows) return;
    [this.columns, this.rows] = size;
    this.emit('resize');
  },
  cursorTo(x, y, callback) { return R.builtins.readline.cursorTo(this, x, y, callback); },
  moveCursor(dx, dy, callback) { return R.builtins.readline.moveCursor(this, dx, dy, callback); },
  clearLine(dir, callback) { return R.builtins.readline.clearLine(this, dir, callback); },
  clearScreenDown(callback) { return R.builtins.readline.clearScreenDown(this, callback); },
  getWindowSize() { return [this.columns, this.rows]; },
});
R.builtins.tty = { isatty, ReadStream, WriteStream };
