'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {AsyncLocalStorage} = require('node:async_hooks');
const events = [], trace = [], store = new AsyncLocalStorage();
const create = name => vm.createContext({
  name, events, store, queueMicrotask, outer:() => events.push('outer-' + name)
}, {microtaskMode:'afterEvaluate'});
const a = create('a'), b = create('b');
const turn = () => new Promise(resolve => setImmediate(resolve));
const run = (ctx, code = '') => vm.runInContext(code, ctx);
function check(...expected) {
  const next = events.splice(0);
  assert.deepEqual(next, expected);
  trace.push(next);
}
async function main() {
  Promise.resolve().then(() => events.push('startup'));
  for (const box of [a, b]) {
    run(box, `
      Promise.resolve().then(outer.bind(null));
      Promise.resolve(name).then(v => {
        events.push(v);
        Promise.resolve().then(() => events.push('nested-' + v));
      });
      queueMicrotask(() => events.push('queued-' + name));
    `);
    check(box.name, 'nested-' + box.name);
  }
  await turn();
  check('startup', 'outer-a', 'queued-a', 'outer-b', 'queued-b');
  store.run('caller', () => run(a, `
    new Promise(r => globalThis.finish = r).then(v => events.push(store.getStore(), v));
  `));
  a.finish('from-host');
  await turn();
  check();
  run(b);
  check();
  store.run('drain', () => run(a));
  check('caller', 'from-host');
  assert.equal(store.getStore(), undefined);

  a.nest = () => run(a, 'events.push("eval"); Promise.resolve().then(() => events.push("nested"))');
  run(a, `
    Promise.resolve().then(() => { events.push("pre"); nest(); events.push("post"); });
    Promise.resolve().then(() => events.push("existing"));
  `);
  check('pre', 'eval', 'post', 'existing', 'nested');
  assert.throws(() => run(a, 'Promise.resolve().then(() => events.push("later")); throw Error("stop")'),
                /stop/);
  check();
  run(a);
  check('later');

  const inner = run(a, 'Promise.resolve("ready")');
  const resumed = (async () => { events.push(await inner); })();
  await turn();
  check();
  run(a);
  check();
  await turn();
  check('ready');
  await resumed;
  console.log(JSON.stringify(trace));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
