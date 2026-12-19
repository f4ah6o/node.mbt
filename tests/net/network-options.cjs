'use strict'
const dns = require('node:dns')
const net = require('node:net')
const { Worker, isMainThread, parentPort } = require('node:worker_threads')
function snapshot() {
  return [
    dns.getDefaultResultOrder(), dns.promises.getDefaultResultOrder(),
    net.getDefaultAutoSelectFamily(), net.getDefaultAutoSelectFamilyAttemptTimeout(),
    process.execArgv,
  ]
}
function child(options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, options)
    let reply
    worker.once('message', data => { reply = data })
    worker.once('error', reject)
    worker.once('exit', code => {
      if (code || !reply) reject(new Error('worker did not send its network settings'))
      else resolve(reply)
    })
  })
}
function observeSelection() {
  return new Promise((resolve, reject) => {
    // End in the lookup callback so the observed flags are the ones used
    // by a real Socket.connect() request, without opening a client socket.
    const marker = Object.assign(new Error('lookup complete'), { code: 'ENOTFOUND' })
    const socket = net.createConnection({
      host: 'localhost', port: 0,
      lookup(host, options, done) {
        console.log('selection', host, !!options.all, options.hints === dns.ADDRCONFIG)
        process.nextTick(done, marker)
      },
    })
    let rejected = false
    socket.once('error', err => { if (err !== marker) reject(err); rejected = true })
    socket.once('close', () => rejected ? resolve() : reject(new Error('missing lookup error')))
  })
}
async function main() {
  console.log('startup', JSON.stringify(snapshot()))
  const flags = ['--dns-result-order', '--network-family-autoselection',
    '--no-network-family-autoselection', '--enable-network-family-autoselection',
    '--network-family-autoselection-attempt-timeout']
  console.log('allowed', flags.map(name => process.allowedNodeEnvironmentFlags.has(name)).join(','))
  const result = await dns.promises.lookup('localhost', { all: true })
  console.log('lookup', result.map(item => item.family).join(','))
  await observeSelection()
  dns.setDefaultResultOrder('ipv4first')
  net.setDefaultAutoSelectFamily(true)
  net.setDefaultAutoSelectFamilyAttemptTimeout(3)
  console.log('changed', JSON.stringify(snapshot()))
  if (process.argv[2] === 'worker') {
    for (const options of [undefined, { execArgv: [] }, { execArgv: [
      '--network-family-autoselection', '--dns-result-order=verbatim',
      '--network-family-autoselection-attempt-timeout=30',
    ] }]) console.log('worker', JSON.stringify(await child(options)))
  }
}
if (isMainThread) {
  let finished = false
  main().then(() => { finished = true }, err => console.error(err.code || err.message))
  process.on('exit', () => { if (!finished) process.exitCode = 1 })
} else parentPort.postMessage(snapshot())
