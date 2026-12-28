'use strict'
const hooks = require('node:async_hooks')
const contexts = new hooks.AsyncLocalStorage()
const channels = []
const watcher = hooks.createHook({
  init(id, type, trigger, owner) {
    if (type !== 'DNSCHANNEL') return
    channels.push({
      owner, valid: owner.getAsyncId?.() === id && owner.getProviderType?.() === hooks.asyncWrapProviders[type],
      trigger: trigger === hooks.executionAsyncId(), store: contexts.getStore(),
    })
  },
}).enable()
const dns = contexts.run('default', () => require('node:dns'))
const promises = require('node:dns/promises')
console.log('default', channels.length, channels[0]?.store, channels[0]?.valid, promises === dns.promises)
for (const [api, label] of [[dns, 'callback'], [promises, 'promise']]) {
  const resolver = contexts.run(label, () => new api.Resolver({ timeout: 150, tries: 2 }))
  const handle = resolver._handle
  resolver.setServers(['127.0.0.1', '[::1]:53'])
  resolver.setLocalAddress('127.0.0.1', '::1')
  resolver.cancel()
  const { owner, valid, trigger, store } = channels.at(-1)
  console.log(label, JSON.stringify(Object.keys(resolver)), owner.constructor.name, owner === handle,
    handle === resolver._handle, valid, trigger, store, JSON.stringify(handle.getServers()))
  // Mutating previously returned endpoints must not affect subsequent lookups.
  const servers = handle.getServers()
  servers[0][1] = 0
  console.log('servers', JSON.stringify(resolver.getServers()), JSON.stringify(handle.getServers()))
  // Supply pairs directly so empty and alternate-port snapshots never
  // depend on the machine's configured name servers.
  let calls = 0
  for (const pairs of [undefined, [], [['::1', 5353], ['127.0.0.1', 53], ['::1', 0]]]) {
    handle.getServers = () => { calls++; return pairs }
    console.log('channel', JSON.stringify(resolver.getServers()), calls)
  }
}
watcher.disable()
if (channels.length !== 3) throw new Error('unexpected resolver count')
