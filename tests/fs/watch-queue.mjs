import fs from 'node:fs';
import { getEventListeners } from 'node:events';
import { pathToFileURL } from 'node:url';
import { setImmediate as tick } from 'node:timers/promises';

const print = (...args) => console.log(JSON.stringify(args));
const report = e => print(e.name, e.code, e.message, e.cause);
for (const options of [
  null, [], 'utf8', { signal: null }, { signal: 23 },
  { ignore: null }, { ignore: [5] }, { ignore: '' }, { ignore: [undefined] },
  { encoding: 'buffer' }, { overflow: 'throw' }, { maxQueue: 1.5 },
  { maxQueue: Number.MAX_SAFE_INTEGER }
]) {
  try { await fs.promises.watch('missing', options).next(); }
  catch (error) { report(error); }
}
fs.mkdirSync('queue');
const directory = pathToFileURL('queue');
for (const maxQueue of [0, -1, 1]) {
  const folder = 'queue/q' + maxQueue;
  fs.mkdirSync(folder);
  const ac = new AbortController();
  const limit = setTimeout(() => ac.abort('unexpected timeout'), 3000);
  const name = 'value' + maxQueue;
  let finish;
  const observed = new Promise(resolve => { finish = resolve; });
  const iterator = fs.promises.watch(pathToFileURL(folder), {
    signal: ac.signal, maxQueue, overflow: 'error',
    ignore(file) { if (file === 'burst-final') finish(); return false; }
  });
  try {
    const next = iterator.next();
    fs.mkdirSync(folder + '/' + name);
    const { value } = await next;
    print(value.eventType, value.filename, Object.getPrototypeOf(value) === null);
    for (const item of ['a', 'b', 'burst-final']) fs.mkdirSync(folder + '/' + item);
    await Promise.race([observed, new Promise(resolve => ac.signal.addEventListener('abort', resolve, { once: true }))]);
    await tick();
    if (ac.signal.aborted) throw new Error('Watcher closed before filtering the complete burst');
    print((await iterator.next()).value);
  } catch (error) { report(error); }
  finally {
    clearTimeout(limit);
    ac.abort();
    await iterator.return();
    print(getEventListeners(ac.signal, 'abort').length);
  }
}

// The watcher must release its abort listener even if another event handler
// calls stopImmediatePropagation before the watcher's listener runs.
for (const recursive of [false, true]) {
  const ac = new AbortController();
  ac.signal.addEventListener('abort', e => e.stopImmediatePropagation(), { once: true });
  const watcher = fs.watch(directory, { signal: ac.signal, recursive });
  let closed = false;
  watcher.on('close', () => { closed = true; });
  ac.abort();
  await tick();
  print(recursive, closed, getEventListeners(ac.signal, 'abort').length);
  watcher.close();
}
for (const recursive of [false, true]) {
  const ac = new AbortController();
  ac.signal.addEventListener('abort', e => e.stopImmediatePropagation(), { once: true });
  const iterator = fs.promises.watch(directory, { signal: ac.signal, recursive });
  const pending = iterator.next();
  ac.abort('cancel watch');
  try { await pending; } catch (error) { report(error); }
  await iterator.return();
  print(recursive, getEventListeners(ac.signal, 'abort').length);
}
await tick();
await tick();
print(process.getActiveResourcesInfo().filter(n => n === 'FSEventWrap'));
console.log('done');
