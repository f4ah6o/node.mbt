import { once } from 'node:events';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';

const requests = [], events = [];
const server = createServer((req, res) => {
  const id = req.headers['last-event-id'];
  requests.push([req.url, req.headers.accept, req.headers['cache-control'], id]);
  res.setHeader('Connection', 'close');
  if (req.url === '/start') {
    res.writeHead(307, { location: '/events' });
    res.end();
  } else if (req.url === '/events' && id == null) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
    const encoded = gzipSync('retry: 1\nid: 5\ndata: 一\n\ndata: 二\n\n');
    res.write(encoded.subarray(0, 7));
    setImmediate(() => res.end(encoded.subarray(7)));
  } else {
    res.writeHead(id === '5' ? 204 : 404);
    res.end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const source = new EventSource(origin + '/start');
try {
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('unfinished EventSource request')), 6000);
    source.onopen = () => events.push(['open', source.readyState]);
    source.onmessage = e => events.push(['message', e.data, e.lastEventId, e.origin === origin]);
    source.onerror = () => {
      events.push(['error', source.readyState]);
      if (source.readyState === source.CLOSED) {
        clearTimeout(deadline);
        resolve();
      }
    };
  });
  if (requests.at(-1)?.[3] !== '5' || events.filter(e => e[0] === 'message').length !== 2)
    throw new Error('missing event or reconnect ID');
  console.log(JSON.stringify([requests, events]));
} finally {
  source.close();
  await new Promise(resolve => server.close(resolve));
}
console.log('closed', source.readyState);
