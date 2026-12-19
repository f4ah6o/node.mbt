const dns = require('node:dns')
const promises = require('node:dns/promises')
let sync = true
const done = new Promise((resolve, reject) => {
  dns.lookup('127.0.0.1', 6, (err, address, family) => {
    if (err) reject(err)
    else resolve({ address, family, sync })
  })
})
sync = false
dns.setDefaultResultOrder('ipv4first')
console.log(dns.getDefaultResultOrder(), promises.getDefaultResultOrder())
try { promises.lookup('localhost', { family: 'IPv4' }) }
catch (err) { console.log('invalid promise family', err.code) }
const ipv4 = new Promise((resolve, reject) => {
  dns.lookup('localhost', { family: 'IPv4' }, (err, address, family) =>
    err ? reject(err) : resolve({ address, family }))
})
const service = new Promise((resolve, reject) => {
  dns.lookupService('127.0.0.1', 80, (err, hostname, service) => {
    if (err) reject(err)
    else resolve({ hostname, service })
  })
})
Promise.all([
  done, service, promises.lookup('::1', { all: true }),
  ipv4, promises.lookup('localhost', { family: 4 }),
  promises.lookup('localhost', { all: true, order: 'ipv6first' }),
  promises.lookup('localhost', { all: true, hints: dns.ADDRCONFIG }),
  promises.lookupService('127.0.0.1', 443),
]).then(list => console.log(JSON.stringify(list)), err => {
  console.error(err.code, err.syscall)
  process.exitCode = 1
})
