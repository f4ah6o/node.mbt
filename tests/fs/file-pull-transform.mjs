// Flags: --experimental-stream-iter
import assert from 'node:assert/strict';
import { open, writeFile } from 'node:fs/promises';

await writeFile('in', 'AB');
const file = await open('in', 'r');
for (const sync of [true, false]) {
  const pull = sync ? file.pullSync.bind(file) : file.pull.bind(file);
  const events = [];
  function transform(label) {
    let read = false;
    const step = {
      get transform() {
        assert.equal(read, false);
        read = true;
        events.push('get ' + label);
        return function (source) {
          assert.equal(this, step);
          events.push('call ' + label);
          return source;
        };
      },
    };
    return step;
  }
  const output = pull(transform('first'), transform('last'));
  assert.deepEqual(events, ['get last', 'get first']);
  const chunks = [];
  for await (const batch of output) chunks.push(...batch);
  assert.equal(Buffer.concat(chunks).toString(), sync ? 'AB' : '');
  assert.deepEqual(events, ['get last', 'get first', 'call last', 'call first']);

  const options = {
    get transform() { events.push('options'); },
    get autoClose() { events.push('autoClose'); return false; },
    start: 0, limit: 1,
  };
  events.length = 0;
  const withOptions = pull(transform('only'), options);
  assert.deepEqual(events, sync ?
    ['options', 'get only', 'autoClose'] :
    ['options', 'get only', 'autoClose', 'options']);
  const first = [];
  for await (const batch of withOptions) first.push(...batch);
  assert.equal(Buffer.concat(first).toString(), 'A');
  console.log('order', sync, events.join(','));

  events.length = 0;
  assert.throws(() => pull(1, options), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.deepEqual(events, ['options']);
}
await file.close();
console.log('done');
