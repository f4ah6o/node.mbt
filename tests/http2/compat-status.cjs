'use strict';

// Compare status coercion on the response object and on the stream which sends it.
const h2 = require('node:http2');
const values = [
  null,
  undefined,
  101,
  120,
  199,
  200,
  201.75,
  '203',
  'invalid',
  600,
  65000,
  false,
  4294967497,
  NaN,
  Infinity,
];
async function probe() {
  const server = h2.createServer((req, res) => {
    const [mode, index] = req.url.slice(1).split('/');
    const value = values[+index];
    const stream = res.stream;
    const row = [mode, index];
    res.sendDate = false;
    try {
      const ok =
        mode === 'compat'
          ? res.writeHead(value, { 'x-ok': 'a' })
          : stream.respond({ ':status': value, 'x-ok': 'a' }, { sendDate: false });
      row.push('success', ok === res);
    } catch (e) {
      row.push(e.name, e.code, e.message);
    }
    row.push(res.headersSent, res.statusCode, res.getHeaders(), stream.sentHeaders?.[':status']);
    console.log(JSON.stringify(row));
    if (!stream.headersSent) res.writeHead(200);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  for (const mode of ['compat', 'stream'])
    for (let i = 0; i < values.length; i++) {
      await new Promise((resolve, reject) => {
        const req = client.request({ ':path': '/' + mode + '/' + i });
        req.on('error', reject);
        req.once('end', resolve);
        req.resume();
        req.end();
      });
    }
  await new Promise((resolve) => client.close(resolve));
  await new Promise((resolve) => server.close(resolve));
}
probe()
  .then(() => console.log('closed'))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
