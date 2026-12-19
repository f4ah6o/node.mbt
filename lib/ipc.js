// Newline-delimited JSON is the default fork protocol. Decode at UTF-8
// character boundaries and leave an incomplete frame queued for the next read.
const core = R.ipc;
const { events: EventEmitter, string_decoder: { StringDecoder } } = R.builtins;

function ipcError(code, message, Type = Error) {
  return Object.assign(new Type(message), {code});
}
function advancedFraming() {
  const reader = core.reader();
  let parts = [], length = 0, total = 0;
  return {
    encode(value) {
      const body = R.serializeIPC(value);
      const frame = Buffer.allocUnsafe(body.byteLength + 4);
      frame.writeUInt32BE(body.byteLength);
      frame.set(body, 4);
      return frame;
    },
    *decode(chunk) {
      let i = 0;
      while (i < chunk.length) {
        if (length <= 0) {
          length = core.prefix(reader, chunk[i++]);
          if (length === -2) throw ipcError('ERR_OUT_OF_RANGE', 'Invalid IPC frame length', RangeError);
          continue;
        }
        const count = core.take(reader, chunk.length - i);
        parts.push(chunk.subarray(i,i+count));
        total += count;
        i += count;
        if (total !== length) continue;
        const body = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
        parts = [];
        length = total = 0;
        yield R.deserializeIPC(body);
      }
    }
  };
}
function jsonFraming() {
  const decoder = new StringDecoder('utf8');
  let partial = '';
  return {
    encode(value) { return Buffer.from(JSON.stringify(value) + '\n'); },
    *decode(chunk) {
      const chunks = decoder.write(chunk).split('\n');
      chunks[0] = partial + chunks[0];
      partial = chunks.pop();
      for (const frame of chunks) yield JSON.parse(frame);
    }
  };
}
function attach(target, id, fd, parent, mode) {
  const state = core.start(parent);
  const control = (op, ...args) => H.child(id, op, 3, ...args);
  const channel = target.channel = new EventEmitter();
  const framing = mode === 'advanced' ? advancedFraming() : jsonFraming();
  const handles = [];
  let ended = false;
  target.connected = true;
  channel.fd = fd;
  let referenced = parent;
  const forget = R.trackHandle(channel, 'PipeWrap', () => referenced);
  function update(delta, forced) {
    referenced = core.refs(state, delta, forced);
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
    forget();
    while (handles.length) H.tcpClose(handles.shift().id);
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
    if (typeof options === 'function') { callback = options; options = undefined; }
    if (message === undefined) throw ipcError('ERR_MISSING_ARGS', 'The "message" argument must be specified', TypeError);
    if (!['boolean','number','string','object'].includes(typeof message))
      throw ipcError('ERR_INVALID_ARG_TYPE', 'Invalid IPC message', TypeError);
    if (!target.connected) {
      const err = ipcError('ERR_IPC_CHANNEL_CLOSED', 'Channel closed');
      process.nextTick(() => callback ? callback(err) : target.emit('error', err));
      return false;
    }
    const frame = handle == null ? message : {cmd:'NODE_HANDLE',type:'net.Socket',msg:message};
    const data = framing.encode(frame);
    const transfer = handle == null ? null : R.exportTCP(handle, !!options?.keepOpen);
    const available = core.send(state, data.length);
    const written = R.captureAsync(error => {
      const drained = core.finish(state, data.length);
      try {
        transfer?.finish?.(error);
        if (callback) callback(error || null);
        else if (error) target.emit('error', error);
      } finally {
        if (drained) close();
      }
    }, 'WRITEWRAP');
    try {
      if (control(4, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), written, transfer?.id))
        return available;
    } catch (error) {
      process.nextTick(written, error);
      return false;
    }
    process.nextTick(written, ipcError('ERR_IPC_CHANNEL_CLOSED', 'Channel closed'));
    return false;
  };
  return function receive(event, value) {
    if (event === 'handle') {
      if (ended) H.tcpClose(value.id);
      else handles.push(value);
      return;
    }
    if (event === 'end' || event === 'close') { close(); return; }
    if (event === 'error') { close(); target.emit('error', value); return; }
    if (ended || event !== 'data') return;
    for (let message of framing.decode(Buffer.from(value))) {
      let socket;
      if (message?.cmd === 'NODE_HANDLE') {
        const info = handles.shift();
        if (target.connected) target.send({cmd:info ? 'NODE_HANDLE_ACK' : 'NODE_HANDLE_NACK'}, () => {});
        if (!info) continue;
        if (message.type !== 'net.Socket') {
          H.tcpClose(info.id);
          R.unsupported('IPC handle type ' + message.type);
        }
        message = message.msg;
        socket = R.receiveTCP(info, message?.cmd === 'NODE_CLUSTER' && message.act === 'newconn');
      }
      const internal = typeof message?.cmd === 'string' && message.cmd.startsWith('NODE_') &&
                       message.cmd.length > 5;
      process.nextTick(() => {
        try { target.emit(internal ? 'internalMessage' : 'message', message, socket); }
        finally { if (socket) R.releaseTCP(socket); }
      });
    }
  };
}
R.attachIPC = attach;
if (!H.workerState && process.env.NODE_CHANNEL_FD !== undefined) {
  const fd = Number(process.env.NODE_CHANNEL_FD);
  const mode = process.env.NODE_CHANNEL_SERIALIZATION_MODE ?? 'json';
  delete process.env.NODE_CHANNEL_FD;
  delete process.env.NODE_CHANNEL_SERIALIZATION_MODE;
  if (mode !== 'json' && mode !== 'advanced') R.unsupported('IPC serialization mode ' + mode);
  let deliver;
  const id = H.adoptIPC(fd, R.captureAsync((event, index, value) => deliver(event, value), 'PIPEWRAP', true));
  deliver = attach(process, id, fd, false, mode);
}
