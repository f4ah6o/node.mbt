'use strict'
const pair = require('./duplex.cjs')
async function run() {
  const server = await require('./server.cjs')(false)
  const drained = new Promise(resolve => server.once('drained', resolve))
  const client = require('./client.cjs')(443, () => {
    const [a, b] = pair()
    server.emit('connection', a)
    return b
  })
  const [counts] = await Promise.all([drained, client])
  console.log('handled', ...counts)
  console.log('APPLICATION_DONE')
}
run().catch(() => { console.error('memory failed'); process.exitCode = 1 })
