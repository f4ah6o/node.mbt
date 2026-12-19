import { Duplex, PassThrough, Readable, Transform, Writable, compose } from 'node:stream';
import { text } from 'node:stream/consumers';
import assert from 'node:assert/strict';

const supplied = new PassThrough();
assert.equal(Duplex.from(() => supplied), supplied);
supplied.destroy();
for (const value of [undefined, null, 1, {}, new Writable()]) {
  try { Duplex.from(() => value); }
  catch (err) { console.log(err.name, err.code, err.message); }
}

let initialized = 0;
function factory() {
  initialized++;
  return new Transform({
    writableObjectMode: true,
    transform({ n }, _, done) { done(null, String(n * 3)); },
    flush(done) { done(null, '!'); },
  });
}
const output = compose(Readable.from([{ n: 1 }, { n: 2 }, { n: 3 }]), factory);
console.log('factory', await text(output), initialized);
