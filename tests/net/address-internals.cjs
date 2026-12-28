'use strict'
const net = require('node:net')
if (process.argv[2] === 'private') {
  for (const name of ['internal/socketaddress', 'internal/blocklist', 'internal/errors']) {
    try { console.log(name, typeof require(name)) }
    catch (err) { console.log(name, err.name, err.code) }
  }
} else {
  const address = require('internal/socketaddress')
  const lists = require('internal/blocklist')
  const { internalBinding } = require('internal/test/binding')
  const binding = internalBinding('block_list')
  const { SocketAddress, BlockList, AF_INET, AF_INET6 } = binding
  console.log(binding === internalBinding('block_list'), address.SocketAddress === net.SocketAddress,
    lists.BlockList === net.BlockList)
  for (const [ip, family] of [['127.0.0.1', AF_INET], ['::1', AF_INET6]]) {
    const raw = new SocketAddress(ip, 912, family, 5)
    const value = new address.InternalSocketAddress(raw)
    const details = { marker: true }
    console.log('wrapped', value instanceof net.SocketAddress, value[address.kHandle] === raw,
      value.constructor === net.SocketAddress, JSON.stringify(value))
    console.log('detail', raw.flowlabel(), raw.detail(details) === details,
      JSON.stringify(details), JSON.stringify(raw.legacyDetail()))
    console.log('copy', JSON.stringify(structuredClone(value)))
  }
  const raw = new BlockList()
  const list = new lists.InternalBlockList(raw)
  const first = new net.SocketAddress({ address: '192.0.2.1' })[address.kHandle]
  const last = new SocketAddress('192.0.2.2', 89, AF_INET, 0)
  console.log('owners', list instanceof net.BlockList, list[lists.kHandle] === raw,
    list.constructor === net.BlockList, first instanceof SocketAddress)
  for (const [method, ...args] of [
    ['addAddress', first], ['checkString', '192.0.2.1', AF_INET], ['check', first],
    ['check', last], ['addAddresses', [first, last]], ['getSize'], ['getRules'], ['clear'],
    ['addRange', first, last], ['addRange', last, first], ['removeRange', first, last],
    ['addSubnet', first, 24], ['check', last], ['removeSubnet', first, 24], ['removeAddress', first],
  ]) {
    const result = raw[method](...args)
    console.log(method, typeof result, JSON.stringify(result), list.size)
  }
  list.addAddress('::1', 'ipv6')
  console.log('shared', raw.checkString('::1', AF_INET6), JSON.stringify(raw.getRules()))

  const original = new net.BlockList()
  const handle = original[lists.kHandle]
  const owner = Object.getOwnPropertySymbols(handle).find(key => key.description === 'owner_symbol')
  function attributes(value) {
    const d = Object.getOwnPropertyDescriptor(value, lists.kHandle)
    return [Object.hasOwn(value, lists.kHandle), d?.writable, d?.enumerable, d?.configurable,
      value[lists.kHandle] instanceof BlockList, value[lists.kHandle]?.[owner] === value]
  }
  console.log('own', JSON.stringify([attributes(net.BlockList.prototype), attributes(original), attributes(list)]))
  const alias = new lists.InternalBlockList(handle)
  original.addAddress('127.0.0.1')
  const copy = structuredClone(original)
  console.log('aliases', copy[lists.kHandle] !== handle,
    JSON.stringify([attributes(original), attributes(alias), attributes(copy)]))
  copy.addAddress('::1', 'ipv6')
  console.log('mutated', original.size, alias.size, copy.size, handle.getSize(), copy[lists.kHandle].getSize())
  handle.clear()
  console.log('cleared', original.size, alias.size, copy.size, handle.getSize(), copy[lists.kHandle].getSize())
}
