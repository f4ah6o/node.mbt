// A private DNS zone served by a real loopback UDP socket. Only the synthetic
// resolver below receives queries. Addresses inside RDATA are never dialled.
const dns = require('node:dns')
const { Resolver } = require('node:dns/promises')
const ipv6 = process.argv[2] === 'ipv6'
const loopback = ipv6 ? '::1' : '127.0.0.1'
const udp = require('node:dgram').createSocket(ipv6 ? 'udp6' : 'udp4')
const bytes = values => Buffer.from(values)
const join = (...values) => Buffer.concat(values)
function word(n) {
  const out = Buffer.alloc(2)
  out.writeUInt16BE(n)
  return out
}
function number(n) {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(n)
  return out
}
const label = value => join(bytes([Buffer.byteLength(value)]), Buffer.from(value))
const name = value => join(...value.split('.').map(label), bytes([0]))
const owner = bytes([192,12])
const values = new Map([
  [1, bytes([192,0,2,7])],
  [2, name('ns.dns.test')],
  [5, name('target.dns.test')],
  [6, join(name('ns.dns.test'), name('hostmaster.dns.test'), ...[1000,300,120,3600,60].map(number))],
  [12, name('reverse.dns.test')],
  [15, join(word(10), name('mx.dns.test'))],
  [16, join(label('a=b'), label('xyz'))],
  [28, Buffer.from('20010db8000000000000000000000007', 'hex')],
  [33, join(word(5), word(3), word(9999), name('service.dns.test'))],
  [35, join(word(10), word(1), label('s'), label('SIP+D2T'), label(''), name('service.dns.test'))],
  [52, join(bytes([3,1,1]), Buffer.alloc(32, 42))],
  [257, join(bytes([0]), label('issue'), Buffer.from('ca.dns.test'))],
])
function record(type, who = owner, ttl = 45, body = values.get(type)) {
  if (!body) throw new Error('unexpected DNS question type ' + type)
  return join(who, word(type), word(1), number(ttl), word(body.length), body)
}
let answered = 0
const international = []
udp.on('message', (request, peer) => {
  let off = 12
  const labels = []
  while (request[off]) {
    const size = request[off++]
    labels.push(request.subarray(off, off + size).toString())
    off += size
  }
  const host = labels.join('.').toLowerCase()
  if (host.includes('xn--')) international.push(host)
  const type = request.readUInt16BE(++off)
  const question = request.subarray(12, off + 4)
  let status = 0, records = []
  if (host === 'cancel.dns.test' || host === 'timeout.dns.test') return
  if (host === 'absent.dns.test') status = 3
  else if (host === 'empty.dns.test') records = []
  else if (host === 'many.dns.test') {
    records = Array.from({ length: 257 }, (_, i) =>
      record(1, owner, 60 + i, bytes(i === 256 ? [198, 51, 100, 1] : [192, 0, 2, i])))
  }
  else if (host === 'alias.dns.test') records = [record(5), record(1, name('target.dns.test'))]
  else if (host === 'chain.dns.test') {
    records = [
      record(5, owner, 25), record(5, name('target.dns.test'), 15, name('final.dns.test')),
      record(type, name('final.dns.test'), 45), record(type, name('final.dns.test'), 10),
    ]
  } else if (host === 'mixed.dns.test') {
    // The ANY surface groups results by type, regardless of wire order.
    records = [257, 16, 15, 28, 6, 2, 1, 33, 12, 35].map(t => record(t))
  }
  else if (type === 255) records = [record(1), record(16)]
  else records = [record(type)]
  const response = join(request.subarray(0, 2), word(0x8180 | status), word(1),
    word(records.length), word(0), word(0), question, ...records)
  udp.send(response, peer.port, peer.address)
  answered++
})
async function run() {
  const settings = { tries: 1, timeout: 500 }
  const endpoints = [(ipv6 ? '[::1]:' : '127.0.0.1:') + udp.address().port]
  const resolver = new Resolver(settings)
  resolver.setServers(endpoints)
  resolver.setLocalAddress(loopback)
  const ordinary = new dns.Resolver(settings)
  ordinary.setServers(endpoints)
  if (process.argv[2] === 'requests') return require('./dns-requests.cjs')(ordinary, resolver)
  const direct = await new Promise((resolve, reject) => {
    ordinary.resolve('dns.test', (err, addresses) => err ? reject(err) : resolve(addresses))
  })
  console.log('callback', JSON.stringify(direct))
  // Only the synthetic loopback resolver sees these UTS #46 names.
  for (const domain of ['例え.dns.test', 'faß。dns.test', 'e\u0301.dns.test']) {
    console.log('idn', JSON.stringify(await resolver.resolve4(domain)))
  }
  console.log('questions', international.join(','))
  for (const type of ['A','AAAA','NS','CNAME','MX','TXT','PTR','SOA','SRV','NAPTR','CAA','TLSA','ANY']) {
    const addresses = await resolver.resolve('dns.test', type)
    if (type === 'TLSA') for (const record of addresses) {
      console.log('TLSA data', Object.prototype.toString.call(record.data))
      record.data = Buffer.from(record.data).toString('hex')
    }
    console.log(type, JSON.stringify(addresses))
  }
  console.log('alias', JSON.stringify(await resolver.resolve4('alias.dns.test', { ttl: true })))
  const waiting = resolver.resolveAny('mixed.dns.test')
  try { resolver.setServers(endpoints); console.log('unexpected resolver reconfiguration') }
  catch (err) { console.log('pending', err.code) }
  console.log('mixed', JSON.stringify(await waiting))
  const many = await resolver.resolveAny('many.dns.test')
  if (many.length !== 257) throw new Error('incomplete record set')
  for (const [i, item] of many.entries()) {
    const address = i === 256 ? '198.51.100.1' : '192.0.2.' + i
    if (item.ttl !== 60 + i || item.address !== address) {
      throw new Error('address or ttl mismatch at ' + i)
    }
  }
  console.log('many', many.length, many.at(-1).ttl)
  console.log('chain4', JSON.stringify(await resolver.resolve4('chain.dns.test', { ttl: true })))
  console.log('chain6', JSON.stringify(await resolver.resolve6('chain.dns.test', { ttl: true })))
  console.log('ttl', JSON.stringify(await resolver.resolve6('dns.test', { ttl: true })))
  console.log('reverse', JSON.stringify(await resolver.reverse('192.0.2.7')))
  console.log('reverse6', JSON.stringify(await resolver.reverse('2001:db8::7')))
  for (const domain of ['absent.dns.test','empty.dns.test','timeout.dns.test','cancel.dns.test']) {
    try {
      const request = resolver.resolve4(domain)
      if (domain.startsWith('cancel')) resolver.cancel()
      await request
      throw new Error('unexpected resolution for ' + domain)
    } catch (err) {
      if (!err.code) throw err
      console.log('error', err.code, err.errno, err.syscall, err.hostname)
    }
  }
  console.log('answers', answered)
}
udp.bind(0, loopback, () => {
  run().catch(err => { console.error(err); process.exitCode = 1 }).finally(() => udp.close())
})
