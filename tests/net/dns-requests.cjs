'use strict'
const { asyncWrapProviders, createHook, executionAsyncResource, AsyncLocalStorage } = require('node:async_hooks')
const { PerformanceObserver } = require('node:perf_hooks')

module.exports = async function exercise(callbacks, promises) {
  const contexts = new AsyncLocalStorage()
  const timings = []
  const observer = new PerformanceObserver(items => timings.push(...items.getEntriesByType('dns')))
  observer.observe({ type: 'dns' })
  const resources = new Map()
  const hook = createHook({
    init(id, type, trigger, owner) {
      if (type === 'QUERYWRAP') resources.set(id, {
        owner, calls: [], valid: owner.getAsyncId?.() === id && owner.getProviderType?.() === asyncWrapProviders[type],
      })
    },
    before(id) { resources.get(id)?.calls.push('before') },
    after(id) { resources.get(id)?.calls.push('after') },
    destroy(id) { resources.get(id)?.calls.push('destroy') },
  }).enable()
  const describe = req => console.log(
    req.constructor.name, Object.keys(req).join(','), req.bindingName, req.hostname, req.ttl,
    process._getActiveRequests().includes(req))
  const run = (label, start, cancel = false) => new Promise((resolve, reject) => {
    const req = contexts.run(label, () => start(function (err, result) {
      if ((!cancel && err) || (cancel && err?.code !== 'ECANCELLED')) {
        return reject(err || new Error('expected cancellation'))
      }
      console.log(label, this === req, executionAsyncResource() === req, contexts.getStore(),
        err?.code || JSON.stringify(result))
      resolve()
    }))
    describe(req)
    // Observe the completion boundary before the callback shapes the
    // result. Address replies carry TTLs even when the caller omits ttl.
    const original = req.oncomplete
    req.oncomplete = function (...args) {
      console.log('completion', label, this === req, args.length, JSON.stringify(args))
      return original.apply(this, args)
    }
    if (cancel) contexts.run('other', () => callbacks.cancel())
  })
  try {
    await run('resolve', cb => callbacks.resolve('dns.test', 'A', cb))
    await run('ttl', cb => callbacks.resolve6('dns.test', { ttl: true }, cb))
    await run('reverse', cb => callbacks.reverse('192.0.2.7', cb))
    await run('cancel', cb => callbacks.resolveTxt('cancel.dns.test', cb), true)
    const query = promises.resolve4('dns.test', { ttl: true })
    describe([...resources.values()].at(-1).owner)
    console.log('promise', JSON.stringify(await query))
    for (let i = 0; i < 2; i++) await new Promise(resolve => setImmediate(resolve))
    for (const { calls, valid } of resources.values()) console.log('resource', valid, calls.join(','))
    if (resources.size !== 5) throw new Error('unexpected number of DNS requests')
    if (timings.length !== 4) throw new Error('expected timing entries only for successful queries')
    for (const entry of timings) {
      if (!(entry.duration >= 0)) throw new Error('invalid DNS timing')
      console.log(entry.name, JSON.stringify(entry.detail))
    }
  } finally { hook.disable(); observer.disconnect() }
}
