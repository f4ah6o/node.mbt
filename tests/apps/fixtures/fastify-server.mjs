import app from './fastify-app.cjs';
app.get('/stop', async (_req, reply) => {
  reply.raw.once('finish', () => app.close().then(() => console.log('closed')));
  return 'closing';
});
await app.listen({ host: '127.0.0.1', port: 0 });
console.log('LISTEN', app.server.address().port);
