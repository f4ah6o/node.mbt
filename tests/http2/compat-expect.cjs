'use strict';

// Check the exact Expect value with and without an application listener.
const h2 = require('node:http2');

async function probe(expect, checked, method) {
  const serverTrace = [],
    clientTrace = [];
  const server = h2.createServer((req, res) => {
    serverTrace.push(['request', req.method, req.headers.expect]);
    res.end('request response');
  });
  if (checked) {
    server.on('checkContinue', (req, res) => {
      serverTrace.push(['checkContinue', res.writeContinue()]);
      res.writeHead(200);
      res.end('checked');
      serverTrace.push(['after', res.writeContinue()]);
    });
    server.on('checkExpectation', (req, res) => {
      serverTrace.push(['checkExpectation', req.headers.expect]);
      res.statusCode = 417;
      res.end('no');
    });
  }
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  await new Promise((resolve) => {
    const req = client.request({ ':method': method, ':path': '/local', expect });
    let data = '';
    req.on('continue', () => clientTrace.push('continue'));
    req.on('headers', (fields) => clientTrace.push(['info', fields[':status']]));
    req.on('response', (fields) => {
      clientTrace.push(['response', fields[':status']]);
      if (method === 'POST') req.end();
    });
    req.on('error', (err) => clientTrace.push(['failure', err.name, err.code]));
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', () => clientTrace.push(['end', data]));
    req.on('close', resolve);
  });
  await new Promise((resolve) => client.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([expect, checked, method, serverTrace, clientTrace]));
}
(async () => {
  for (const [hint, method] of [
    ['100-continue', 'POST'],
    ['100-continue', 'GET'],
    ['x-feature', 'GET'],
    ['100-Continue', 'GET'],
    ['', 'GET'],
  ]) {
    for (const checked of [true, false]) await probe(hint, checked, method);
  }
})()
  .then(() => console.log('closed'))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
