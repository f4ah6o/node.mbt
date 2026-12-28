'use strict';
const assert = require('node:assert/strict');
const { Readable, Writable } = require('node:stream');
const { Worker, isMainThread, parentPort } = require('node:worker_threads');

if (isMainThread) {
  const worker = new Worker(__filename, { stdout: true, stderr: true });
  const output = { stdout: [], stderr: [] };
  const messages = [];
  for (const name of Object.keys(output)) {
    assert.ok(worker[name] instanceof Readable);
    worker[name].on('data', chunk => output[name].push(chunk));
  }
  worker.on('message', value => messages.push(value));
  worker.once('exit', code => {
    assert.equal(code, 0);
    assert.deepEqual(messages, [['microtask', 'utf8', 'latin1', 'hex', 'u16',
      'view', 'prefinish', 'end', 'finish', 'close']]);
    const body = Buffer.concat(output.stdout).toString('hex');
    assert.equal(body, 'ceb2e7320101141e21');
    assert.equal(Buffer.concat(output.stderr).toString(), 'done\n');
    console.log(body, JSON.stringify(messages));
  });
} else {
  const out = process.stdout;
  assert.ok(out instanceof Writable);
  assert.ok(process.stderr instanceof Writable);
  assert.equal(out, console._stdout);
  assert.equal(process.stderr, console._stderr);
  for (const [chunk, encoding, code] of [
    [null, undefined, 'ERR_STREAM_NULL_VALUES'],
    [new ArrayBuffer(2), undefined, 'ERR_INVALID_ARG_TYPE'],
    ['text', 'bad', 'ERR_UNKNOWN_ENCODING'],
  ]) {
    assert.throws(() => out.write(chunk, encoding), { name: 'TypeError', code });
  }
  const events = [];
  const record = name => error => { assert.ifError(error); events.push(name); };
  out.on('prefinish', record('prefinish'));
  out.on('finish', record('finish'));
  out.on('close', () => {
    events.push('close');
    parentPort.postMessage(events);
    console.error('done');
  });
  out.cork();
  out.cork();
  out.write('β', record('utf8'));
  out.write('ç', 'latin1', record('latin1'));
  out.write('32', 'hex', record('hex'));
  out.write(new Uint16Array([0x0101]), record('u16'));
  out.write(new DataView(Uint8Array.from([10, 20, 30, 40]).buffer, 1, 2), record('view'));
  out.uncork();
  assert.equal(out.writableCorked, 1);
  assert.equal(events.length, 0);
  out.uncork();
  out.end('!', record('end'));
  queueMicrotask(() => events.push('microtask'));
}
