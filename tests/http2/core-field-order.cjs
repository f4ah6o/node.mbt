'use strict';

// Exercise the array form and observe both the semantic header object and
// the sequence decoded by the peer. Repeated fields need not be adjacent.
const http2 = require('node:http2');
const { once } = require('node:events');
async function run(mode) {
  const logs = [];
  const server = http2.createServer();
  server.on('stream', (stream, headers, flags, raw) => {
    logs.push(['received', raw, headers['x-tag'], headers['set-cookie']]);
    stream.resume();
    const values = ['X-Tag', 'start', 'Set-Cookie', 'p=1', 'X-Tag', 'end', 'set-cookie', 'q=2'];
    if (mode === 'explicit') values.unshift(':status', '203');
    values.push('DaTe', 'Thu, 01 Jan 1970 00:00:00 GMT');
    stream.respond(values);
    logs.push([
      'sent',
      values,
      Object.getPrototypeOf(stream.sentHeaders) === null,
      stream.sentHeaders,
    ]);
    stream.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = http2.connect('http://127.0.0.1:' + server.address().port);
  const fields = [
    'X-Tag',
    'a',
    'set-cookie',
    'a=1',
    'x-mid',
    '',
    'X-Tag',
    'b',
    'set-cookie',
    'b=2',
  ];
  if (mode === 'explicit') fields.unshift(':path', '/test', ':method', 'POST', ':scheme', 'http');
  fields.unshift(':authority', 'fixture.invalid');
  const req = client.request(fields);
  const sent = [fields, Object.getPrototypeOf(req.sentHeaders) === null, req.sentHeaders];
  req.on('response', (h, flags, raw) =>
    logs.push(['response', h[':status'], h['x-tag'], h['set-cookie'], raw]),
  );
  req.resume();
  req.end();
  await once(req, 'close');
  client.close();
  await once(client, 'close');
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([mode, sent, logs]));
}
(async () => {
  await run('explicit');
  await run('defaults');
  console.log('closed');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
