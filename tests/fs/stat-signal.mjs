import fs from 'node:fs';
import { getEventListeners } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
fs.writeFileSync('item', 'data');
const handle = await fs.promises.open('item');
const print = (...values) => console.log(JSON.stringify(values));
const calls = [];

for (const [method, target] of [['stat', 'item'], ['lstat', 'item'], ['fstat', handle.fd]]) {
  for (const kind of ['callback', 'promise']) {
    function run(options) {
      if (kind === 'callback') {
        const index = calls.push(0) - 1;
        return new Promise((resolve, reject) => {
          fs[method](target, options, (err, data) => {
            ++calls[index];
            if (err) reject(err);
            else resolve(data);
          });
        });
      }
      return method === 'fstat' ? handle.stat(options) : fs.promises[method](target, options);
    }
    const ac = new AbortController();
    ac.signal.addEventListener('abort', e => e.stopImmediatePropagation(), { once: true });
    const pending = run({ signal: ac.signal });
    ac.abort('stopped');
    try { print(method, kind, (await pending).size); }
    catch (e) { print(method, kind, e.name, e.code, e.cause); }
    const completed = new AbortController();
    const stat = await run({ signal: completed.signal, bigint: true });
    print(String(stat.size), getEventListeners(completed.signal, 'abort').length);
    completed.abort();
    for (const options of [null, [], 'utf8', { signal: null }, { signal: 1 }]) {
      try { print(method, kind, (await run(options)).size); }
      catch (e) { print(method, kind, e.code, e.message); }
    }
  }
}
await handle.close();
await tick();
await tick();
print(calls);
console.log('done');
