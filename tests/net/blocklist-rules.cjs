'use strict'
const { BlockList, SocketAddress } = require('node:net')
const address = '192.0.2.1'
const mapped = '::ffff:' + address
const cidr = address + '/24'

// Check both the error and whether earlier entries were applied. A batch
// with a malformed CIDR is different from a subnet with an invalid address.
for (const [method, ...args] of [
  ['addAddress', null], ['addAddress', address, 1], ['addAddress', 'bad'], ['addAddresses', null],
  ['addAddresses', [address, true]], ['addRange', null, address], ['addRange', address, false],
  ['addRange', '192.0.2.3', address], ['removeRange', '192.0.2.3', address],
  ['addSubnet', null, 24], ['addSubnet', address, '24'], ['addSubnet', address, 33],
  ['addSubnet', '::1', 129, 'ipv6'], ['removeSubnet', address, 2.5],
  ['addCIDR', false], ['addCIDR', address], ['addCIDR', address + '/2.5'],
  ['addCIDR', address + '/01'], ['addCIDR', address + '/-1'], ['addCIDR', address + '/33'],
  ['addCIDRs', [cidr, false]], ['addCIDRs', [cidr, 'bad']], ['addCIDRs', [cidr, 'bad/24']],
  ['fromJSON', {}], ['fromJSON', [true]], ['fromJSON', '1'], ['check', null],
]) {
  const list = new BlockList()
  try { console.log(method, list[method](...args)) }
  catch (error) { console.log(method, error.name, error.code, error.message) }
  console.log(list.size, JSON.stringify(list))
}

const list = new BlockList()
const peer = new SocketAddress({ address, port: 88 })
for (const [method, ...args] of [
  ['addAddress', address], ['addAddress', mapped, 'ipv6'], ['addAddress', peer],
  ['removeAddress', mapped, 'ipv6'], ['addAddresses', [peer, address, peer]],
  ['addAddress', mapped, 'ipv6'], ['removeAddress', peer], ['addAddress', '::1', 'IPv6'],
]) {
  list[method](...args)
  console.log(method, list.size, JSON.stringify(list), list.check(peer),
    list.check(address), list.check(mapped, 'ipv6'), list.check('::1', 'unknown'))
}
