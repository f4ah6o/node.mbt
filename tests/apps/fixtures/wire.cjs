'use strict';
// Pass bytes to the real Server's connection listener via a Duplex.
const { exchange } = require('./duplex.cjs');

module.exports = async function exercise(server, encoding) {
  let payload = Buffer.from('{"text":"分割","tags":["a","b","c"]}');
  if (encoding === 'gzip') payload = require('node:zlib').gzipSync(payload);
  for (const [method, path, body] of [
    ['GET', '/scale/6?by=7'],
    ['POST', '/messages', payload],
    ['GET', '/missing'],
  ]) {
    let headers = 'Host: 127.0.0.1\r\nConnection: close\r\n';
    if (body) {
      headers += 'Content-Type: application/json\r\nContent-Length: ' + body.length + '\r\n';
      if (encoding) headers += 'Content-Encoding: ' + encoding + '\r\n';
    }
    const chunks = [method + ' ' + path + ' HTTP/1.1\r\n', headers + '\r\n'];
    if (body) chunks.push(body.subarray(0, 10), body.subarray(10));
    const raw = (await exchange(server, chunks)).toString();
    const end = raw.indexOf('\r\n\r\n');
    if (end === -1) throw new Error('missing response headers');
    const status = Number(raw.slice(0, raw.indexOf('\r\n')).split(' ')[1]);
    console.log(JSON.stringify([status, raw.slice(end + 4)]));
  }
};
