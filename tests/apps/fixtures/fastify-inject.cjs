'use strict';
const app = require('./fastify-app.cjs');
async function main() {
  try {
    for (const options of [
      { method: 'GET', url: '/scale/6?by=7' },
      { method: 'POST', url: '/messages', payload: { text: '分割', tags: ['a', 'b', 'c'] } },
      { method: 'GET', url: '/missing' },
    ]) {
      const result = await app.inject(options);
      console.log(JSON.stringify([result.statusCode, result.body]));
    }
  } finally {
    await app.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
