'use strict'
const { DNSException } = require('internal/errors')
const { getSystemErrorMap } = require('node:util')
const { internalBinding } = require('internal/test/binding')
const errors = new Map(Array.from(getSystemErrorMap(), ([n, [name]]) => [name, n]))
const cares = internalBinding('cares_wrap')
cares.getaddrinfo = () => errors.get('EAI_MEMORY')
cares.getnameinfo = () => errors.get('ENOENT')
const dns = require('node:dns')

function inspect(err) {
  console.log(err instanceof DNSException, err instanceof Error, err.constructor === Error,
    JSON.stringify([err.name, err.code, err.errno, err.syscall, err.hostname, err.message,
      Object.keys(err), err.toString()]))
}

// Numeric libuv statuses carry an errno. String resolver errors do not.
const numbers = ['EAI_MEMORY', 'EAI_NONAME', 'EAI_NODATA', 'ENOENT', 'ENOMEM'].map(name => errors.get(name))
for (const code of [...numbers, 'ENODATA', 'ECANCELLED', 'ESERVFAIL', { code: 'ERR_ACCESS_DENIED' }]) {
  for (const host of [undefined, 'localhost']) inspect(new DNSException(code, 'lookup', host))
}

async function run() {
  for (const [method, args] of [['lookup', ['localhost']], ['lookupService', ['127.0.0.1', 443]]]) {
    await new Promise(resolve => {
      try { dns[method](...args, err => { inspect(err); resolve() }) }
      catch (err) { inspect(err); resolve() }
    })
    try { await dns.promises[method](...args) }
    catch (err) { inspect(err) }
  }
  for (const api of [dns, dns.promises]) {
    const resolver = new api.Resolver()
    resolver.setServers(['127.0.0.1'])
    try {
      if (api === dns) resolver.reverse('invalid', () => {})
      else await resolver.reverse('invalid')
    } catch (err) { inspect(err) }
  }
}
let done = false
run().then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
