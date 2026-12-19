'use strict';

// Run once per process. Only the database carries state across launches.
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { Agent, request, cacheStores, interceptors } = require('undici');
const pair = require('./duplex.cjs');
const phase = process.argv[2];
const origin = 'http://127.0.0.1';
const attempts = [];
const sockets = [];
let version = phase === 'verify' ? 2 : 1;

function payload(language, revision) {
  const bytes = Buffer.alloc(65537);
  for (let i = 0; i < bytes.length; ++i) bytes[i] = (i + revision * 13 + language.charCodeAt(0)) % 251;
  return bytes;
}

const server = createServer((req, res) => {
  const language = req.headers['x-language'];
  attempts.push([req.method, req.url, language]);
  if (req.method === 'POST') {
    req.resume();
    req.once('end', () => {
      version++;
      res.writeHead(204).end();
    });
    return;
  }
  const body = payload(language, version);
  res.writeHead(200, {
    'Cache-Control': req.url === '/asset' ? 'public, max-age=600' : 'no-store',
    'Content-Type': 'application/octet-stream',
    'Content-Length': body.length,
    ETag: `"${language}-${version}"`,
    Vary: 'X-Language',
  });
  res.write(body.subarray(0, 1024));
  res.end(body.subarray(1024));
});

const store = new cacheStores.SqliteCacheStore({ location: 'cache.db', compressThreshold: 256 });
const dispatcher = new Agent({
  connections: 1,
  allowH2: false,
  connect(_, ready) {
    const [local, remote] = pair();
    sockets.push(local, remote);
    server.emit('connection', local);
    setImmediate(() => ready(null, remote));
    return remote;
  },
}).compose(interceptors.cache({ store }));

async function get(language, revision, path = '/asset') {
  const { statusCode, headers, body } = await request(origin + path,
    { dispatcher, headers: { 'x-language': language } });
  assert.equal(statusCode, 200);
  assert.equal(headers.etag, `"${language}-${revision}"`);
  const bytes = [];
  for await (const chunk of body) bytes.push(chunk);
  assert.ok(Buffer.concat(bytes).equals(payload(language, revision)), 'incorrect cached bytes');
}

async function exercise() {
  const revision = phase === 'verify' ? 2 : 1;
  for (const language of ['ja', 'en', 'en', 'ja']) await get(language, revision);
  if (phase === 'write') {
    await get('en', 1, '/uncached');
    await get('en', 1, '/uncached');
    assert.deepEqual(attempts, [
      ['GET', '/asset', 'ja'], ['GET', '/asset', 'en'],
      ['GET', '/uncached', 'en'], ['GET', '/uncached', 'en'],
    ]);
  } else {
    assert.deepEqual(attempts, []);
    if (phase === 'refresh') {
      const res = await request(origin + '/asset', { dispatcher, method: 'POST', body: 'change' });
      assert.equal(res.statusCode, 204);
      await res.body.dump();
      for (const language of ['ja', 'en', 'ja', 'en']) await get(language, 2);
      assert.deepEqual(attempts, [
        ['POST', '/asset', undefined], ['GET', '/asset', 'ja'], ['GET', '/asset', 'en'],
      ]);
    }
  }
}

const timer = setTimeout(() => { throw new Error('cache transaction stalled'); }, 5400);
exercise().finally(async () => {
  await dispatcher.close();
  store.close();
  for (const socket of sockets) socket.destroy();
  clearTimeout(timer);
}).then(() => {
  console.log(JSON.stringify({ phase, attempts, connections: sockets.length / 2 }));
  console.log('APPLICATION_DONE');
}, err => {
  console.error(err.stack || err);
  process.exitCode = 1;
});
