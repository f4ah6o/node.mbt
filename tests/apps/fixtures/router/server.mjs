import { createServer } from 'node:http';
import express from 'express';
import { createRequestHandler } from '@react-router/express';
import { build } from './application.mjs';
const app = express();
const server = createServer(app);
app.get('/stop', (_req, res) => {
  res.once('finish', () => server.close(() => console.log('closed')));
  res.send('closing');
});
app.use(createRequestHandler({ build, mode: 'test' }));
if (process.argv[2] === 'wire') {
  const { default: exercise } = await import('../wire.cjs');
  await exercise(server);
} else {
  server.listen(0, '127.0.0.1', () => console.log('LISTEN', server.address().port));
}
