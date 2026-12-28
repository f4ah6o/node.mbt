'use strict'
const net = require('node:net')
const { SocketAddress } = net
function inspect(source, create) {
  try {
    const value = create()
    console.log(source, JSON.stringify(value), Object.is(value?.port, -0), Object.is(value?.flowlabel, -0))
  } catch (error) {
    console.log(source, error.name, error.code, error.message)
  }
}

for (const options of [
  null, 1, false, [], {}, { family: 'IPv4' }, { family: 'IPV4', address: '127.0.0.1' },
  { family: 'IPv6' }, { family: null }, { family: 4 }, { family: {} }, { family: 'inet' },
  { address: null }, { address: [] }, { address: 'localhost' }, { address: '::1' },
  { family: 'ipv6', address: '127.0.0.1' }, { family: 'ipv6', address: 'fe80::1%lo' },
  ...[null, false, [], '0x50', -1, -0, '-0', 65536, 3.45].map(port => ({ port })),
  ...[null, '0', -1, 3.5, NaN, 4294967296, 100].map(flowlabel => ({ flowlabel })),
  { family: 'ipv6', flowlabel: -0 }, { family: 'ipv6', flowlabel: 1048575 },
  { address: 'bad', port: 65536, flowlabel: -1 },
]) {
  inspect('new', () => new SocketAddress(options))
}
for (const input of [
  false, null, 1, [], '127.0.0.1 ', ' 127.0.0.1', '127.0.0.1\n', '[::1]:443 ', '::1',
  '127.1:80', '[2001:db8::1]:80', '192.168.257:1', '0x.0x.0', '[1:0::]', '127.0.0.1:90/path',
]) {
  inspect('parse', () => SocketAddress.parse(input))
}

for (const method of ['isIP', 'isIPv4', 'isIPv6']) {
  for (const make of [
    calls => ({
      valueOf() { calls.push('number'); return '127.0.0.1' },
      toString() { calls.push('string'); return '::1' },
    }),
    calls => ({
      valueOf() { calls.push('number'); return '127.0.0.1' },
      toString() { calls.push('string'); return {} },
    }),
    calls => ({ [Symbol.toPrimitive](hint) { calls.push(hint); return hint === 'string' ? '::1' : '127.0.0.1' } }),
    calls => ({ toString() { calls.push('string'); return calls.length === 1 ? 'bad' : '::1' } }),
    () => Symbol('address'), () => Object.create(null), () => Object(Symbol('address')),
    () => ({ toString() { throw new Error('address conversion') } }),
  ]) {
    const calls = []
    const input = make(calls)
    inspect(method, () => net[method](input))
    console.log('conversions', calls.join(','))
  }
}
