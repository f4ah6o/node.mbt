import { Hono } from 'hono';

const app = new Hono();
app.get('/scale/:value', c => c.json({
  result: Number(c.req.param('value')) * Number(c.req.query('by')),
}));
app.post('/messages', async c => {
  const body = await c.req.json();
  return c.json({ text: body.text, length: body.tags.length }, 201);
});
export default app;
