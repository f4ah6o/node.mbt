// AsyncIteratorClose observes async cleanup on abrupt loop exits. A thrown
// body error takes precedence over cleanup failures, including falsy throws.
function source(label, log, mode) {
  let count = 0;
  return {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      if (mode === 'next') throw Error('next');
      return { value: ++count, done: count > 2 };
    },
    async return() {
      log.push(label + ':start');
      await Promise.resolve();
      log.push(label + ':end');
      if (mode === 'fail') throw Error('cleanup');
      if (mode === 'invalid') return 1;
      return { done:true };
    },
  };
}
async function consume(what, mode) {
  const log = [];
  async function loop() {
    try {
      for await (const n of source('outer', log, mode)) {
        log.push(n);
        if (what === 'break') break;
        if (what === 'continue') continue;
        if (what === 'return') return 6;
        if (what === 'throw') throw Error('body');
      }
      return 9;
    } finally { log.push('finished'); }
  }
  try { log.push(await loop()); }
  catch (error) { log.push(error instanceof TypeError ? 'TypeError' : error.message); }
  console.log(what, mode, JSON.stringify(log));
}
for (const mode of ['next','ok','fail','invalid']) {
  for (const what of ['continue','break','throw','return']) await consume(what, mode);
}
const log = [];
outer: for await (const n of source('outer', log)) {
  for await (const m of source('inner', log)) {
    log.push([n, m]);
    if (n === 1) continue outer;
    break outer;
  }
}
async function* nested() {
  for await (const item of source('iter', log)) {
    await using resource = { async [Symbol.asyncDispose]() { log.push('dispose'); } };
    yield item;
  }
}
for await (const item of nested()) { log.push(item); break; }
console.log('nested', JSON.stringify(log));
const destructure = source('binding', log);
try {
  for await (const [item] of destructure) log.push(item);
} catch (error) { console.log(error.name, log.slice(-2).join('/')); }
