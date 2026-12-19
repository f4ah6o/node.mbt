import app from './fastify-app.cjs';
try {
  const result = await app.inject({ method: 'POST', url: '/messages', payload: { text: 'invalid' } });
  console.log(JSON.stringify([result.statusCode, result.json()]));
} finally {
  await app.close();
}
