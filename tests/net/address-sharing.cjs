'use strict'
const { SocketAddress, BlockList } = require('node:net')
const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads')
const { once } = require('node:events')

function check(address, list) {
  if (!SocketAddress.isSocketAddress(address) || !BlockList.isBlockList(list) ||
      address.address !== '::1' || address.port !== 0 || address.flowlabel !== 7 ||
      !list.check('127.0.0.1')) throw new Error('missing address or rule')
}
if (!isMainThread) {
  const { address, list, ordinal } = workerData
  check(address, list)
  parentPort.once('message', () => {
    if (ordinal === 0) list.addAddress(address)
    else list.addRange('127.0.0.2', '127.0.0.9')
    parentPort.postMessage({ address, list, copy: list })
    parentPort.close()
  })
  parentPort.postMessage('ready')
} else {
  let complete = false
  async function run() {
    const address = new SocketAddress({ family: 'ipv6', address: '::1', flowlabel: 7 })
    const list = new BlockList()
    list.addAddress('127.0.0.1')
    const local = structuredClone({ address, list, copy: list })
    check(local.address, local.list)
    if (local.list === list || local.copy !== local.list || local.address === address) {
      throw new Error('incorrect clone identity')
    }
    local.copy.addCIDR('::ffff:127.0.0.10/128')
    if (!list.check('127.0.0.10')) throw new Error('local clone has independent rules')
    const workers = [0, 1].map(ordinal => new Worker(__filename, { workerData: { address, list, ordinal } }))
    const exits = workers.map(worker => once(worker, 'exit'))
    const ready = await Promise.all(workers.map(worker => once(worker, 'message')))
    if (!ready.every(([tag]) => tag === 'ready')) throw new Error('worker failed to start')
    const pending = workers.map(worker => once(worker, 'message'))
    for (const worker of workers) worker.postMessage('update')
    const replies = await Promise.all(pending)
    if (!(await Promise.all(exits)).every(([code]) => code === 0)) throw new Error('worker failed')
    for (const [{ address: other, list: shared, copy }] of replies) {
      check(other, shared)
      if (shared === list || shared !== copy || shared.size !== 4 ||
          !shared.check(other) || !shared.check('127.0.0.8')) throw new Error('lost shared update')
    }
    console.log('updated', list.size, list.check(address), local.list.check('127.0.0.2'))
    replies[0][0].list.clear()
    console.log('cleared', list.size, local.list.size, replies[1][0].list.size)
    if (list.size || local.list.size || replies[1][0].list.size) throw new Error('stale shared rules')
    complete = true
  }
  run().catch(err => { console.error(err.code || err.name, err.message); process.exitCode = 1 })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
