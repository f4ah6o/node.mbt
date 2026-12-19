'use strict'
const dns = require('node:dns')

function examine(action) {
  try { action(); console.log('accepted') }
  catch (err) { console.log(err.name, err.code, err.message) }
}

for (const Resolver of [dns.Resolver, dns.promises.Resolver]) {
  for (const options of [
    { timeout: -2 }, { timeout: 4.5 }, { timeout: 2 ** 31 }, { timeout: NaN },
    { timeout: null }, { timeout: -1 }, { tries: 0 }, { tries: '1' },
    { maxTimeout: -1 }, { maxTimeout: 0 }, { maxTimeout: 0.5 }, { maxTimeout: 2 ** 32 },
  ]) examine(() => new Resolver(options))

  const resolver = new Resolver()
  for (const args of [
    [], [null], ['127.0.0.1', null], ['localhost'], ['127.0.0.1', '127.0.0.1'],
    ['::1', '::1'], ['::1', '127.0.0.1'], ['127.0.0.1\0'], ['::1', '::1\0'],
  ]) examine(() => resolver.setLocalAddress(...args))

  resolver.setServers(['[::1]'])
  for (const server of ['127.0.0.1:65536', '127.0.0.1:-1', 'localhost', false]) {
    examine(() => resolver.setServers(['127.0.0.1', server]))
    console.log('kept', JSON.stringify(resolver.getServers()))
  }
  for (const server of [
    '::1:65535', '::1:65536', '[::1]:00053', '[127.0.0.1]:5355',
    '127.0.0.1:0000', '[::1]', '127.0.0.1:', '[::1]:unused',
  ]) examine(() => {
    resolver.setServers([server])
    console.log('endpoint', JSON.stringify(resolver.getServers()))
  })
  for (const type of ['a', 'UNSUPPORTED', 17]) {
    examine(() => resolver.resolve('localhost', type, () => {}))
  }
}
