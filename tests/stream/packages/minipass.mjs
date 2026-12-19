import { strict as assert } from 'node:assert';
import { Transform, PassThrough } from 'node:stream';
import { Minipass } from 'minipass';
import Pipeline from 'minipass-pipeline';
import Collect from 'minipass-collect';
import Flush from 'minipass-flush';
import { MinipassSized, SizeError } from 'minipass-sized';

const bytes = Buffer.from('abc\0分割🚀');
let flushed = 0;
const pipeline = new Pipeline(
  new PassThrough({ highWaterMark:2 }),
  new Transform({
    transform(chunk, _, done) { setImmediate(() => done(null,chunk)); },
  }),
  new Flush(done => process.nextTick(() => { flushed++; done(); })),
  new MinipassSized({ size:bytes.length }),
  new Collect(),
);
const result = pipeline.concat();
for (let i=0; i<bytes.length; i+=2) pipeline.write(bytes.subarray(i,i+2));
pipeline.end();
const joined = await result;
assert.deepEqual(joined, bytes);
assert.equal(flushed, 1);
console.log(JSON.stringify([joined.toString(), flushed]));

const text = new Minipass({ encoding:'utf8' });
const collected = text.concat();
for (const byte of bytes) text.write(Buffer.from([byte]));
text.end();
assert.equal(await collected, bytes.toString());
const tooShort = new MinipassSized({ size:bytes.length + 1 });
const failed = tooShort.promise();
tooShort.resume();
tooShort.end(bytes);
await assert.rejects(failed, err => {
  console.log(JSON.stringify([err.code,err.found,err.expect]));
  return err instanceof SizeError;
});
console.log('complete');
