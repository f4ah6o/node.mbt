'use strict'
const { asyncWrapProviders, createHook, executionAsyncId, executionAsyncResource } = require('node:async_hooks')
const dns = require('node:dns')
const types = ['GetAddrInfoReqWrap', 'GetNameInfoReqWrap']
const requests = () => process._getActiveRequests().filter(req => types.includes(req.constructor.name))
const resources = () => process.getActiveResourcesInfo().filter(name => types.includes(name))
const immediate = () => new Promise(resolve => setImmediate(resolve))
const operations = []
const hook = createHook({
  init(id, type, trigger, owner) {
    if (type === 'GETADDRINFOREQWRAP' || type === 'GETNAMEINFOREQWRAP') {
      operations.push([type, owner.getAsyncId?.() === id, owner.getProviderType?.() === asyncWrapProviders[type]])
    }
  },
})

function snapshot(label, req) {
  console.log(label, requests().includes(req), resources().join(','), req.constructor.name,
    Object.keys(req).join(','), req.family, req.hostname, req.port)
}
function callbackRequest(start) {
  return new Promise((resolve, reject) => {
    const req = start(function (err) {
      if (err) return reject(err)
      console.log('callback', this === req, executionAsyncResource() === req, req.getAsyncId?.() === executionAsyncId())
      snapshot('callback', req)
      process.nextTick(() => queueMicrotask(() => {
        snapshot('tick', req)
        resolve()
      }))
    })
    snapshot('pending', req)
  })
}
async function check() {
  hook.enable()
  const literal = dns.lookup('127.0.0.1', () => {})
  snapshot('literal', literal)
  for (const start of [cb => dns.lookup('localhost', { all: true }, cb),
    cb => dns.lookupService('127.0.0.1', '443', cb)]) {
    await callbackRequest(start)
    await immediate()
    console.log('released', requests().length, resources().length)
  }
  for (const start of [() => dns.promises.lookup('localhost', { family: 4 }),
    () => dns.promises.lookupService('127.0.0.1', 443)]) {
    const promise = start()
    const [req] = requests()
    snapshot('pending-promise', req)
    await promise
    snapshot('resolved', req)
    await immediate()
    console.log('released', requests().length, resources().length)
  }
  hook.disable()
  console.log('providers', JSON.stringify(operations))
  if (operations.length !== 4) throw new Error('lookup request count mismatch')
}
check().catch(err => { console.error(err.code || err.message); process.exitCode = 1 })
