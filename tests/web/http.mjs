import { createServer } from 'node:http';
import { once } from 'node:events';

const server = createServer(async (req, res) => {
  if (req.url === '/redirect') {
    res.writeHead(303, { location: '/echo?redirect=1' });
    res.end();
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': ['a=1', 'b=2'] });
  res.write(JSON.stringify([req.url, req.method, Buffer.concat(chunks).toString()]));
  res.end('\n');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const url = 'http://127.0.0.1:' + server.address().port;
  for (const [path, init] of [
    ['/echo', { method: 'POST', body: 'sample' }],
    ['/stream', { method: 'POST', duplex: 'half', body: new ReadableStream({
      start(controller) {
        for (const chunk of ['one', 'two', '三']) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    }) }],
    ['/redirect', { method: 'POST', body: 'discarded' }],
    ['/redirect', { redirect: 'manual' }],
  ]) {
    const response = await fetch(url + path, init);
    console.log(JSON.stringify([response.status, response.redirected,
      response.url.slice(url.length), response.headers.getSetCookie(), await response.text()]));
  }
  try { await fetch(url + '/redirect', { redirect: 'error' }); }
  catch (error) { console.log(error.name); }
} finally {
  await new Promise(resolve => server.close(resolve));
}
