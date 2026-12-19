'use strict';
// Exercise Express directly on Node HTTP message objects, without a listener.
const { Duplex } = require('node:stream');
const { IncomingMessage, ServerResponse } = require('node:http');
const app = require('./routes.cjs');

function inject(method, url, body) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const transport = new Duplex({
      read() {},
      write(chunk, encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
    });
    const req = new IncomingMessage(transport);
    Object.assign(req, {
      method, url, httpVersion: '1.1', httpVersionMajor: 1, httpVersionMinor: 1,
      headers: body ? { 'content-type': 'application/json', 'content-length': String(body.length) } : {},
    });
    const res = new ServerResponse(req);
    res.assignSocket(transport);
    res.once('error', reject);
    res.once('finish', () => {
      const message = Buffer.concat(chunks).toString();
      const payload = message.slice(message.indexOf('\r\n\r\n') + 4);
      console.log(JSON.stringify([res.statusCode, res.getHeader('etag'), payload]));
      res.detachSocket(transport);
      transport.destroy();
      resolve();
    });
    app(req, res);
    if (body) {
      req.push(body.subarray(0, 10));
      req.push(body.subarray(10));
    }
    req.complete = true;
    req.push(null);
  });
}

async function main() {
  await inject('GET', '/scale/6?by=7');
  await inject('POST', '/messages', Buffer.from('{"text":"分割","tags":["a","b","c"]}'));
  await inject('GET', '/missing');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
