'use strict'
const dns = require('node:dns')
const { internalBinding } = require('internal/test/binding')
const cares = internalBinding('cares_wrap')
for (const api of [dns, dns.promises]) {
  const resolver = new api.Resolver()
  const handle = resolver._handle
  resolver.setServers(['127.0.0.1:5353', '[::1]:0053', '127.0.0.1:5353'])
  console.log('real', handle.constructor === cares.ChannelWrap, JSON.stringify(handle.getServers()))
  const calls = []
  let status = 0
  const channel = {
    getServers() {
      calls.push(['read', this === channel])
      return [['127.0.0.1', 5301], ['::1', 53]]
    },
    setServers(items) { calls.push(['set', this === channel, items]); return status },
    setLocalAddress(...args) { calls.push(['local', this === channel, ...args]); return 7 },
    cancel() { calls.push(['cancel', this === channel]); return 7 },
  }
  resolver._handle = channel
  if (resolver._handle !== channel) throw new Error('cannot substitute synthetic channel')
  function examine(fn) {
    let result
    try { result = ['ok', fn()] }
    catch (err) { result = [err.name, err.code, err.message] }
    console.log(JSON.stringify([result, calls.splice(0)]))
  }
  examine(() => resolver.setServers(['127.0.0.1:5353', '[0:0:0:0:0:0:0:1]:0053', '[::1]', '127.0.0.1:5353']))
  examine(() => resolver.setServers(['::1', 'bad']))
  examine(() => resolver.setServers([]))
  // A failed replacement must restore both original address families.
  for (status of [4, -1000, 99]) examine(() => resolver.setServers(['127.0.0.1', '[::1]:5353']))
  for (const args of [['127.0.0.1'], ['::1', '127.0.0.1'], ['::1', '::1'], ['bad', false], ['::1', '::1\0']]) {
    examine(() => resolver.setLocalAddress(...args))
  }
  examine(() => resolver.cancel())
}
