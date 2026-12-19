'use strict'
const dns = require('node:dns')
const promises = require('node:dns/promises')
const { promisify } = require('node:util')
const host = '127.0.0.1'
const noop = () => {}

function report(label, err) {
  console.log(label, err.name, err.code, err.message)
}
function sync(label, fn) {
  try { fn(); throw new Error('expected argument error in ' + label) }
  catch (err) { if (!err.code) throw err; report(label, err) }
}

async function run() {
  for (const options of [
    '6', false, 5, { family: '6' }, { family: 4.5 }, { hints: '6' },
    { hints: -1 }, { hints: 1, family: 3 }, { all: 'yes' },
    { verbatim: 1 }, { order: 'first' }, { order: 'bad', verbatim: 1 },
  ]) {
    sync('lookup', () => dns.lookup(host, options, noop))
    sync('promises', () => promises.lookup(host, options))
  }
  sync('order', () => dns.setDefaultResultOrder('first'))
  sync('callback', () => dns.lookup(host, 'not-callback'))
  sync('callback', () => dns.lookup(host, {}, false))
  for (const value of [42, host + '\0.localhost']) {
    sync('hostname', () => dns.lookup(value, noop))
    sync('hostname', () => promises.lookup(value))
  }
  for (const value of ['', null, false, undefined]) {
    sync('empty', () => dns.lookup(value, noop))
    const pending = promises.lookup(value)
    try { await pending; throw new Error('empty hostname accepted') }
    catch (err) { if (!err.code) throw err; report('rejected', err) }
  }
  sync('missing', () => dns.lookupService(host, 80))
  sync('missing', () => promises.lookupService(host))
  for (const [address, port] of [['localhost', 80], [{}, 80], ['::1', {}], [host, -1], [host, 65536]]) {
    sync('service', () => dns.lookupService(address, port, noop))
    sync('service', () => promises.lookupService(address, port))
  }

  const wrapped = promisify(dns.lookup)
  console.log('wrapped', wrapped === promises.lookup, dns.lookup[promisify.custom] === undefined)
  for (const options of [{ family: 'IPv4' }, { family: 'IPv6', all: true }]) {
    sync('family', () => promises.lookup(host, options))
    console.log('callback family', JSON.stringify(await wrapped(host, options)))
  }
  console.log('service', JSON.stringify(await promisify(dns.lookupService)(host, '443')))
  for (const hints of [0, NaN, 0.9, 2 ** 32 + dns.ADDRCONFIG]) {
    console.log('coercion', JSON.stringify(await promises.lookup(host, { hints })))
  }
  const order = []
  const result = promises.lookup('::1', { family: 4 }).then(value => order.push(value.address))
  queueMicrotask(() => order.push('microtask'))
  dns.lookup(host, () => order.push('callback'))
  await result
  await new Promise(resolve => setImmediate(resolve))
  console.log('completion', order.join(','))
}
run().catch(err => { console.error(err.code || err.message); process.exitCode = 1 })
