import { Hono } from 'hono';
import { gzipSync } from 'node:zlib';

const app = new Hono();
app.post('/form', async c => {
  const fields = await c.req.parseBody({ all: true });
  const file = fields.upload;
  const input = [...new Uint8Array(await file.arrayBuffer())];
  return c.json([fields.topic, file.name, file.type, input], 201);
});
app.post('/stream', async c => {
  const body = new Uint8Array(await c.req.arrayBuffer());
  return c.json([body.length, body[0], body[65536], body.at(-1)]);
});
app.get('/packed', c => {
  const data = gzipSync('圧縮ストリーム'.repeat(256));
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(data.subarray(0, 3));
      controller.enqueue(data.subarray(3));
      controller.close();
    },
  });
  return c.body(body, 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Encoding': 'gzip' });
});
app.get('/redirect', c => c.redirect('/packed', 302));
export default app;
