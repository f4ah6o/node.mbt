// Newline-delimited JSON is the default fork protocol. Decode at UTF-8
// character boundaries and leave an incomplete frame queued for the next read.
const core = R.ipc;
const { events: EventEmitter, string_decoder: { StringDecoder } } = R.builtins;

function ipcError(code, message, Type = Error) {
  return Object.assign(new Type(message), {code});
}
function advancedFraming() {
  const reader = core.reader();
  let parts = [], length = 0, total = 0, partial = false;
  return {
    get buffering() { return partial; },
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
        partial = true;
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
        partial = false;
        yield R.deserializeIPC(body);
      }
    }
  };
}
function jsonFraming() {
  const decoder = new StringDecoder('utf8');
  let partial = '';
  return {
    get buffering() { return partial.length > 0 || decoder.lastNeed > 0; },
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
  const control = (op, ...args) => H.child(id, op, parent ? fd : 0, ...args);
  const channel = target.channel = new EventEmitter();
  const framing = mode === 'advanced' ? advancedFraming() : jsonFraming();
  const handles = [], backlog = [], queue = [];
  let awaiting, disconnectPending = false;
  let ended = false;
  target.connected = true;
  channel.fd = parent ? control(8) : fd;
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
  function deliver(event, message, socket) {
    if (event === 'message' && !target.listenerCount(event)) {
      backlog.push([message, socket]);
      return;
    }
    try { target.emit(event, message, socket); }
    finally { if (socket) R.releaseTCP(socket); }
  }
  // A child can send before the user subscribes. Deliver pending messages
  // on the tick after listener insertion, retaining their original order.
  target.on('newListener', name => {
    if (name === 'message' && backlog.length) {
      process.nextTick(() => {
        while (backlog.length && target.listenerCount('message'))
          deliver('message', ...backlog.shift());
      });
    }
  });
  function close() {
    if (ended) return;
    target.connected = false;
    ended = true;
    forget();
    const failure = ipcError('ERR_IPC_CHANNEL_CLOSED', 'Channel closed');
    if (awaiting) {
      awaiting.transfer.finish?.();
      awaiting = undefined;
    }
    for (const item of queue.splice(0))
      if (item.callback) process.nextTick(item.callback, failure);
    while (handles.length) H.tcpClose(handles.shift().id);
    control(2);
    target.channel = null;
    if (!parent) {
      target.removeListener('newListener', add);
      target.removeListener('removeListener', remove);
    }
    process.nextTick(() => target.emit('disconnect'));
  }
  function detach() {
    target.channel = null;
    // A fragmented incoming message may still own the descriptor. Ordinary
    // outgoing data requires an explicit completion callback before detach.
    if (framing.buffering) disconnectPending = true;
    else close();
  }
  target.disconnect = function disconnect() {
    if (!target.connected) {
      const err = ipcError('ERR_IPC_DISCONNECTED', 'IPC channel is already disconnected');
      target.emit('error', err);
      return;
    }
    target.connected = false;
    if (core.finish(state, true)) detach();
  };
  target.send = function send(message, handle, options, callback) {
    if (typeof handle === 'function') {
      callback = handle;
      handle = options = undefined;
    } else if (typeof options === 'function') {
      callback = options;
      options = undefined;
    } else if (options !== undefined &&
               (options === null || typeof options !== 'object' || Array.isArray(options))) {
      throw R.invalidArgType('options', 'object', options);
    }
    options = { swallowErrors:false, ...options };
    if (!target.connected) {
      const err = ipcError('ERR_IPC_CHANNEL_CLOSED', 'Channel closed');
      process.nextTick(() => typeof callback === 'function' ? callback(err) : target.emit('error', err));
      return false;
    }
    if (message === undefined) throw ipcError('ERR_MISSING_ARGS', 'The "message" argument must be specified', TypeError);
    if (!['boolean','number','string','object'].includes(typeof message))
      throw ipcError('ERR_INVALID_ARG_TYPE', 'The "message" argument must be one of type string, ' +
        'object, number, or boolean. Received ' + R.received(message), TypeError);
    return post({message, handle, options, callback});
  };
  function acknowledge(success) {
    const packet = awaiting;
    if (!packet) return;
    if (!success && packet.retries++ < 3) {
      write(packet);
      return;
    }
    if (!success)
      process.emitWarning('Handle did not reach the receiving process correctly', 'SentHandleNotReceivedWarning');
    awaiting = undefined;
    packet.transfer.finish?.();
    const disconnect = core.finish(state, false);
    while (queue.length && !awaiting && !ended) post(queue.shift());
    if (disconnect && !awaiting && !ended) detach();
  }
  function post(packet) {
    const {message, handle, options} = packet;
    const acknowledgment = message?.cmd === 'NODE_HANDLE_ACK' || message?.cmd === 'NODE_HANDLE_NACK';
    if (awaiting && !acknowledgment) {
      queue.push(packet);
      return queue.length === 1;
    }
    const frame = handle == null ? message : {cmd:'NODE_HANDLE',type:'net.Socket',msg:message};
    const data = framing.encode(frame);
    packet.bytes = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    packet.transfer = handle == null ? null : R.exportTCP(handle, !!options?.keepOpen);
    packet.retries = 0;
    if (packet.transfer) awaiting = packet;
    return write(packet);
  }
  function write(packet) {
    const {transfer, bytes} = packet;
    const written = R.captureAsync(error => {
      if (ended && error?.code === 'ECANCELED') error = null;
      if (error && transfer && awaiting === packet) {
        awaiting = undefined;
        transfer.finish?.(error);
        const disconnect = core.finish(state, false);
        while (queue.length && !awaiting && !ended) post(queue.shift());
        if (disconnect && !awaiting && !ended) detach();
      }
      const callback = packet.callback;
      packet.callback = undefined;
      if (callback) callback(error || null);
      else if (error && !ended && !packet.options?.swallowErrors) target.emit('error', error);
    }, 'WRITEWRAP');
    try {
      if (control(4, bytes, written, transfer?.id))
        return core.send(state, !!transfer, control(6));
    } catch (error) {
      process.nextTick(written, error);
      return false;
    }
    process.nextTick(written, ipcError('ERR_IPC_CHANNEL_CLOSED', 'Channel closed'));
    return false;
  }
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
      if (message?.cmd === 'NODE_HANDLE_ACK' || message?.cmd === 'NODE_HANDLE_NACK') {
        acknowledge(message.cmd === 'NODE_HANDLE_ACK');
      }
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
      process.nextTick(deliver, internal ? 'internalMessage' : 'message', message, socket);
      if (disconnectPending) {
        close();
        break;
      }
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
  const id = H.adoptPipe(fd, R.captureAsync((event, index, value) => deliver(event, value), 'PIPEWRAP', true));
  deliver = attach(process, id, fd, false, mode);
}
