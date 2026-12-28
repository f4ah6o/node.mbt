'use strict'
const { Socket } = require('node:net')
const { setTimeout: delay } = require('node:timers/promises')

// Capture the warning itself, including its text, independently of the
// default stderr handler's process ID.
process.on('warning', warning => console.log('warning', warning.name, JSON.stringify(warning.message)))

async function run() {
  const socket = new Socket()
  for (const args of [[-1], [-0.1], [-Infinity], [Infinity], [NaN], [-4294967297],
    ['1'], [null], [undefined], [[]], [false], [{}], [2n], [Symbol('x')],
    [0, null], [10, false], [0, '1']]) {
    try {
      socket.setTimeout(...args)
      throw new Error('expected timeout validation error')
    } catch (error) {
      if (!error.code) throw error
      console.log('error', error.name, error.code, error.message, Object.is(socket.timeout, args[0]))
    }
  }
  const events = []
  const removed = () => events.push('removed')
  socket.setTimeout(5, removed)
  socket.setTimeout(0, removed)
  console.log('listeners', socket.listenerCount('timeout'))

  // The overflow policy for sockets differs from the one for JS timers.
  socket.on('timeout', () => events.push('expired'))
  const returned = socket.setTimeout(2 ** 32)
  socket._unrefTimer()
  await delay(25)
  console.log('overflow', socket === returned, socket.timeout, events.length)

  // The timer is armed before callback validation and survives a later
  // invalid duration. Refreshing an expired timer should fire it again.
  const fired = new Promise(resolve => {
    socket.once('timeout', () => {
      events.push('first')
      socket.once('timeout', resolve)
      socket._unrefTimer()
    })
  })
  try { socket.setTimeout(0.25, null) }
  catch (error) { console.log('callback', error.code, socket.timeout) }
  try { socket.setTimeout('invalid') }
  catch (error) { console.log('duration', error.code, socket.timeout) }
  await fired
  console.log('events', events.join(','))

  const child = new Socket()
  child._parent = socket
  socket.setTimeout(1)
  child.destroy()
  await delay(20)
  socket.destroy()
  console.log('destroyed', events.length, socket.setTimeout('invalid', true) === socket, socket.timeout)
}
const guard = setTimeout(() => { throw new Error('timeout event missing') }, 2000)
run().catch(err => {
  console.error(err)
  process.exitCode = 1
}).finally(() => clearTimeout(guard))
