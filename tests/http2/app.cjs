'use strict';

const http2 = require('node:http2');

async function main() {
  const [name, mode] = process.argv.slice(2);
  const memory = mode === 'memory';
  let server, fastify;
  const close = () => {
    if (memory) return;
    if (fastify) fastify.close().then(() => console.log('CLOSED'));
    else server.close(() => console.log('CLOSED'));
  };
  if (name === 'hono') {
    const { createAdaptorServer } = await import('@hono/node-server');
    const { default: app } = await import('./hono-app.mjs');
    app.get('/stop', c => {
      c.env.outgoing.once('finish', close);
      return c.text('closing');
    });
    server = createAdaptorServer({ fetch: app.fetch, createServer: http2.createServer });
  } else if (name === 'fastify') {
    fastify = require('fastify')({ http2: true });
    fastify.get('/scale/:value', async req => ({ result: +req.params.value * +req.query.by }));
    fastify.post('/messages', async (req, reply) => {
      reply.code(201);
      return { text: req.body.text, length: req.body.tags.length };
    });
    fastify.get('/stop', async (req, reply) => {
      reply.raw.once('finish', close);
      return 'closing';
    });
    await fastify.ready();
    server = fastify.server;
  } else throw new Error('Unknown application');

  if (memory) {
    const [a, b] = require('./duplex.cjs')();
    server.emit('connection', a);
    await require('./app-client.cjs')('http://127.0.0.1', { createConnection: () => b });
    if (fastify) await fastify.close();
    console.log('APPLICATION_DONE');
  } else {
    server.on('error', err => { console.error('LISTEN_ERROR ' + err.code); process.exitCode = 1; });
    if (fastify) {
      await fastify.listen({ host: '127.0.0.1', port: 0 });
      console.log('LISTEN', server.address().port);
    } else server.listen(0, '127.0.0.1', () => console.log('LISTEN', server.address().port));
  }
}

main().catch(err => {
  console.error(err.stack || err);
  process.exitCode = 1;
});
