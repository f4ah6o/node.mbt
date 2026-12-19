'use strict'
const { Agent, request, interceptors, buildConnector } = require('undici')
const { lookup } = require('node:dns/promises')

module.exports = function createClient(service, { agent, ...credentials }, connections, verified) {
  const memory = !service.lookup
  const origin = 'https://' + service.servername + ':' + service.port
  const dial = buildConnector({ ...credentials, maxCachedSessions: 0, allowH2: false })
  let lookups = 0
  function connect(destination, callback) {
    if (destination.hostname !== '127.0.0.1' || (Number(destination.port) || 443) !== service.port ||
        destination.protocol !== 'https:' || destination.servername !== service.servername) {
      return callback(new Error('unexpected discovery destination'))
    }
    function ready(err, socket) {
      if (err) return callback(err)
      verified(socket)
      connections.add(socket)
      callback(null, socket)
    }
    if (!memory) return dial(destination, ready)
    const socket = agent.createConnection({ ...credentials, host: destination.hostname, port: service.port })
    const onError = err => ready(err)
    socket.once('error', onError)
    socket.once('secureConnect', () => {
      socket.removeListener('error', onError)
      ready(null, socket)
    })
    return socket
  }
  const dispatcher = new Agent({ connections: 1, connect, allowH2: false }).compose(interceptors.dns({
    dualStack: false,
    lookup(origin, _options, callback) {
      if (origin.hostname !== service.servername) return callback(new Error('unexpected discovery name'))
      lookups++
      // The Duplex profile resolves only localhost. TCP resolves the SRV
      // target with the private DNS server advertised by the application.
      const result = memory ? lookup('localhost', { family: 4 }) : service.lookup()
      result.then(record => callback(null, [record]), callback)
    },
  }))
  return {
    async request(path, payload) {
      const { statusCode, body } = await request(origin + path, {
        dispatcher, method: payload ? 'POST' : 'GET',
        headers: payload ? { 'content-type': 'application/json' } : {},
        body: payload ? JSON.stringify(payload) : undefined,
      })
      return [statusCode, JSON.parse(await body.text())]
    },
    async close() {
      await dispatcher.close()
      if (lookups !== 1) throw new Error('DNS cache was not reused')
      console.log('undici', memory ? 'localhost' : 'resolver', lookups)
    },
  }
}
