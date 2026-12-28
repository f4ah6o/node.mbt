'use strict'
const dns = require('node:dns')
const { createHook } = require('node:async_hooks')
const { internalBinding } = require('internal/test/binding')
const { QueryReqWrap } = internalBinding('cares_wrap')
const host = '127.0.0.1'
const describe = err => [err.name, err.message, err.code, err.errno, err.syscall, err.hostname]
let realQueries = 0
const hook = createHook({ init(id, type) { if (type === 'QUERYWRAP') realQueries++ } }).enable()

async function exercise(api) {
  const promise = api === dns.promises
  const resolver = new api.Resolver()
  let action, submitted
  function submit(req, name) {
    submitted = req
    console.log('submit', this === channel, arguments.length, name, req.constructor === QueryReqWrap,
      Object.keys(req).join(','), req.bindingName, req.oncomplete.name, req.ttl)
    if (action === 'early') return -1
    function finish() {
      if (action === 'late') return req.oncomplete('ENOTFOUND')
      if (req.bindingName === 'getHostByAddr') return req.oncomplete(0, ['ptr.dns.test'])
      if (req.bindingName === 'queryTxt') return req.oncomplete(0, [['hello']])
      req.oncomplete(0, ['127.0.0.1', '127.0.0.2'], [10, 11])
    }
    if (action === 'sync') finish()
    else process.nextTick(finish)
    return 0
  }
  const channel = { queryA: submit, queryAaaa: submit, queryTxt: submit, getHostByAddr: submit }
  resolver._handle = channel
  if (resolver._handle !== channel) throw new Error('cannot substitute synthetic channel')
  for (const [mode, method, ...args] of [
    ['sync', 'resolve4', { ttl: true }], ['async', 'resolve4', { ttl: true }],
    ['async', 'resolve'], ['async', 'resolve', 'TXT'], ['async', 'reverse'],
    ['early', 'resolve6'], ['late', 'resolve4'],
  ]) {
    action = mode
    const events = []
    try {
      if (promise) {
        const pending = resolver[method](host, ...args)
        events.push('returned')
        events.push(['resolved', await pending])
      } else {
        const req = resolver[method](host, ...args, function (err, result) {
          events.push(['callback', this === submitted, arguments.length, err ? describe(err) : result])
        })
        events.push(['returned', req === submitted])
      }
    } catch (err) { events.push(['error', describe(err)]) }
    await new Promise(resolve => setImmediate(resolve))
    console.log(mode, method, JSON.stringify(events))
  }
  // Invalid names or callbacks must be rejected before accessing ttl.
  for (const name of [null, host]) {
    const events = []
    const options = { get ttl() { events.push('get'); throw new Error('ttl') } }
    try {
      const value = resolver.resolve4(name, options, null)
      events.push('returned')
      await value
    } catch (err) { events.push(err.name, err.code, err.message) }
    console.log('validation', JSON.stringify(events))
  }
}
exercise(dns).then(() => exercise(dns.promises)).then(() => {
  hook.disable()
  if (realQueries) throw new Error('a substituted submission allocated a native query')
}).catch(err => { console.error(err); process.exitCode = 1 })
