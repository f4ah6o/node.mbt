'use strict';
const fastify = require('fastify');
const app = fastify();
app.get('/scale/:value', {
  schema: {
    params: { type: 'object', properties: { value: { type: 'integer' } } },
    querystring: { type: 'object', properties: { by: { type: 'integer' } }, required: ['by'] },
    response: { 200: { type: 'object', properties: { result: { type: 'integer' } } } },
  },
}, async req => ({ result: req.params.value * req.query.by }));
app.post('/messages', {
  schema: {
    body: {
      type: 'object',
      properties: { text: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
      required: ['text', 'tags'],
    },
  },
}, async (req, reply) => {
  reply.code(201);
  return { text: req.body.text, length: req.body.tags.length };
});
module.exports = app;
