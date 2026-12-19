import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

for (const items of [[], [1, 2, 3]]) {
  for (const name of ['map', 'filter', 'flatMap', 'forEach', 'reduce', 'some',
                      'every', 'find', 'drop', 'take', 'toArray']) {
    const source = Readable.from(items);
    const options = { signal: AbortSignal.abort('early') };
    let emitted;
    source.on('error', error => { emitted = error; });
    try {
      const call = name === 'reduce' ? source.reduce((a, b) => a + b, 0, options) :
        name === 'toArray' ? source.toArray(options) :
        source[name](['drop', 'take'].includes(name) ? 1 : item => item, options);
      console.log(name, 'result', await (call.toArray?.() ?? call));
    } catch (err) {
      assert.equal(err.name, 'AbortError');
      console.log(name, err.code, err.cause, source.destroyed, source.errored?.name, emitted?.name);
    }
  }
}

for (const [name, start] of [['some', 3], ['every', 3], ['find', 2]]) {
  const source = Readable.from([1, 2, 3, 4, 5]);
  const seen = [];
  const result = await source[name](item => {
    seen.push(item);
    return name === 'every' ? item < start : item === start;
  });
  console.log(name, result, seen.join(','), source.destroyed);
}
