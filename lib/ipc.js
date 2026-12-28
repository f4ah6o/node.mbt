// Newline-delimited JSON is the default fork protocol. Decode at UTF-8
// character boundaries and leave an incomplete frame queued for the next read.
const core = R.ipc;
const { events: EventEmitter, string_decoder: { StringDecoder } } = R.builtins;

function ipcError(code, message, Type = Error) {
  return Object.assign(new Type(message), {code});
}

// The controls travel on the same ordered channel as NODE_HANDLE. Keep
// this sender private: it posts a message only, never a descriptor.
const sendControls = new WeakMap();
const removeList = Symbol('removeSocketList');
function controlMessage(child, message, swallow, onError) {
  const send = sendControls.get(child);
  if (send) return send(message, swallow, onError);
  if (swallow === undefined) return child._send(message);
  return child._send(message, undefined, swallow);
}

class SocketListSend extends EventEmitter {
  constructor(child, key) {
    super();
    this.child = child;
    this.key = key;
    child.once('exit', () => this.emit('exit', this));
  }
  _request(message, expected, swallow, callback) {
    const { child, key } = this;
    let pending = true;
    const finish = (...args) => {
      if (!pending) return;
      pending = false;
      child.removeListener('internalMessage', reply);
      child.removeListener('disconnect', failed);
      callback(...args);
    };
    const failed = () => finish(R.codedError(new Error('Child closed before reply received'),
      'ERR_CHILD_CLOSED_BEFORE_REPLY'));
    const reply = data => {
      if (data?.cmd === expected && data.key === key) finish(null, data);
    };
    if (!child.connected) return failed();
    controlMessage(child, message, swallow, failed);
    child.once('disconnect', failed);
    child.on('internalMessage', reply);
  }
  close(callback) {
    this._request({ cmd: 'NODE_SOCKET_NOTIFY_CLOSE', key: this.key },
      'NODE_SOCKET_ALL_CLOSED', true, callback);
  }
  getConnections(callback) {
    this._request({ cmd: 'NODE_SOCKET_GET_COUNT', key: this.key },
      'NODE_SOCKET_COUNT', false, (err, reply) => err ? callback(err) : callback(null, reply.count));
  }
}

class SocketListReceive extends EventEmitter {
  #control;
  constructor(child, key) {
    super();
    this.child = child;
    this.key = key;
    this.connections = 0;
    const drained = () => {
      if (child.connected) controlMessage(child, { cmd: 'NODE_SOCKET_ALL_CLOSED', key }, true);
    };
    this.#control = data => {
      if (data?.key !== key) return;
      if (data.cmd === 'NODE_SOCKET_GET_COUNT' && child.connected) {
        controlMessage(child, { cmd: 'NODE_SOCKET_COUNT', key, count: this.connections });
      } else if (data.cmd === 'NODE_SOCKET_NOTIFY_CLOSE') {
        if (this.connections) this.once('empty', drained);
        else drained();
      }
    };
    child.on('internalMessage', this.#control);
  }
  add({ socket }) {
    this.connections++;
    socket.once('close', () => {
      if (--this.connections === 0) this.emit('empty', this);
    });
  }
  [removeList]() { this.child.removeListener('internalMessage', this.#control); }
}

R.exposeSocketLists = () => {
  R.builtins['internal/socket_list'] = { SocketListSend, SocketListReceive };
};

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
  const control = (op, ...args) => {
    const result = H.child(id, op, parent ? fd : 0, ...args);
    // A synchronous IPC write reports its byte count. Queued writes
    // return true and libuv delivers their completion asynchronously.
    if (op === 4 && typeof result === 'number') process.nextTick(args[1], null);
    return result;
  };
  const channel = target.channel = new EventEmitter();
  const framing = mode === 'advanced' ? advancedFraming() : jsonFraming();
  const handles = [], backlog = [], queue = [];
  const sentSockets = new Map(), receivedSockets = new Map();
  sendControls.set(target, (message, swallowErrors, onError) => post({
    message, options: { swallowErrors }, callback: onError && (err => { if (err) onError(); }),
  }));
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
  function deliver(event, message, socket, replay = false) {
    const unobserved = event === 'message' && !target.listenerCount(event);
    if (unobserved && !replay) {
      if (ended) socket?.destroy();
      else backlog.push([message, socket]);
      return;
    }
    try {
      const handled = target.emit(event, message, socket);
      if (unobserved && socket && handled === false) socket.destroy();
    } finally { if (socket) R.releaseTCP(socket); }
  }
  function flushBacklog() {
    if (!backlog.length || !target.listenerCount('message')) return;
    // Once playback starts, offer the whole batch to the emitter. A
    // listener may replace itself or unsubscribe during the first event.
    const count = backlog.length;
    let emitted = 0;
    try {
      while (emitted < count) {
        const [message, socket] = backlog[emitted++];
        deliver('message', message, socket, true);
      }
    } finally {
      backlog.splice(0, emitted);
    }
  }
  // A child can send before the user subscribes. Deliver pending messages
  // on the tick after listener insertion, retaining their original order.
  target.on('newListener', name => {
    if (!ended && name === 'message' && backlog.length) process.nextTick(flushBacklog);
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
    for (const list of receivedSockets.values()) list[removeList]();
    receivedSockets.clear();
    sentSockets.clear();
    sendControls.delete(target);
    control(2);
    target.channel = null;
    if (!parent) {
      target.removeListener('newListener', add);
      target.removeListener('removeListener', remove);
    }
    process.nextTick(() => {
      // Give already scheduled deliveries their turn first. Only unclaimed
      // sockets still belong to the channel when it disconnects.
      for (const [, socket] of backlog) socket?.destroy();
      backlog.length = 0;
      target.emit('disconnect');
    });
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
    // Reject unknown handles at the call site. Queued transfers still
    // check ownership and socket state when their turn arrives.
    if (handle) R.validateTCPHandle(handle);
    return post({ message, handle: handle || undefined, options,
      callback: typeof callback === 'function' ? callback : undefined });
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
    const {message, options} = packet;
    const acknowledgment = message?.cmd === 'NODE_HANDLE_ACK' || message?.cmd === 'NODE_HANDLE_NACK';
    if (awaiting && !acknowledgment) {
      queue.push(packet);
      return queue.length === 1;
    }
    // A queued socket can be destroyed or transferred before its turn.
    // Without a handle there is no descriptor frame and no ACK to wait for.
    const handle = R.omitTCPHandle(packet.handle) ? undefined : packet.handle;
    const frame = handle == null ? message : {cmd:'NODE_HANDLE',type:'net.Socket',msg:message};
    if (handle != null && !(message?.cmd === 'NODE_CLUSTER' && message.act === 'newconn')) {
      const key = R.socketListKey(handle);
      if (key) frame.key = packet.key = key;
    }
    const data = framing.encode(frame);
    packet.bytes = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    packet.keepOpen = handle != null && !!options?.keepOpen;
    packet.transfer = handle == null ? null : R.exportTCP(handle, packet.keepOpen);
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
    let issued;
    try { issued = control(4, bytes, written, transfer?.id); }
    catch (error) {
      process.nextTick(written, error);
      return false;
    }
    if (!issued) {
      process.nextTick(written, ipcError('ERR_IPC_CHANNEL_CLOSED', 'Channel closed'));
      return false;
    }
    // Once libuv accepted the request it will call written itself. Don't
    // report a second completion if a JS listener throws during setup.
    const ready = core.send(state, !!transfer, control(6));
    transfer?.submitted?.();
    if (packet.key) {
      const key = packet.key;
      packet.key = undefined;
      if (!sentSockets.has(key)) sentSockets.set(key, new SocketListSend(target, key));
      R.trackSocketTransfer(transfer.server, packet.handle, sentSockets.get(key), packet.keepOpen);
    }
    return ready;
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
        const key = message.key;
        message = message.msg;
        const deferred = message?.cmd === 'NODE_CLUSTER' && message.act === 'newconn';
        socket = R.receiveTCP(info, deferred);
        if (!deferred && typeof key === 'string' && key) {
          if (!receivedSockets.has(key)) receivedSockets.set(key, new SocketListReceive(target, key));
          receivedSockets.get(key).add({ socket });
        }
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
