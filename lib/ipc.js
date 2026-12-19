// Newline-delimited JSON is the default fork protocol. Decode at UTF-8
// character boundaries and leave an incomplete frame queued for the next read.
const core = R.ipc;
const { events: EventEmitter, string_decoder: { StringDecoder } } = R.builtins;

function ipcError(code, message, Type = Error) {
  return Object.assign(new Type(message), {code});
}
function attach(target, id, fd, parent) {
  const state = core.start(parent);
  const control = (op, ...args) => H.child(id, op, 3, ...args);
  const channel = target.channel = new EventEmitter();
  const decoder = new StringDecoder('utf8');
  let partial = '', ended = false;
  target.connected = true;
  channel.fd = fd;
  function update(delta, forced) {
    const referenced = core.refs(state, delta, forced);
    if (!ended) control(5, referenced);
  }
  channel.ref = () => update(0, 1);
  channel.unref = () => update(0, 0);
  const watches = name => name === 'message' || name === 'disconnect';
  const add = name => { if (watches(name)) update(1, -1); };
  const remove = name => { if (watches(name)) update(-1, -1); };
  if (!parent) {
    target.on('newListener', add);
    target.on('removeListener', remove);
  }
  function close() {
    if (ended) return;
    target.connected = false;
    ended = true;
    control(2);
    target.channel = null;
    if (!parent) {
      target.removeListener('newListener', add);
      target.removeListener('removeListener', remove);
    }
    process.nextTick(() => target.emit('disconnect'));
  }
  target.disconnect = function disconnect() {
    if (!target.connected) {
      const err = ipcError('ERR_IPC_DISCONNECTED', 'IPC channel is already disconnected');
      process.nextTick(() => target.emit('error', err));
      return;
    }
    target.connected = false;
    if (core.finish(state, 0)) close();
  };
  target.send = function send(message, handle, options, callback) {
    if (typeof handle === 'function') { callback = handle; handle = undefined; }
    if (typeof options === 'function') callback = options;
    if (handle != null) R.unsupported('IPC handle transfer');
    if (message === undefined) throw ipcError('ERR_MISSING_ARGS', 'The "message" argument must be specified', TypeError);
    if (!['boolean','number','string','object'].includes(typeof message))
      throw ipcError('ERR_INVALID_ARG_TYPE', 'Invalid IPC message', TypeError);
    if (!target.connected) {
      const err = ipcError('ERR_IPC_CHANNEL_CLOSED', 'Channel closed');
      process.nextTick(() => callback ? callback(err) : target.emit('error', err));
      return false;
    }
    const data = Buffer.from(JSON.stringify(message) + '\n');
    const available = core.send(state, data.length);
    const written = R.captureAsync(error => {
      const drained = core.finish(state, data.length);
      try {
        if (callback) callback(error || null);
        else if (error) target.emit('error', error);
      } finally {
        if (drained) close();
      }
    }, 'WRITEWRAP');
    try {
      if (control(4, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), written))
        return available;
    } catch (error) {
      process.nextTick(written, error);
      return false;
    }
    process.nextTick(written, ipcError('ERR_IPC_CHANNEL_CLOSED', 'Channel closed'));
    return false;
  };
  return function receive(event, value) {
    if (event === 'end' || event === 'close') { close(); return; }
    if (event === 'error') { close(); target.emit('error', value); return; }
    if (ended || event !== 'data') return;
    const chunks = decoder.write(Buffer.from(value)).split('\n');
    chunks[0] = partial + chunks[0];
    partial = chunks.pop();
    for (const frame of chunks) {
      const message = JSON.parse(frame);
      const internal = typeof message?.cmd === 'string' && message.cmd.startsWith('NODE_') &&
                       message.cmd.length > 5;
      process.nextTick(() => target.emit(internal ? 'internalMessage' : 'message', message, undefined));
    }
  };
}
R.attachIPC = attach;
if (!H.workerState && process.env.NODE_CHANNEL_FD !== undefined) {
  const fd = Number(process.env.NODE_CHANNEL_FD);
  const mode = process.env.NODE_CHANNEL_SERIALIZATION_MODE ?? 'json';
  delete process.env.NODE_CHANNEL_FD;
  delete process.env.NODE_CHANNEL_SERIALIZATION_MODE;
  if (mode !== 'json') R.unsupported('IPC serialization mode ' + mode);
  let deliver;
  const id = H.adoptIPC(fd, R.captureAsync((event, index, value) => deliver(event, value), 'PIPEWRAP', true));
  deliver = attach(process, id, fd, false);
}
