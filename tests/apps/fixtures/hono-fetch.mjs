// No HTTP adapter or sockets participate in this test.
import app from './hono-app.mjs';

for (const [path, init] of [
  ['/scale/6?by=7'],
  ['/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '分割', tags: ['a', 'b', 'c'] }),
  }],
  ['/missing'],
]) {
  const res = await app.fetch(new Request('http://127.0.0.1' + path, init));
  console.log(JSON.stringify([res.status, await res.text()]));
}
