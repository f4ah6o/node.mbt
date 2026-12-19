const { builtinModules, isBuiltin } = require('node:module');
const m = require('node:stream/iter');
const { Stream } = m;
const { Readable, Writable } = require('node:stream');
const { compressGzipSync, decompressGzipSync } = require('node:zlib/iter');
const assert = require('node:assert/strict');

async function check() {
  console.log('module', builtinModules.includes('stream/iter'), isBuiltin('node:stream/iter'),
    process.getBuiltinModule('stream/iter') === m, m === require('stream/iter'),
    Object.isFrozen(Stream), Object.keys(Stream).join(','));
  const views = [Buffer.of(1), Buffer.from('pooled'), new Uint8Array(new SharedArrayBuffer(3))];
  for (const value of views) {
    const bytes = await m.bytes(value);
    console.log('storage', bytes.constructor.name, bytes === value, bytes.buffer === value.buffer);
  }
  const chunks = Array.from({ length:259 }, (_, i) => Uint8Array.of(i & 255));
  console.log('batches', [...m.fromSync(chunks)].map(parts => parts.length).join('/'));
  const zipped = m.pullSync(['東', '京'], compressGzipSync(), decompressGzipSync());
  console.log('codec', m.textSync(zipped));
  const { writer, readable } = m.push({ budget:2, backpressure:'strict' });
  assert.equal(writer.writeSync('ab'), true);
  const pending = writer.write('c');
  await assert.rejects(writer.write('d'), { code:'ERR_INVALID_STATE' });
  const end = writer.end();
  console.log('push', await m.text(readable), await pending, await end, writer.canWrite);
  const shared = m.share(['a','b'], { budget:1, backpressure:'strict' });
  const fast = shared.pull()[Symbol.asyncIterator]();
  const slow = shared.pull();
  await fast.next();
  await assert.rejects(fast.next(), { code:'ERR_OUT_OF_RANGE' });
  console.log('share', shared.consumerCount, (await fast.next()).done, await m.text(slow));
  const { writer:sender, broadcast } = m.broadcast();
  const first = broadcast.push(), second = broadcast.push();
  sender.writevSync(['1','2']);
  const completion = sender.end();
  console.log('fanout', await m.text(first), await m.text(second), await completion, broadcast.consumerCount);
  const received = [];
  const sink = new Writable({
    highWaterMark:1, write(data, enc, done) { received.push(data.toString()); setImmediate(done); },
  });
  const adapter = m.fromWritable(sink, { backpressure:'unbounded' });
  const count = await m.pipeTo(Readable.from(['left', 'right']), adapter);
  console.log('classic', count, received.join(''), sink.writableFinished);
}
check().catch(error => { console.error(error); process.exitCode = 1; });
