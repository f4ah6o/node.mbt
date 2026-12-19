'use strict';
// Verify callback ownership across destruction and delayed _write completion.
const { Writable } = require('node:stream');
const turn = () => new Promise(resolve => setImmediate(resolve));

async function destroyWrite(mode, fail) {
  const events = [];
  const reason = fail ? new Error('failure') : null;
  const record = name => error => events.push([name, error?.message]);
  let complete;
  const stream = new Writable({
    write(chunk, encoding, done) {
      events.push(['write', chunk.toString()]);
      complete = done;
      if (mode === 'sync') done();
      if (mode === 'internal') this.destroy(reason);
      if (mode === 'later') setImmediate(() => this.destroy(reason));
      if (mode === 'callback') setImmediate(() => done(reason));
    },
    final(done) { events.push(['final']); done(); },
  });
  for (const name of ['prefinish', 'finish', 'close', 'error', 'drain'])
    stream.on(name, record(name));
  if (mode === 'corked') stream.cork();
  stream.write('a', record('first'));
  stream.write('b', record('second'));
  if (mode !== 'corked') stream.end(record('end'));
  if (!['internal', 'later', 'callback'].includes(mode)) stream.destroy(reason);
  if (mode === 'complete') complete();
  if (mode === 'after') setImmediate(() => complete());
  for (let i = 0; i < 4; ++i) await turn();
  console.log(JSON.stringify([mode, fail, events, stream.writableLength,
    stream.writableBuffer.length, stream._writableState.pendingcb]));
}

async function writeAfterDestroy(fail, active, delayed) {
  const events = [];
  const record = name => error => events.push([name, error?.message]);
  const stream = new Writable({ write(chunk, encoding, done) { if (!active) done(); } });
  stream.on('error', record('error')).on('close', record('close'));
  if (active !== null) stream.write('a', record('first'));
  stream.destroy(fail ? new Error('failure') : undefined);
  if (delayed) await turn();
  stream.write('b', record('second'));
  stream.end(record('end'));
  events.push([stream.writableEnded, stream._writableState.ended]);
  await turn();
  console.log(JSON.stringify([fail, active, delayed, events]));
}

async function closeAdapter(fail) {
  const stream = new Writable({
    write() { setImmediate(() => this.destroy(fail ? new Error('aborted write') : undefined)); },
  });
  const writer = Writable.toWeb(stream).getWriter();
  const results = await Promise.allSettled([writer.write(Buffer.from('a')), writer.close(), writer.closed]);
  console.log(JSON.stringify(results.map(({status, reason}) => [status, reason?.name, reason?.code, reason?.message])));
}

// A WebSocket receiver calls end() while handling a close frame in _write.
async function endInsideWrite(explicit) {
  const events = [];
  const stream = new Writable({
    write(value, enc, done) {
      events.push('write');
      this.end(() => events.push('end'));
      events.push('before');
      done();
      events.push('after');
    },
  });
  for (const name of ['prefinish', 'finish', 'close', 'error']) stream.on(name, () => events.push(name));
  stream.write('frame', explicit ? () => events.push('write-callback') : undefined);
  events.push('returned');
  process.nextTick(() => events.push('tick'));
  await turn();
  console.log(JSON.stringify([explicit, events]));
}

(async () => {
  for (const fail of [false, true]) {
    for (const mode of ['direct', 'internal', 'later', 'corked', 'sync', 'complete', 'after', 'callback'])
      await destroyWrite(mode, fail);
    for (const active of [null, false, true])
      for (const delayed of [false, true]) await writeAfterDestroy(fail, active, delayed);
    await closeAdapter(fail);
  }
  await endInsideWrite(false);
  await endInsideWrite(true);
  console.log('complete');
})().catch(error => { console.error(error); process.exitCode = 1; });
