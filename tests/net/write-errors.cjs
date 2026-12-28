'use strict'
// A delayed write may settle with a different error after destroy(reason).
// Exercise the underlying Writable directly, without a TCP handle.
const { Writable } = require('node:stream')
const { setImmediate: turn } = require('node:timers/promises')

async function check(mode) {
  const events = []
  const reason = new Error('destroy reason')
  const failure = new Error('write failure')
  let finishWrite
  const stream = new Writable({ write(chunk, encoding, done) { finishWrite = done } })
  const record = label => error => events.push([label, error === reason, error === failure,
    stream.writableLength, stream.writableBuffer.map(entry => entry.chunk.toString()),
    stream._writableState.bufferedRequestCount])
  stream.on('error', record('error'))
  stream.on('close', record('close'))
  if (mode === 'cork') stream.cork()
  for (const text of ['a', 'bb', 'ccc']) stream.write(text, record(text))
  if (mode !== 'cork') stream.end(record('end'))
  if (mode !== 'active') stream.destroy(mode === 'destroy' ? undefined : reason)
  await turn()
  finishWrite?.(failure)
  await turn()
  record('complete')()
  console.log(mode, JSON.stringify(events))
}

// end() cannot invoke a newly supplied callback in the middle of a
// synchronous _final failure. A later completion has different ordering.
async function finalize(mode, autoDestroy) {
  const events = []
  const failure = new Error('final failure')
  const stream = new Writable({
    autoDestroy,
    write(chunk, encoding, done) { done() },
    final(done) {
      events.push('final')
      if (mode === 'throw') throw failure
      if (mode === 'delayed') setImmediate(done, failure)
      else if (mode === 'sync') done(failure)
      else if (mode === 'destroy') this.destroy(failure)
      else done()
    },
  })
  const record = label => error => events.push([label, error === failure, error?.code,
    stream.destroyed, stream.errored === failure, stream.writableEnded])
  for (const event of ['error', 'close', 'finish', 'prefinish']) stream.on(event, record(event))
  stream.end('payload', record('callback'))
  record('returned')()
  process.nextTick(record('tick'))
  await turn()
  await turn()
  console.log(mode, autoDestroy, JSON.stringify(events))
}

async function run() {
  for (const mode of ['active', 'destroy', 'reject', 'cork']) await check(mode)
  for (const mode of ['throw', 'delayed', 'sync', 'destroy', 'ok']) {
    for (const autoDestroy of [true, false]) await finalize(mode, autoDestroy)
  }
}
run().catch(err => { console.error(err); process.exitCode = 1 })
