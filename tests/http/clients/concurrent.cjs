'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { once } = require('node:events');
const { Writable } = require('node:stream');
const { receipt } = require('./profile.json');
const jobs = [1, 2, 3, 4];

function bytes(id) {
  const data = Buffer.alloc(65535 + id * 8193);
  for (let i = 0; i < data.length; i++) data[i] = (id * 13 + i) % 251;
  return data;
}

async function respond(id, res, acknowledged) {
  res.setHeader('x-job', String(id));
  res.setHeader('trailer', 'x-length');
  const data = bytes(id);
  for (let i = 0; i < data.length; i += 32768) {
    if (!res.write(data.subarray(i, i + 32768))) await once(res, 'drain');
  }
  if (acknowledged) await acknowledged;
  res.addTrailers({ 'x-length': String(data.length) });
  res.end();
}

exports.batch = function batch() {
  const pending = new Map();
  // Undici 8.14.1 detaches the data listener when HTTP/2 trailers arrive,
  // even with data still buffered in a paused Readable. For TCP, wait for an
  // application receipt. --immediate-trailers keeps the original comparison.
  let release;
  const acknowledged = receipt && new Promise(resolve => { release = resolve; });
  return (path, res) => {
    if (path === '/ready') return res.end('ready');
    if (path === '/received' && receipt) {
      release();
      return res.end('recorded');
    }
    const id = Number(path.slice(1));
    if (!jobs.includes(id) || pending.has(id)) throw new Error('unexpected job ' + id);
    pending.set(id, res);
    // No response can start before all four requests share the connection.
    // Submit replies in reverse order, including writes above the high water mark.
    if (pending.size === jobs.length) {
      for (const n of [...jobs].reverse()) {
        const reply = pending.get(n);
        respond(n, reply, acknowledged).catch(err => reply.destroy(err));
      }
    }
  };
};

exports.download = async function download(client, h2c) {
  const ready = await client.request({ path: '/ready', method: 'GET' });
  if (await ready.body.text() !== 'ready') throw new Error('connection setup failed');
  const order = [];
  const store = new AsyncLocalStorage();
  let completed = 0, confirmation;
  const records = await Promise.all(jobs.map(id => store.run(id, async () => {
    const target = bytes(id);
    const chunks = [];
    let size = 0;
    const options = { method: 'GET', path: '/' + id, blocking: false, opaque: { id } };
    const result = await client.stream(options, ({ statusCode, headers, opaque }) => {
      if (statusCode !== 200 || headers['x-job'] !== String(id) || opaque !== options.opaque ||
          store.getStore() !== id) throw new Error('incorrect stream context');
      order.push(id);
      return new Writable({
        highWaterMark: 1024,
        write(chunk, enc, done) {
          chunks.push(chunk);
          size += chunk.length;
          if (receipt && size === target.length && ++completed === jobs.length) {
            confirmation = client.request({ path: '/received', method: 'GET', blocking: false })
              .then(res => res.body.text());
          }
          setImmediate(done);
        },
      });
    });
    const actual = Buffer.concat(chunks);
    if (!actual.equals(target)) throw new Error('body mismatch ' + id + ' ' + actual.length + '/' + target.length);
    if (result.trailers?.['x-length'] !== String(target.length)) {
      throw new Error('trailer mismatch ' + id + ' ' + result.trailers?.['x-length']);
    }
    if (result.opaque !== options.opaque) throw new Error('opaque mismatch ' + id);
    if (store.getStore() !== id) throw new Error('store mismatch ' + id + ' ' + store.getStore());
    return [id, target.length, result.trailers['x-length']];
  })));
  if (receipt && await confirmation !== 'recorded') throw new Error('missing receipt');
  if (!h2c && String(order) !== String(jobs)) throw new Error('pipelined responses out of order');
  const last = await client.request({ path: '/stop', method: 'GET' });
  console.log(JSON.stringify([records, last.statusCode, await last.body.text()]));
};
