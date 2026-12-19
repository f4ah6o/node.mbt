'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const installed = require('node:module').createRequire(path.resolve(process.argv[2], '..', 'package.json'));
const serveStatic = installed('serve-static');
const prepare = require('./assets.cjs');

const host = '127.0.0.1';
const assets = serveStatic('public', { index: false, redirect: false });
const encodings = new Map([
  ['gzip', ['.gz', zlib.gunzipSync]],
  ['br', ['.br', zlib.brotliDecompressSync]],
  ['identity', ['', bytes => bytes]],
]);
const names = ['/app.js', '/theme/site.css'];

function serve(req, res) {
  const encoding = req.headers['accept-encoding'];
  if (!names.includes(req.url) || !encodings.has(encoding)) {
    res.statusCode = 404;
    res.end();
    return;
  }
  req.url += encodings.get(encoding)[0];
  if (encoding !== 'identity') res.setHeader('Content-Encoding', encoding);
  res.setHeader('Vary', 'Accept-Encoding');
  assets(req, res, error => {
    res.statusCode = error?.status || 404;
    res.end();
  });
}

async function main() {
  await prepare();
  const server = http.createServer(serve);
  server.listen(0, host);
  await once(server, 'listening');
  try {
    const port = server.address().port;
    for (const file of names) {
      const original = await fs.readFile('public' + file);
      for (const [encoding, [extension, decode]] of encodings) {
        const request = http.get({
          host, port, path: file, agent: false, headers: { 'Accept-Encoding': encoding },
        });
        const [response] = await once(request, 'response');
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers.vary, 'Accept-Encoding');
        assert.equal(response.headers['content-encoding'] || 'identity', encoding);
        assert.equal(+response.headers['content-length'], body.length);
        assert.ok(body.equals(await fs.readFile('public' + file + extension)));
        assert.ok(decode(body).equals(original));
        console.log(JSON.stringify([file, encoding, body.length, original.length]));
      }
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
