import { createServer } from 'node:http';
import { exchange } from './duplex.cjs';
import yoga from './yoga-app.mjs';
import { attachment } from './yoga-upload.mjs';

function payload(body, headers) {
  if (!/^transfer-encoding: chunked$/mi.test(headers)) return body;
  const chunks = [];
  let offset = 0;
  for (;;) {
    const end = body.indexOf('\r\n', offset);
    if (end < 0) throw new Error('missing chunk size');
    const size = Number.parseInt(body.toString('ascii', offset, end), 16);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('invalid chunk size');
    offset = end + 2;
    if (body.toString('ascii', offset + size, offset + size + 2) !== '\r\n')
      throw new Error('incomplete chunk');
    if (size === 0) return Buffer.concat(chunks);
    chunks.push(body.subarray(offset, offset + size));
    offset += size + 2;
  }
}

const server = createServer((request, response) => {
  // Yoga sets Connection: keep-alive on SSE. End the in-memory transport
  // when the response finishes so the client can collect the entire wire.
  const socket = request.socket;
  response.once('finish', () => {
    if (!socket.destroyed && !socket.writableEnded) socket.end();
  });
  return yoga(request, response);
});
const content = Buffer.from(JSON.stringify({
  query: 'query Sample($name: String!) { greeting(name: $name) product(by: 7) }',
  variables: { name: '東京' },
}));
const upload = new Request('http://127.0.0.1/graphql', { method: 'POST', body: attachment() });
const file = Buffer.from(await upload.arrayBuffer());
const subscription = '/graphql?' + new URLSearchParams({ query: 'subscription { count(top: 3) }' });
for (const [method, route, accept, body, mime] of [
  ['POST', '/graphql', 'application/graphql-response+json', content, 'application/json'],
  ['POST', '/graphql', 'application/json', file, upload.headers.get('content-type')],
  ['GET', subscription, 'text/event-stream'],
]) {
  let head = method + ' ' + route + ' HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nAccept: ' + accept + '\r\n';
  if (body) head += 'Content-Type: ' + mime + '\r\nContent-Length: ' + body.length + '\r\n';
  const chunks = [head + '\r\n'];
  if (body) {
    const split = body === file ? body.indexOf(255) + 2 : body.indexOf('東京') + 1;
    chunks.push(body.subarray(0, split), body.subarray(split));
  }
  const bytes = await exchange(server, chunks);
  const end = bytes.indexOf('\r\n\r\n');
  if (end < 0) throw new Error('missing response headers');
  const headers = bytes.toString('latin1', 0, end);
  const result = payload(bytes.subarray(end + 4), headers);
  console.log(JSON.stringify([Number(headers.split(' ')[1]), result.toString()]));
}
