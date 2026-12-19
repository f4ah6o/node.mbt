'use strict';

const { Readable, Writable } = require('node:stream');
const assert = require('node:assert/strict');

function snapshot(label, source, destination, state) {
  console.log(label, source.readableFlowing, source._readableState.pipesCount,
              source.listenerCount('data'), destination.listenerCount('drain'),
              state?.hasUnpiped);
}

for (const all of [false, true]) {
  const source = new Readable({ read() {} });
  const sink = new Writable({ write(chunk, enc, cb) { cb(); } });
  sink.on('unpipe', (stream, info) => snapshot('before', stream, sink, info));
  source.pipe(sink);
  source.pipe(sink);
  sink.on('unpipe', (stream, info) => snapshot('after', stream, sink, info));
  if (all) source.unpipe();
  else source.unpipe(sink);
  assert.equal(source.listenerCount('data'), all ? 0 : 1);
  source.unpipe();
}

let release;
const source = new Readable({ read() {} });
const sink = new Writable({ highWaterMark: 1, write(chunk, enc, cb) { release = cb; } });
sink.write('occupied');
sink.on('pipe', stream => snapshot('pipe', stream, sink));
source.on('pause', () => snapshot('pause', source, sink));
source.pipe(sink);
snapshot('blocked', source, sink);
assert(source.isPaused());
release();
snapshot('released', source, sink);
assert(!source.isPaused());
source.unpipe(sink);
