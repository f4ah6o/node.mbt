'use strict';

const http = require('node:http');
const assert = require('node:assert/strict');
const { once } = require('node:events');

function body(length, revision) {
  const value = Buffer.alloc(length);
  for (let i = 0; i < length; ++i) value[i] = (i + revision) % 251;
  return value;
}

async function run(port, connect) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  if (connect) agent.createConnection = connect;
  const records = [];
  const path = '/files/asset.bin';
  const original = body(327683, 0);
  const replacement = body(196613, 1);
  const empty = Buffer.alloc(0);
  async function visit(method, endpoint, status, expected, headers = {}, upload) {
    const req = http.request({ host: '127.0.0.1', port, method, path: endpoint, agent, headers });
    const response = once(req, 'response');
    if (upload) {
      for (let i = 0; i < upload.length; i += 16389) {
        if (!req.write(upload.subarray(i, i + 16389))) await once(req, 'drain');
      }
    }
    req.end();
    const [res] = await response;
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    assert.equal(res.statusCode, status, endpoint);
    assert.ok(res.complete && bytes.equals(expected), 'incorrect body for ' + endpoint);
    const h = res.headers;
    records.push([method, endpoint, req.reusedSocket, status, bytes.length, h['content-length'],
      h['content-type'], h['content-range'], h['accept-ranges'], h['last-modified'],
      h['cache-control'], h.etag, h['content-disposition']]);
    return h;
  }
  const watch = setTimeout(() => { throw new Error('static request stalled at ' + records.length); }, 5400);
  try {
    const first = await visit('GET', path, 200, original);
    assert.equal(first['accept-ranges'], 'bytes');
    assert.ok(first.etag);
    const head = await visit('HEAD', path, 200, empty);
    assert.equal(head['content-length'], String(original.length));
    await visit('GET', path, 304, empty, { 'if-none-match': first.etag });
    await visit('GET', path, 304, empty, { 'if-modified-since': first['last-modified'] });
    await visit('GET', path, 206, original.subarray(1021, 155499),
      { range: 'bytes=1021-155498', 'if-range': first['last-modified'] });
    await visit('GET', path, 206, original.subarray(-3001), { range: 'bytes=-3001' });
    await visit('GET', path, 416, Buffer.from('416'), { range: 'bytes=400000-' });
    await visit('PUT', '/asset', 204, empty, {}, replacement);
    const updated = await visit('GET', path, 200, replacement, { 'if-none-match': first.etag });
    assert.notEqual(updated.etag, first.etag);
    await visit('GET', path, 200, replacement,
      { range: 'bytes=2-5', 'if-range': first['last-modified'] });
    await visit('GET', path, 304, empty, { 'if-none-match': updated.etag });
    const download = await visit('GET', '/download', 200, replacement);
    assert.ok(download['content-disposition'].includes(encodeURIComponent('データ.bin')));
    await visit('GET', '/stop', 200, Buffer.from('done'));
    console.log(JSON.stringify(records));
  } finally {
    clearTimeout(watch);
    agent.destroy();
  }
}

module.exports = run;
if (require.main === module) run(Number(process.argv[2])).then(() => console.log('CLIENT_DONE'), err => {
  console.error(err.stack || err);
  process.exitCode = 1;
});
