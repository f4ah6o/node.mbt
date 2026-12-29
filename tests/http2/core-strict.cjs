'use strict';

const h2 = require('node:http2');
const { once } = require('node:events');
async function exercise(strictSingleValueFields) {
  const options = { strictSingleValueFields };
  const log = [];
  const select = (headers, raw) => {
    const received = [];
    for (let i = 0; i < raw.length; i += 2) {
      if (!raw[i].startsWith(':') && raw[i] !== 'date') received.push(raw[i], raw[i + 1]);
    }
    return [headers['user-agent'], headers['content-type'], headers['content-encoding'], received];
  };
  const server = h2.createServer(options);
  server.on('stream', (stream, headers, flags, raw) => {
    log.push(['request', select(headers, raw)]);
    stream.resume();
    try {
      stream.respond({
        'content-type': ['text/plain', 'application/json'],
        'content-encoding': ['gzip', 'br'],
      });
    } catch (err) {
      log.push(['server', err.name, err.code, err.message]);
      stream.respond({ 'content-encoding': ['gzip', 'br'] });
    }
    stream.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = h2.connect('http://127.0.0.1:' + server.address().port, options);
  let req;
  try {
    req = client.request({
      'user-agent': 'one',
      'User-Agent': 'two',
      'content-encoding': ['br', 'gzip'],
    });
  } catch (err) {
    log.push(['client', err.name, err.code, err.message]);
    req = client.request({ 'content-encoding': ['br', 'gzip'] });
  }
  req.on('response', (headers, flags, raw) => log.push(['response', select(headers, raw)]));
  req.resume();
  await once(req, 'close');
  client.close();
  await once(client, 'close');
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([strictSingleValueFields, log]));
}
(async () => {
  for (const option of [undefined, true, false]) await exercise(option);
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
