'use strict'
const { BoundSocket, Socket } = require('node:net')
const { MessageChannel, receiveMessageOnPort } = require('node:worker_threads')

function state(bound) {
  try { return bound.fd() >= 0 ? 'owned' : 'closed' } catch (err) { return err.code }
}

function attempt(mode, channel) {
  const bound = new BoundSocket({ host: '127.0.0.1', port: 0 })
  const cached = bound.address()
  const { port } = cached
  const fd = bound.fd()
  const value = { bound, refs: [bound, bound] }
  const transfer = [bound]
  const pair = channel && new MessageChannel()
  let owner, copy
  if (mode === 'closed') bound.close()
  if (mode === 'adopted') owner = new Socket({ handle: bound })
  if (mode === 'duplicate') transfer.push(bound)
  if (mode === 'missing') transfer.pop()
  if (mode === 'function') value.invalid = function bad() {}
  if (mode === 'unused') { delete value.bound; delete value.refs }
  if (mode === 'getter') {
    Object.defineProperty(value, 'last', {
      enumerable: true,
      get() { bound.close(); return 0 },
    })
  }
  if (mode === 'mutated') cached.port = 0
  try {
    let result
    if (channel) {
      pair.port1.postMessage(value, transfer)
      result = receiveMessageOnPort(pair.port2).message
    } else {
      result = structuredClone(value, { transfer })
    }
    copy = result.bound
    console.log(mode, channel, state(bound), copy instanceof BoundSocket,
      copy && result.refs.every(item => item === copy), copy && copy.address().port === port,
      copy && copy.fd() !== fd)
  } catch (err) {
    console.log(mode, channel, state(bound), err.name, err.code, err.message)
  } finally {
    owner?.destroy()
    copy?.close()
    if (state(bound) === 'owned') bound.close()
    if (channel) { pair.port1.close(); pair.port2.close() }
  }
}

for (const mode of ['move', 'closed', 'adopted', 'duplicate', 'missing', 'function',
  'unused', 'getter', 'mutated']) {
  attempt(mode, false)
  attempt(mode, true)
}
