import { tracingChannel } from 'node:diagnostics_channel';
import { AsyncLocalStorage } from 'node:async_hooks';
const group = tracingChannel('job');
const store = new AsyncLocalStorage();
const history = [];
const handlers = {};
for (const phase of ['start', 'end', 'asyncStart', 'asyncEnd', 'error']) {
  handlers[phase] = (context, name) => {
    history.push([phase, name, context.id, context.error?.message, context.result, store.getStore()]);
  };
}
group.subscribe(handlers);
group.start.bindStore(store, context => context.id);
group.asyncStart.bindStore(store, context => -context.id);
const receiver = { factor: 6 };
console.log(group.traceSync(function (n) { return this.factor * n; }, { id: 1 }, receiver, 7));
try { group.traceSync(() => { throw new Error('sync'); }, { id: 2 }); }
catch (error) { console.log(error.message); }
await group.tracePromise(async () => 'done', { id: 3 });
try { await group.tracePromise(async () => { throw new Error('async'); }, { id: 4 }); }
catch (error) { console.log(error.message); }
await new Promise(resolve => {
  group.traceCallback((input, done) => setImmediate(done, null, input), -1, { id: 5 }, receiver, 'ok',
    (error, result) => {
      console.log(error, result, store.getStore());
      resolve();
    });
});
console.log(JSON.stringify(history));
console.log(group.unsubscribe(handlers), group.hasSubscribers);
group.start.unbindStore(store);
group.asyncStart.unbindStore(store);
console.log(group.hasSubscribers, store.getStore());
