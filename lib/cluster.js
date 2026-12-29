const core = R.cluster;
const { events: EventEmitter, child_process } = R.builtins;
const cluster = R.builtins.cluster = new EventEmitter();
const inWorker = !!(!H.workerState && process.channel && process.env.NODE_UNIQUE_ID);
const primary = !inWorker;
const onEmpty = new EventEmitter();
const shared = new Map();
const listeners = new Map();
const acknowledgments = new Map();
const control = 'NODE_CLUSTER';
const SCHED_NONE = 1, SCHED_RR = 2;
let initialized = false;
let schedulingPolicy;
const workerSend = (worker, data, reply, handle) => {
  const channel = worker.process;
  if (!channel.connected) {
    if (reply) process.nextTick(reply, {code:'ERR_IPC_CHANNEL_CLOSED', failed:true});
    return false;
  }
  const seq = core.issue();
  if (reply) acknowledgments.set(seq, {worker, reply});
  return channel.send({cmd: control, ...data, seq}, handle, {keepOpen:true}, err => {
    if (!err || !acknowledgments.delete(seq)) return;
    reply({code:err.code, failed:true});
  });
};

function onControl(worker, message, handle) {
  if (!message || message.cmd !== control) return;
  const callback = acknowledgments.get(message.ack);
  if (callback?.worker === worker) {
    acknowledgments.delete(message.ack);
    return callback.reply(message, handle);
  }
  if (primary) {
    if (message.act === 'exitedAfterDisconnect') {
      worker.exitedAfterDisconnect = true;
      workerSend(worker, {ack:message.seq});
    } else if (message.act === 'online') {
      change(worker, 'online');
    } else if (message.act === 'listening') {
      const {addressType, address, port, fd} = message;
      change(worker, 'listening', {addressType, address, port, fd});
    } else if (message.act === 'queryServer') {
      if (worker.exitedAfterDisconnect) return;
      registerServer(worker, message);
    } else if (message.act === 'close') {
      shared.get(message.key)?.remove(worker);
    }
  } else if (message.act === 'disconnect') {
    drain(worker, true);
  } else if (message.act === 'newconn') {
    const receiver = listeners.get(message.key);
    const accepted = !!receiver && receiver.deliver(handle);
    workerSend(worker, {ack:message.seq, accepted});
  }
}

function change(worker, action, ...args) {
  worker.state = core.transition(worker.state, action);
  worker.emit(action, ...args);
  cluster.emit(action, worker, ...args);
}
function detach(worker) {
  for (const resource of shared.values()) resource.remove(worker);
  for (const [seq, op] of acknowledgments) {
    if (op.worker === worker) {
      acknowledgments.delete(seq);
      op.reply({failed:true, code:'ERR_IPC_DISCONNECTED'});
    }
  }
}
function retire(worker) {
  delete cluster.workers[worker.id];
  core.forget(worker.id);
  // A disconnect request can remove a worker before the child has exited.
  // Its later exit must still notify callbacks waiting on an empty registry.
  if (!Object.keys(cluster.workers).length) onEmpty.emit('disconnect');
}

function drain(worker, fromPrimary) {
  if (worker.exitedAfterDisconnect) return;
  worker.exitedAfterDisconnect = true;
  if (!fromPrimary) worker.state = core.transition(worker.state, 'drain');
  let pending = 1;
  const complete = () => {
    if (--pending !== 0 || !process.connected) return;
    if (fromPrimary) process.disconnect();
    else workerSend(worker, {act:'exitedAfterDisconnect'}, () => {
      if (process.connected) process.disconnect();
    });
  };
  for (const listener of [...listeners.values()]) {
    pending++;
    listener.close(complete);
  }
  complete();
}

// Worker is also a factory and can initialize a legacy EventEmitter subclass.
function Worker(options) {
  if (!(this instanceof Worker)) return new Worker(options);
  EventEmitter.call(this);
  const init = options && typeof options === 'object' ? options : Object.create(null);
  this.exitedAfterDisconnect = undefined;
  this.state = init.state || 'none';
  this.id = init.id | 0;
  if (init.process) {
    this.process = init.process;
    this.process.on('error', (error, signal) => this.emit('error', error, signal));
    this.process.on('message', (message, handle) => this.emit('message', message, handle));
  }
}
Object.setPrototypeOf(Worker, EventEmitter);
Object.setPrototypeOf(Worker.prototype, EventEmitter.prototype);
Worker.prototype.kill = function(...args) { this.destroy(...args); };
Worker.prototype.send = function(...args) { return this.process.send(...args); };
Worker.prototype.isDead = function() {
  return this.process.exitCode != null || this.process.signalCode != null;
};
Worker.prototype.isConnected = function() { return this.process.connected; };
Worker.prototype.disconnect = function() {
  if (!primary) drain(this, false);
  else if (!this.exitedAfterDisconnect) {
    this.exitedAfterDisconnect = true;
    workerSend(this, {act:'disconnect'});
    detach(this);
    retire(this);
  }
  return this;
};
Worker.prototype.destroy = primary ? function(signal) {
  this.process.kill(signal || 'SIGTERM');
} : function() {
  if (this.state === 'destroying') return;
  this.state = 'destroying';
  this.exitedAfterDisconnect = true;
  if (!process.connected) process.exit(0);
  process.once('disconnect', () => process.exit(0));
  workerSend(this, {act:'exitedAfterDisconnect'}, () => process.disconnect());
};

// Only channels established by cluster participate in its control protocol.
function attachWorker(options) {
  const worker = new Worker(options);
  worker.process.on('internalMessage', (message, handle) => onControl(worker, message, handle));
  return worker;
}
Object.assign(cluster, {isPrimary:primary, isMaster:primary, isWorker:inWorker, Worker});

if (primary) {
  const some = Function.call.bind(Array.prototype.some);
  const startsWith = Function.call.bind(String.prototype.startsWith);
  function hasExecFlag(flags, prefix) {
    // These are the uncoded TypeErrors from Node's array and string calls.
    if (flags == null) throw new TypeError('Array.prototype.some called on null or undefined');
    return some(flags, flag => {
      if (flag == null) throw new TypeError('String.prototype.startsWith called on null or undefined');
      if (typeof flag === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
      return startsWith(flag, prefix);
    });
  }
  function copyExecArgv(flags) {
    // QuickJS array spread can read an iterator getter twice. Iterate once
    // so that user-defined getters, iterables and proxies retain their order.
    const copy = [];
    for (const flag of flags) copy.push(flag);
    return copy;
  }
  Object.assign(cluster, {
    workers: {}, settings: {}, SCHED_NONE, SCHED_RR,
    schedulingPolicy: process.env.NODE_CLUSTER_SCHED_POLICY === 'none' ? SCHED_NONE : SCHED_RR,
    setupPrimary(options) {
      const next = {args:process.argv.slice(2), exec:process.argv[1],
        execArgv:process.execArgv, silent:false, ...cluster.settings, ...options};
      if (hasExecFlag(next.execArgv, '--prof') && !hasExecFlag(next.execArgv, '--logfile=')) {
        next.execArgv = copyExecArgv(next.execArgv);
        next.execArgv.push('--logfile=v8-%p.log');
      }
      cluster.settings = next;
      // Settings can change between forks, but the primary selects one
      // scheduling policy for the lifetime of its shared listeners.
      if (!initialized) {
        initialized = true;
        schedulingPolicy = cluster.schedulingPolicy;
        if (schedulingPolicy !== SCHED_NONE && schedulingPolicy !== SCHED_RR) {
          throw R.codedError(new Error(`Bad cluster.schedulingPolicy: ${schedulingPolicy}\n` +
            'This is caused by either a bug in Node.js or incorrect usage of Node.js internals.\n' +
            'Please open an issue with this stack trace at https://github.com/nodejs/node/issues\n'),
            'ERR_INTERNAL_ASSERTION');
        }
      }
      process.nextTick(() => cluster.emit('setup', next));
    },
    fork(env) {
      cluster.setupPrimary();
      const id = core.allocate();
      let child;
      try {
        const childEnv = {...process.env, ...env, NODE_UNIQUE_ID:String(id)};
        const execArgv = copyExecArgv(cluster.settings.execArgv);
        const {exec,args,silent,cwd,stdio,serialization,uid,gid,inspectPort} = cluster.settings;
        if (inspectPort === null) R.net.validatePort(inspectPort);
        child = child_process.fork(exec, args, {
          execArgv, silent, cwd, stdio, serialization, uid, gid, env:childEnv
        });
      } catch (error) {
        core.forget(id);
        throw error;
      }
      const worker = cluster.workers[id] = attachWorker({id,process:child});
      worker.on('message', (msg, handle) => cluster.emit('message', worker, msg, handle));
      child.once('disconnect', () => {
        detach(worker);
        if (worker.isDead()) retire(worker);
        worker.exitedAfterDisconnect = !!worker.exitedAfterDisconnect;
        change(worker, 'disconnect');
      });
      child.once('exit', (code, signal) => {
        if (!worker.isConnected()) { detach(worker); retire(worker); }
        worker.exitedAfterDisconnect = !!worker.exitedAfterDisconnect;
        change(worker, 'exit', code, signal);
      });
      process.nextTick(() => cluster.emit('fork', worker));
      return worker;
    },
    disconnect(callback) {
      const workers = Object.values(cluster.workers);
      if (!workers.length) process.nextTick(() => onEmpty.emit('disconnect'));
      for (const worker of workers) if (worker.isConnected()) worker.disconnect();
      // Synchronous removal during the request is not its completion.
      if (typeof callback === 'function') onEmpty.once('disconnect', callback);
    }
  });
  cluster.setupMaster = cluster.setupPrimary;
} else {
  const id = Number(process.env.NODE_UNIQUE_ID);
  delete process.env.NODE_UNIQUE_ID;
  const worker = cluster.worker = attachWorker({id,process,state:'online'});
  process.once('disconnect', () => {
    worker.emit('disconnect');
    if (!worker.exitedAfterDisconnect) process.exit(0);
  });
  workerSend(worker, {act:'online'});
  const indexes = new Map();
  const {setInterval, clearInterval} = R.builtins.timers;
  R.clusterListen = (options, receiver, server) => {
    if (!process.connected || worker.exitedAfterDisconnect)
      throw Object.assign(new Error('Channel closed'), {code:'ERR_IPC_CHANNEL_CLOSED'});
    const addressType = R.builtins.net.isIP(options.address);
    const base = [options.address, options.port, addressType, -1].join(':');
    const series = indexes.get(base) || {next:0, count:0};
    indexes.set(base, series);
    series.count++;
    const index = series.next++;
    const key = base + ':' + index;
    let active = true;
    // The primary owns the TCP listener. Like Node's round-robin handle,
    // retain a timer in this worker independently of the IPC channel.
    let keepAlive;
    const reference = value => {
      if (active && value) keepAlive ??= setInterval(() => {}, R.timeoutMax);
      else if (keepAlive) {
        clearInterval(keepAlive);
        keepAlive = undefined;
      }
    };
    listeners.set(key, receiver);
    // Local listening callbacks can close the server before the primary
    // has been notified. Only publish an address for a live registration.
    const onListening = () => {
      if (!active) return;
      const address = server.address();
      if (!address) return;
      worker.state = core.transition(worker.state, 'listening');
      workerSend(worker, {act:'listening', address:options.address, addressType,
                          port:address.port});
    };
    const remove = () => {
      if (!active) return;
      active = false;
      reference(false);
      if (--series.count === 0) indexes.delete(base);
      listeners.delete(key);
      workerSend(worker, {act:'close', key});
      server.removeListener('listening', onListening);
    };
    workerSend(worker, {act:'queryServer', ...options, addressType, fd:-1, index}, response => {
      if (!active) return;
      if (response.failed) {
        remove();
        receiver.fail(Object.assign(new Error('listen ' + response.code),
          {code:response.code, errno:response.errno, syscall:'listen',
           address:options.address, port:options.port}));
        return;
      }
      receiver.ready(response.sockname);
    });
    try { server.once('listening', onListening); }
    catch (error) { remove(); throw error; }
    return {close:remove, reference};
  };
}

function registerServer(worker, request) {
  if (schedulingPolicy !== SCHED_RR)
    return workerSend(worker, {ack:request.seq, failed:true, code:'ERR_UNSUPPORTED_OPERATION'});
  const {address, port, addressType, index, backlog, ipv6Only} = request;
  const key = [address, port, addressType, -1, index].join(':');
  let pool = shared.get(key);
  if (!pool) {
    const server = R.builtins.net.createServer({pauseOnConnect:true});
    const owners = new Map();
    const ready = core.create();
    const queue = [];
    function pump() {
      while (queue.length) {
        const id = core.take(ready);
        if (!id) return;
        const owner = owners.get(id);
        if (!owner) continue;
        const job = queue.shift();
        const {socket} = job;
        workerSend(owner.worker, {act:'newconn',key}, response => {
          if (response.accepted || response.failed || socket.destroyed || !owners.size) {
            socket.destroy();
          } else {
            // A closing or full server may decline the connection. Never
            // redeliver indefinitely if every live worker declines it.
            job.declined.add(id);
            if ([...owners.keys()].some(w => !job.declined.has(w))) queue.push(job);
            else socket.destroy();
          }
          if (owners.get(id) === owner) core.offer(ready, id);
          pump();
        }, socket);
      }
    }
    function offer(owner) {
      workerSend(owner.worker, {ack:owner.seq, key, sockname:server.address()});
      core.offer(ready, owner.worker.id);
      pump();
    }
    pool = {
      add(worker, seq) {
        const owner = {worker, seq};
        owners.set(worker.id, owner);
        if (server.listening) offer(owner);
      },
      remove(worker) {
        if (!owners.delete(worker.id)) return;
        core.revoke(ready, worker.id);
        if (owners.size) return;
        shared.delete(key);
        while (queue.length) queue.shift().socket.destroy();
        server.close();
      }
    };
    shared.set(key, pool);
    server.on('connection', socket => {
      queue.push({socket, declined:new Set()});
      pump();
    });
    server.once('listening', () => {
      for (const owner of owners.values()) offer(owner);
    });
    function fail(err) {
      shared.delete(key);
      for (const owner of owners.values()) {
        workerSend(owner.worker, {ack:owner.seq, failed:true, code:err.code, errno:err.errno});
      }
      owners.clear();
      while (queue.length) queue.shift().socket.destroy();
      if (server.listening) server.close();
    }
    server.once('error', fail);
    pool.add(worker, request.seq);
    try { server.listen({host:address, port, backlog, ipv6Only, exclusive:true}); }
    catch (err) { fail(err); }
    return;
  }
  pool.add(worker, request.seq);
}
