// Install the stream-backed outputs before the default Console captures them.
// Startup uses the minimal writers in process.js until stream is available.
const { SyncWriteStream } = R;
const { Socket } = R.builtins.net;
function stdioDestroy(error, callback) {
  // File descriptors 1 and 2 belong to the process. Report stream teardown
  // without closing them or preventing later writes.
  callback(error);
  this._undestroy();
  if (!this._writableState.emitClose) process.nextTick(() => this.emit('close'));
}
function writeOutput(chunk, encoding, callback) {
  try { H.write(this.fd, chunk); }
  catch (error) { return callback(error); }
  callback();
}

// Process output retains the host's blocking write loop. The descriptor is
// borrowed, never passed to tcpOpen or adopted as a second IPC channel.
function outputSocket(fd) {
  const handle = { fd, bytesWritten: 0, writeQueueSize: 0 };
  const socket = new Socket({ handle, readable: false, writable: true });
  socket.fd = fd;
  socket.readable = false;
  function write(chunk, encoding) {
    const data = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk;
    H.write(fd, data);
    handle.bytesWritten += data.byteLength;
  }
  socket._write = function(chunk, encoding, callback) {
    try { write(chunk, encoding); }
    catch (error) { return callback(error); }
    callback();
  };
  socket._writev = function(chunks, callback) {
    try { for (const { chunk, encoding } of chunks) write(chunk, encoding); }
    catch (error) { return callback(error); }
    callback();
  };
  return socket;
}
if (!H.workerState) {
  for (const [name, fd] of [['stdout', 1], ['stderr', 2]]) {
    const type = R.builtins.tty.isatty(fd) ? 'tty' : H.outputType(fd);
    if (!type) continue;
    const stream = type === 'tty' ? new R.builtins.tty.WriteStream(fd) :
      type === 'fs' ? new SyncWriteStream(fd, { autoClose: false }) : outputSocket(fd);
    if (type === 'tty') {
      stream.fd = fd;
      process.on('SIGWINCH', () => stream._refreshSize());
    }
    if (type === 'fs') stream._write = writeOutput;
    stream._destroy = stdioDestroy;
    stream._type = type;
    stream._isStdio = true;
    process[name] = stream;
  }
}
