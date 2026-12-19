'use strict'
const pair = require('./duplex.cjs')
async function run() {
  const { server, fastify } = await require('./server.cjs')(false)
  await require('./client.cjs')(443, () => {
    const [a, b] = pair()
    server.emit('connection', a)
    return b
  })
  if (fastify) await fastify.close()
  console.log('APPLICATION_DONE')
}
run().catch(err => {
  console.error('memory', err.code || err.message)
  process.exitCode = 1
})
