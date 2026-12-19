'use strict';
const { boundedChannel, channel } = require('diagnostics_channel');
const { AsyncLocalStorage } = require('async_hooks');
const group = boundedChannel({ start: channel('work'), end: channel('done') });
const store = new AsyncLocalStorage({ defaultValue: 'outside' });
group.start.bindStore(store, obj => obj.state);
const events = [];
const record = (context, name) => events.push([name, context.state, store.getStore()]);
group.subscribe({ start: record, end: record });
group.run({ state: 'run' }, () => {
  const scope = group.withScope({ state: 'scope' });
  try { console.log(store.getStore()); }
  finally { scope[Symbol.dispose](); }
  console.log(store.getStore());
});
console.log(JSON.stringify(events), store.getStore());
