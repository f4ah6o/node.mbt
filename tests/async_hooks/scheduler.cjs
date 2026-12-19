'use strict';
const {createHook,executionAsyncId,executionAsyncResource,triggerAsyncId,AsyncResource,
       AsyncLocalStorage} = require('node:async_hooks');
const root = executionAsyncId();
const store = new AsyncLocalStorage();
const ids = new Map();
const events = [];
let handle;
const once = createHook({
  init(id,type,trigger,resource) {
    if (type === 'manual') {
      events.push(['init-this',this === once,resource.asyncId() === id]);
      this.disable();
    }
  },
}).enable();
new AsyncResource('manual');
new AsyncResource('manual');
const hook = createHook({
  init(id,type,trigger,resource) {
    if (['Immediate','Timeout','Microtask','TickObject'].includes(type)) {
      ids.set(id, {type,trigger,resource,before:0,after:0,destroy:0});
    }
  },
  before(id) { if (ids.has(id)) ids.get(id).before++; },
  after(id) { if (ids.has(id)) ids.get(id).after++; },
  destroy(id) { if (ids.has(id)) ids.get(id).destroy++; },
}).enable();
function inspect(label) {
  const id = executionAsyncId();
  const record = ids.get(id);
  events.push([label, record?.type, record?.resource === executionAsyncResource(),
    record?.trigger === root, triggerAsyncId() === root, store.getStore(),
    label === 'tick' || label === 'micro' || this === executionAsyncResource()]);
}
const captured = [];
store.run('task', () => {
  process.nextTick(()=>inspect('tick'));
  queueMicrotask(()=>inspect('micro'));
  handle = setInterval(function() {
    inspect.call(this,'timer');
    captured.push(executionAsyncId());
    if (captured.length === 2) {
      clearInterval(handle);
      setImmediate(()=>{
        setImmediate(()=>{
          hook.disable();
          const interval = ids.get(captured[0]);
          const cancelled = [...ids.values()].find(x => x.type==='Timeout' && !x.before);
          console.log(JSON.stringify([events,captured[0] === captured[1],
            interval?.before,interval?.after,interval?.destroy,cancelled?.destroy]));
          console.log('complete');
        });
      });
    }
  },2);
  const unused = setTimeout(()=>{throw Error('cancelled timer ran');},5000);
  clearTimeout(unused);
});
