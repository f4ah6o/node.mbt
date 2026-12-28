'use strict'
const { internalBinding } = require('internal/test/binding')
const { getSystemErrorMap } = require('node:util')
const { setImmediate: turn } = require('node:timers/promises')
const errors = new Map(Array.from(getSystemErrorMap(), ([n, [name]]) => [name, n]))
const cares = internalBinding('cares_wrap')
let mode, events

function describe(err) {
  return err && [err.name, err.code, err.errno, err.message, err.hostname, err.syscall,
    Object.keys(err), Object.prototype.propertyIsEnumerable.call(err, 'message')]
}

// Both APIs share the binding, but the promise module keeps its original
// methods. A synthetic completion never calls the system resolver.
function install(generation) {
  for (const name of ['getaddrinfo', 'getnameinfo']) {
    cares[name] = function(req, ...args) {
      events.push(['call', generation, name, this === cares, this === undefined,
        req.constructor.name, Object.keys(req), req.oncomplete.name, args])
      if (mode === 'return') return errors.get('ENOENT')
      for (const key of ['resolve', 'reject']) {
        const fn = req[key]
        if (fn) req[key] = result => { events.push(key); fn(result) }
      }
      function complete() {
        if (mode === 'error') req.oncomplete(errors.get('EAI_NONAME'))
        else if (mode === 'memory') req.oncomplete(errors.get('ENOMEM'))
        else if (name === 'getnameinfo') req.oncomplete(null, 'localhost', 'https')
        else req.oncomplete(null, mode === 'empty' ? [] : ['::1', '127.0.0.1'])
      }
      if (mode === 'later') setImmediate(complete)
      else complete()
      return 0
    }
  }
}
install(1)
const dns = require('node:dns')
const promises = dns.promises
install(2)

async function check(method, ...values) {
  events = []
  try {
    const req = dns[method](...values, function(err, a, b) {
      events.push(['callback', this?.constructor?.name, describe(err), a, b])
    })
    events.push(['requested', req.constructor.name])
  } catch (err) { events.push(['throw', describe(err)]) }
  let returned = false
  try {
    const job = promises[method](...values)
    returned = true
    const result = await job
    events.push(['promise', result])
  } catch (err) { events.push(['reject', returned, describe(err)]) }
  await turn()
  console.log(mode, method, JSON.stringify(events))
}

async function run() {
  console.log('orders', cares.DNS_ORDER_VERBATIM, cares.DNS_ORDER_IPV4_FIRST, cares.DNS_ORDER_IPV6_FIRST,
    cares.AI_ADDRCONFIG === dns.ADDRCONFIG, cares.AI_V4MAPPED === dns.V4MAPPED, cares.AI_ALL === dns.ALL)
  for (mode of ['ok', 'empty', 'later', 'return', 'error', 'memory']) {
    await check('lookup', 'localhost', { all: true, family: 6, order: 'ipv4first' })
    await check('lookup', 'localhost', { order: 'ipv6first' })
    await check('lookupService', '127.0.0.1', '443')
  }
}
let done = false
run().then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
