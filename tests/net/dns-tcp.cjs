const { Resolver } = require('node:dns/promises')
const resolver = new Resolver({ timeout: 2000, tries: 1 })
const ipv6 = process.argv[2] === 'ipv6'
const host = ipv6 ? '::1' : '127.0.0.1'
resolver.setLocalAddress(host)
resolver.setServers([(ipv6 ? '[::1]:' : '127.0.0.1:') + process.argv.at(-1)])
resolver.resolve4('fallback.dns.test', { ttl: true }).then(records => {
  console.log('fallback', JSON.stringify(records))
}, err => {
  console.error(err.code, err.syscall)
  process.exitCode = 1
})
