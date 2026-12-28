'use strict'
const { BoundSocket, Socket, createServer } = require('node:net')
const { isMainThread, Worker, workerData, parentPort } = require('node:worker_threads')
const { once } = require('node:events')
const { mkdtemp, open, readFile, unlink, rmdir } = require('node:fs/promises')
const assert = require('node:assert/strict')
let complete = false

function adopted(bound) {
  for (const method of ['address', 'fd', 'close']) {
    assert.throws(() => bound[method](), { code: 'ERR_SOCKET_HANDLE_ADOPTED' })
  }
}

async function child() {
  const { listener, file, host, port } = workerData
  assert(listener instanceof BoundSocket)
  assert.equal(listener.address().port, port)
  assert.equal(listener.address().address, host)
  await file.write('worker ')
  const ready = once(parentPort, 'message')
  parentPort.postMessage({ listener, file }, [file, listener])
  adopted(listener)
  assert.equal(file.fd, -1)
  const [{ source, refs, bytes }] = await ready
  assert.equal(refs[0], source)
  assert.equal(bytes.byteLength, 8)
  const localPort = source.address().port
  const client = new Socket({ handle: source })
  adopted(source)
  const closed = once(client, 'close')
  const chunks = []
  client.on('data', data => chunks.push(data))
  client.connect(port, host)
  await once(client, 'connect')
  assert.equal(client.localPort, localPort)
  assert.equal(client.remotePort, port)
  await closed
  assert.equal(Buffer.concat(chunks).toString(), 'synthetic')
  parentPort.postMessage('received')
}

async function parent() {
  const host = process.argv[2]
  const listener = new BoundSocket({ host, port: 0 })
  const source = new BoundSocket({ host, port: 0 })
  const { port } = listener.address()
  const local = source.address().port
  const dir = await mkdtemp('./bound-')
  const path = dir + '/transfer.txt'
  const file = await open(path, 'wx+')
  const bytes = new ArrayBuffer(8)
  let worker, server, received
  try {
    await file.write('parent ')
    // A later serialization error must not consume earlier transferables.
    assert.throws(() => structuredClone({ file, listener, bytes, invalid() {} },
      { transfer: [listener, file, bytes] }), { name: 'DataCloneError' })
    assert(file.fd >= 0)
    assert.equal(listener.address().port, port)
    assert.equal(bytes.byteLength, 8)
    worker = new Worker(__filename, {
      workerData: { listener, file, host, port }, transferList: [listener, file],
    })
    adopted(listener)
    assert.equal(file.fd, -1)
    const exit = once(worker, 'exit')
    ;[received] = await once(worker, 'message')
    assert(received.listener instanceof BoundSocket)
    assert.equal(received.listener.address().port, port)
    server = createServer(socket => {
      assert.equal(socket.remoteAddress, host)
      assert.equal(socket.remotePort, local)
      socket.end('synthetic')
    })
    server.listen(received.listener)
    await once(server, 'listening')
    adopted(received.listener)
    const reply = once(worker, 'message')
    worker.postMessage({ source, refs: [source], bytes }, [bytes, source])
    adopted(source)
    assert.equal(bytes.byteLength, 0)
    assert.deepEqual(await reply, ['received'])
    assert.deepEqual(await exit, [0])
    await received.file.write('done')
    assert.equal(await readFile(path, 'utf8'), 'parent worker done')
    console.log('worker', server.address().family, 'ports preserved', 'file position preserved')
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    if (worker && worker.threadId !== -1) await worker.terminate()
    listener[Symbol.dispose]()
    source[Symbol.dispose]()
    received?.listener[Symbol.dispose]()
    await received?.file.close()
    if (file.fd >= 0) await file.close()
    await unlink(path)
    await rmdir(dir)
  }
}

;(isMainThread ? parent() : child()).then(() => { complete = true }, err => {
  console.error(err)
  process.exitCode = 1
})
process.on('exit', () => { if (!complete) process.exitCode = 1 })
