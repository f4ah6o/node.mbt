'use strict';

const { Agent } = require('node:http');
const http2 = require('node:http2');
const { readFileSync } = require('node:fs');
const { Readable, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const tls = require('node:tls');
const assert = require('node:assert/strict');
const secure = require('./profile.json').profile === 'got-h2';

async function run(port, pair) {
  const { default: got, HTTPError } = await import('got');
  const records = [];
  const prefixUrl = (secure ? 'https' : 'http') + '://127.0.0.1:' + port;
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  if (!secure && pair) agent.createConnection = pair;
  const options = secure ? {
    http2: true, https: { certificateAuthority: readFileSync('ca.pem'), serverName: 'localhost' },
  } : { agent: { http: agent } };
  if (secure && pair) {
    // Got's createConnection hook intentionally disables pooling. Supplying
    // its public h2session option keeps the same transport across requests.
    options.h2session = http2.connect(prefixUrl, {
      createConnection: () => tls.connect({
        socket: pair(), servername: 'localhost', ca: options.https.certificateAuthority,
        ALPNProtocols: ['h2'],
      }),
    });
  }
  const api = got.extend({
    prefixUrl, ...options,
    retry: { limit: 1, calculateDelay: ({ computedValue }) => computedValue ? 5 : 0 },
    hooks: {
      beforeRequest: [opts => {
        opts.headers['x-trace'] = 'client';
        records.push(['request', opts.method, opts.url.pathname]);
      }],
      beforeRedirect: [(opts, res) => records.push(['redirect', res.statusCode, opts.url.pathname])],
      beforeRetry: [(err, count) => {
        err.options.headers['x-retry'] = String(count);
        records.push(['retry', count, err.code, err.response.statusCode]);
      }],
      afterResponse: [res => {
        records.push(['response', res.statusCode, res.retryCount]);
        return res;
      }],
    },
  });
  const alarm = setTimeout(() => { throw new Error('got request stalled ' + JSON.stringify(records)); }, 5300);
  try {
    assert.deepEqual(await api.get('jump').json(), { q: '東京', method: 'GET' });
    assert.deepEqual(await api.get('transient').json(), { attempts: 2, retry: '1' });
    const pages = await api.paginate.all('pages', { pagination: { requestLimit: 4 } });
    assert.deepEqual(pages, [10, 11, 20, 21, 30, 31]);
    records.push(['pages', pages]);
    const cache = new Map();
    for (const hit of [false, true]) {
      const result = await api.get('cached', { cache, responseType: 'json' });
      assert.deepEqual(result.body, { requests: 1 });
      assert.equal(result.isFromCache, hit);
      records.push(['cache', hit]);
    }
    const json = { title: '舞台', count: 3, ids: [17, 18] };
    assert.deepEqual(await api.post('items', { json }).json(), json);
    const data = Buffer.alloc(98317), received = [];
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    const form = new FormData();
    form.append('tag', 'first');
    form.append('tag', '東京');
    form.append('attachment', new File([data], 'file.bin', { type: 'application/octet-stream' }));
    const uploaded = await api.post('forms/upload', { body: form }).json();
    assert.deepEqual(uploaded, [['first', '東京'], 'file.bin', 'application/octet-stream', data.length]);
    records.push(['form', uploaded]);
    async function* upload() {
      for (let pos = 0; pos < data.length; pos += 14513) yield data.subarray(pos, pos + 14513);
    }
    await pipeline(Readable.from(upload()), api.stream.post('echo'), new Writable({
      highWaterMark: 1024,
      write(chunk, encoding, done) { received.push(chunk); setImmediate(done); },
    }));
    const returned = Buffer.concat(received);
    assert.ok(returned.equals(data), 'streaming echo mismatch');
    records.push(['echo', returned.length]);
    await assert.rejects(api.get('absent'), err => {
      records.push([err.name, err.code, err.response?.body]);
      return err instanceof HTTPError && err.response?.statusCode === 404;
    });
    const controller = new AbortController();
    const stream = api.stream.get('watch', { signal: controller.signal });
    let text = '';
    await new Promise((resolve, reject) => {
      stream.on('data', chunk => {
        text += chunk.toString();
        if (text === 'ready') controller.abort();
      });
      stream.once('error', err => {
        records.push(['cancel', text, err.name, err.code]);
        if (err.name === 'AbortError') resolve();
        else reject(err);
      });
      stream.once('end', () => reject(new Error('subscription ended before cancellation')));
    });
    assert.equal(text, 'ready');
    assert.equal(await api.get('stop').text(), 'done');
    console.log(JSON.stringify(records));
  } finally {
    agent.destroy();
    const session = options.h2session;
    if (session && !session.destroyed) await new Promise(resolve => session.close(resolve));
    clearTimeout(alarm);
  }
}

module.exports = run;
if (require.main === module) run(Number(process.argv[2])).then(() => console.log('CLIENT_DONE'), err => {
  console.error(err.stack || err, err.cause?.stack);
  process.exitCode = 1;
});
