import { serve } from '@hono/node-server';
import app from './hono-app.mjs';

app.get('/stop', c => {
  c.env.outgoing.once('finish', () => server.close(() => console.log('closed')));
  return c.text('closing');
});
const server = serve(
  { fetch: app.fetch, hostname: '127.0.0.1', port: 0 },
  info => console.log('LISTEN', info.port),
);
