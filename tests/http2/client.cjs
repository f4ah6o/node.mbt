'use strict';
const http2 = require('node:http2');
const fs = require('node:fs');

function run(authority, options) {
  const client = http2.connect(authority, options);
  const extensions = [];
  client.on('origin', names => extensions.push(['origin', names, names.every(name => client.originSet.includes(name))]));
  client.on('altsvc', (alt, origin, id) => extensions.push(['altsvc', alt, origin, id]));
  const watchdog = setTimeout(() => { throw new Error('HTTP/2 client stalled'); }, 4000);
  client.on('close', () => { clearTimeout(watchdog); console.log('CLIENT_DONE'); });
  function request(method, path, body) {
    return new Promise((resolve, reject) => {
      const req = client.request({ ':method': method, ':path': path }, { waitForTrailers: !!body });
      const chunks = [];
      let status, headers, trailer;
      req.on('response', h => {
        status = h[':status'];
        headers = [h['x-method'], h['x-version'], h['x-scheme'], h['content-length'], h['content-type'],
          h['x-inbound-trailer'], h['set-cookie']];
      });
      req.on('error', reject);
      req.on('data', chunk => chunks.push(chunk));
      req.on('trailers', h => { trailer = h['x-bytes']; });
      req.on('end', () => {
        const data = Buffer.concat(chunks);
        if (body && (!data.equals(body) || trailer !== String(body.length)))
          return reject(new Error('invalid echoed body or trailer'));
        resolve([req.id, method, path, status, headers, body ? data.length : data.toString(), trailer]);
      });
      if (body) {
        req.on('wantTrailers', () => req.sendTrailers({ 'x-final': 'done' }));
        req.write(body.subarray(0, 3));
        req.end(body.subarray(3));
      } else req.end();
    });
  }
  client.on('connect', async () => {
    const payload = Buffer.alloc(110592);
    for (let i = 0; i < payload.length; i++) payload[i] = i & 255;
    const records = await Promise.all([
      request('GET', '/parts'), request('POST', '/echo', payload),
      request('HEAD', '/head'), request('GET', '/missing?x=1'),
    ]);
    records.push(await request('GET', '/stop'));
    console.log(JSON.stringify([client.alpnProtocol, !!client.encrypted, extensions, records]));
    client.close();
  });
  return client;
}
module.exports = run;
if (require.main === module) {
  const secure = process.argv[3] === 'tls';
  run((secure ? 'https://' : 'http://') + '127.0.0.1:' + process.argv[2],
    secure ? { ca: fs.readFileSync('ca.pem'), servername: 'localhost' } : {});
}
