'use strict'
const dns = require('node:dns')
const { PerformanceObserver, performance } = require('node:perf_hooks')
const records = []
const observer = new PerformanceObserver(items => records.push(...items.getEntriesByType('dns')))
const immediate = () => new Promise(resolve => setImmediate(resolve))
let complete = false

async function run() {
  observer.observe({ type: 'dns' })
  // Literal addresses never submit a getaddrinfo request.
  await dns.promises.lookup('127.0.0.1')
  await new Promise((resolve, reject) => dns.lookup('localhost', 4, err => err ? reject(err) : resolve()))
  await dns.promises.lookup('localhost', { all: true, family: 4, hints: dns.ADDRCONFIG, order: 'ipv6first' })
  await new Promise((resolve, reject) => dns.lookupService('127.0.0.1', '443', err => err ? reject(err) : resolve()))
  await dns.promises.lookupService('127.0.0.1', 443)
  await immediate()
  await immediate()
  observer.disconnect()
  await dns.promises.lookup('localhost', 4)
  await immediate()
  if (records.length !== 4 || performance.getEntriesByType('dns').length !== 0) {
    throw new Error('unexpected DNS performance entries')
  }
  for (const entry of records) {
    if (!(entry.duration >= 0) || !(entry.startTime >= 0)) throw new Error('invalid DNS timing')
    console.log(entry.constructor.name, entry.name, entry.entryType,
      Object.keys(entry.toJSON()).join(','), JSON.stringify(entry.detail))
  }
  complete = true
}
run().catch(err => { console.error(err.code || err.message); process.exitCode = 1 })
process.once('exit', () => { if (!complete) process.exitCode = 1 })
