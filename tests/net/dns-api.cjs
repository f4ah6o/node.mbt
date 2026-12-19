const dns = require('node:dns')
const promises = require('node:dns/promises')
const cb = new dns.Resolver({ timeout: 100, tries: 1, maxTimeout: 500 })
const promise = new promises.Resolver()
console.log('callbacks', typeof cb.resolve4, typeof cb.resolveTlsa, typeof cb.cancel)
console.log('promises', typeof promise.resolveSoa, typeof promise.reverse)
for (const target of [cb, promise, dns, promises]) {
  console.log('resolver', target.constructor.name,
    ...['resolve', 'resolve4', 'resolveAny', 'resolveTlsa', 'reverse'].map(key =>
      target[key].name + '/' + target[key].length))
}
for (const list of [[], ['[::1]'], ['127.0.0.1:53', '[::1]:53'], ['127.0.0.1:0'],
  ['127.0.0.1:5153', '127.0.0.1:5153'], ['[::1]:5153', '127.0.0.1']]) {
  cb.setServers(list)
  console.log(JSON.stringify(cb.getServers()))
}
promise.setServers(['::1'])
promises.setServers(['[::1]:5154'])
dns.setServers(['127.0.0.1:5153'])
console.log('isolation', JSON.stringify(promises.getServers()), JSON.stringify(promise.getServers()))
promises.setServers(['[::1]:5153'])
console.log('isolation', JSON.stringify(dns.getServers()), JSON.stringify(cb.getServers()))
const previous = dns.getServers
console.log('linked', promises === dns.promises)
dns.setServers(['127.0.0.1:5156'])
console.log('replacement', JSON.stringify(previous()), JSON.stringify(promises.getServers()))
console.log('constants', dns.EOF, promises.EOF)
cb.setLocalAddress('127.0.0.1', '::1')
for (const fn of [
  () => new dns.Resolver({ tries: 0 }),
  () => new dns.Resolver({ timeout: -2 }),
  () => new dns.Resolver({ maxTimeout: 1.5 }),
  () => new dns.Resolver({ maxTimeout: -1 }),
  () => new promises.Resolver({ timeout: null }),
  () => new promises.Resolver({ tries: null }),
  () => cb.setServers([null]),
  () => cb.setServers(['localhost']),
  () => cb.setServers(['127.0.0.1:65536']),
  () => cb.setLocalAddress('localhost'),
  () => cb.resolve('dns.test', 'INVALID', () => {}),
  () => cb.resolveTxt('name\0.test', () => {}),
  () => promise.resolve4('name\0.test'),
  () => promise.reverse('name\0.test'),
  () => promise.resolve4(null),
  () => cb.reverse('invalid', () => {}),
]) {
  try { fn(); console.log('unexpected success') }
  catch (err) { console.log(err.name, err.code) }
}
promise.reverse('invalid').catch(err => console.log('rejected', err.code))
