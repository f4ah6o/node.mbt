'use strict';

const { Agent, request } = require('node:http');
const { EventEmitter } = require('node:events');

function record(...values) {
  console.log(JSON.stringify(values, (_, value) =>
    typeof value === 'number' && !Number.isFinite(value) ? String(value) : value));
}

function options() {
  const keys = ['maxTotalSockets', 'maxSockets', 'maxFreeSockets', 'scheduling',
    'keepAliveMsecs', 'keepAlive', 'agentKeepAliveTimeoutBuffer', 'timeout', 'noDelay'];
  for (const name of keys) {
    for (const value of [undefined, null, 0, -1, 0.1, 1.25, 3, NaN, Infinity,
      'fifo', 'lifo', '', 'invalid', false, true, {}, []]) {
      try {
        const agent = new Agent({ [name]: value });
        record(name, value, agent[name], agent.options[name]);
        agent.destroy();
      } catch (err) {
        record(name, value, err.name, err.code, err.message);
      }
    }
  }
  for (const value of [null, undefined, {}, true, 42, { keepAlive: true, maxFreeSockets: 0 }]) {
    const agent = new Agent(value);
    record('options', Object.entries(agent.options), keys.map(key => agent[key]),
      agent.eventNames().map(event => [String(event), agent.listenerCount(event)]));
    agent.destroy();
  }
}

function validation() {
  for (const key of ['method', 'host', 'hostname']) {
    for (const value of [undefined, null, -1, 0, 1, {}, true, false, [], Symbol(),
      Symbol('method'), 'GET', 'g e t', '']) {
      try {
        const req = request({
          host: '127.0.0.1', [key]: value,
          createConnection(opts, done) { process.nextTick(done, new Error('no socket')); },
        });
        req.on('error', () => {});
        record(key, 'accepted', req.method);
        req.end();
      } catch (err) {
        record(key, err.name, err.code, err.message);
      }
    }
  }
}

function hints() {
  for (const [timeout, buffer] of [[0, 1000], [5000, 1000], [1500, 0],
    [10000, 0.5], [10000, 2147484000], [5000.25, 10]]) {
    const agent = new Agent({ keepAlive: true, timeout, agentKeepAliveTimeoutBuffer: buffer });
    for (const hint of ['', 'Timeout=3', 'timeout=1', 'timeout=2, max=20', 'timeout=3; max=1',
      'timeout=+5', 'timeout= 3', 'timeout=02 text', 'timeout=7.5', 'timeout=2147485',
      'timeout=9999999999999999999999']) {
      const trace = [];
      const socket = {
        timeout,
        _httpMessage: { res: { headers: { 'keep-alive': hint } } },
        setKeepAlive(value, ms) { trace.push(['keep', value, ms]); return this; },
        unref() { trace.push('unref'); return this; },
        setTimeout(value) { trace.push(['timeout', value]); this.timeout = value; return this; },
      };
      record(timeout, buffer, hint, agent.keepSocketAlive(socket), trace);
    }
    agent.destroy();
  }
}

// Plain EventEmitters exercise subscription timing without a TLS connection.
function forwarding() {
  const agent = new Agent();
  const active = new EventEmitter();
  const idle = new EventEmitter();
  agent.sockets.active = [active];
  agent.freeSockets.idle = [idle];
  const marker = Buffer.from('synthetic test event');
  const listeners = () => record(active.listenerCount('keylog'), idle.listenerCount('keylog'));
  const onData = (data, socket) => record(data === marker, socket === active, socket === idle);
  listeners();
  agent.on('keylog', onData);
  agent.on('keylog', () => record('second'));
  listeners();
  active.emit('keylog', marker);
  idle.emit('keylog', marker);
  agent.removeAllListeners('keylog');
  listeners();
  agent.on('keylog', onData);
  idle.emit('keylog', marker);
}

module.exports = () => {
  options();
  validation();
  hints();
  forwarding();
};
