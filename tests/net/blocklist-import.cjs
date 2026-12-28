'use strict'
const { BlockList } = require('node:net')
const address = 'Address: IPv4 192.0.2.1'
const range = 'Range: IPv4 192.0.2.2-192.0.2.9'
const subnet = 'Subnet: IPv6 2001:db8::/064'

class Observed extends BlockList {
  addAddress(...args) {
    this.calls.push(['address', ...args])
    super.addAddress(...args)
  }
  addRange(...args) {
    this.calls.push(['range', ...args])
    super.addRange(...args)
  }
  addSubnet(...args) {
    this.calls.push(['subnet', ...args])
    super.addSubnet(...args)
  }
}

// Non-string entries reject the whole batch. Invalid address and prefix
// values fail during insertion, after earlier rules have already taken effect.
for (const input of [
  [address, subnet, range],
  JSON.stringify([address, subnet, range]),
  ['Subnet: IPv4 192.0.2.0/08', 'Address: IPv6 ::1', 'Range: IPv6 ::2-::4'],
  ['Subnet: IPv6 ::/000'],
  ['address: IPv6 ::1', 'SUBNET: IPv6 2001:db8::/064', 'rAnge: IPv6 ::2-::4'],
  ['address: ipv6 ::1', 'range: IPv4 192.0.2.1-192.0.2.4'],
  [address, 'Address: IPv4 999.0.2.1', range],
  [address, 'Subnet: IPv4 192.0.2.0/33'],
  [range, 'Subnet: IPv6 2001:db8::/129'],
  [address, 'Range: IPv4 192.0.2.4-192.0.2.1'],
  [address, , range],
  [address, false],
  JSON.stringify([range, 2]),
]) {
  const list = new Observed()
  list.calls = []
  try { list.fromJSON(input) }
  catch (err) { console.log(err.name, err.code, err.message) }
  console.log(list.size, JSON.stringify(list.calls), JSON.stringify(list),
    list.check('192.0.2.1'), list.check('192.0.2.4'), list.check('2001:db8::7', 'ipv6'))
}
for (const name of ['addAddress', 'removeAddress', 'addSubnet', 'removeSubnet',
  'addRange', 'removeRange']) {
  console.log(name, BlockList.prototype[name].length)
}
