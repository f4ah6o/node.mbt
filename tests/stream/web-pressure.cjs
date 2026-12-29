'use strict';
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { Writable, Duplex } = require('node:stream');

async function interrupt(early, preventAbort, preventCancel, cleanupError) {
  const signal = new AbortController();
  const reason = new Error('stop');
  const trace = [];
  const failure = new Error('cleanup');
  const source = new ReadableStream({
    pull(controller) { trace.push('pull'); controller.enqueue('item'); },
    cancel(error) {
      assert.equal(error, reason);
      trace.push('cancel');
      if (cleanupError) throw failure;
    },
  });
  const target = new WritableStream({
    write(item) {
      assert.equal(item, 'item');
      trace.push('write');
      signal.abort(reason);
      return new Promise(resolve => setImmediate(() => { trace.push('settled'); resolve(); }));
    },
    abort(error) { assert.equal(error, reason); trace.push('abort'); },
  });
  if (early) signal.abort(reason);
  await assert.rejects(source.pipeTo(target, { signal: signal.signal, preventCancel, preventAbort }),
    error => error === (cleanupError ? failure : reason));
  assert.equal(source.locked, false);
  assert.equal(target.locked, false);
  const expected = early ? ['pull'] : ['pull', 'write', 'pull', 'settled'];
  if (!preventAbort) expected.push('abort');
  if (!preventCancel) expected.push('cancel');
  assert.deepEqual(trace, expected);
  console.log('shutdown', trace.join(','));
}

async function pendingRead() {
  const error = new Error('destination');
  let sink, seen;
  const target = new WritableStream({ start(controller) { sink = controller; } });
  const source = new ReadableStream({ cancel(reason) { seen = reason; } });
  const pipe = source.pipeTo(target);
  setImmediate(() => sink.error(error));
  await assert.rejects(pipe, reason => reason === error);
  assert.equal(seen, error);
  assert.ok(!source.locked && !target.locked);
}

async function writeState() {
  const detached = new WritableStream({}, { size() { writer.releaseLock(); return 1; } });
  const writer = detached.getWriter();
  await assert.rejects(writer.write(1), { code: 'ERR_INVALID_STATE', message: /Mismatched/ });
  const closed = new WritableStream().getWriter();
  await closed.close();
  await assert.rejects(closed.write(1), { code: 'ERR_INVALID_STATE', message: /is closed/ });

  const failure = new Error('write');
  for (const Stream of [Writable, Duplex]) {
    const stream = new Stream({ read() {}, write() { throw failure; } });
    const web = Stream === Writable ? Writable.toWeb(stream) : Duplex.toWeb(stream).writable;
    await assert.rejects(web.getWriter().write('chunk'), error => error === failure);
    assert.equal(stream.destroyed, false);
    stream.destroy();
  }
}

async function main() {
  for (const early of [true, false]) {
    await interrupt(early, false, false, false);
    await interrupt(early, true, false, false);
    await interrupt(early, false, true, false);
    await interrupt(early, false, false, true);
  }
  await pendingRead();
  await writeState();
  const first = new AbortController();
  const cancelled = once(new EventEmitter(), 'unused', { signal: first.signal }).catch(e => e);
  first.abort('reason');
  const error = await cancelled;
  assert.equal(error.code, 'ABORT_ERR');
  const signal = AbortSignal.abort(error);
  await assert.rejects(new ReadableStream().pipeTo(new WritableStream(), { signal }), reason =>
    reason instanceof DOMException && reason.name === 'AbortError' && reason.message === error.message);
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
