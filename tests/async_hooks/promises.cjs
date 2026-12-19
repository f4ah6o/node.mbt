'use strict';
const {createHook,executionAsyncId,executionAsyncResource,triggerAsyncId,
       AsyncLocalStorage} = require('node:async_hooks');

const names = new Map();
const ids = new WeakMap();
const log = [];
const store = new AsyncLocalStorage();
const root = executionAsyncId();
const parent = id => names.get(id) || (id === root ? 'root' : 'other');
let n = 0;
const hook = createHook({
  init(id,type,trigger,resource) {
    if (type !== 'PROMISE') return;
    const name = 'P' + ++n;
    names.set(id,name);
    ids.set(resource,id);
    log.push([name,'init',parent(trigger),resource instanceof Promise,this === hook]);
  },
  before(id) {
    if (names.has(id)) log.push([names.get(id),'before',id === executionAsyncId()]);
  },
  after(id) {
    if (names.has(id)) log.push([names.get(id),'after',id === executionAsyncId()]);
  },
  promiseResolve(id) {
    if (names.has(id)) log.push([names.get(id),'resolve']);
  },
}).enable();
let resolve;
const pending = new Promise(r=>{resolve=r});
function inspect(stage) {
  const id=executionAsyncId();
  log.push([stage,parent(id),parent(triggerAsyncId()),ids.get(executionAsyncResource())===id,
    store.getStore()]);
}
const child = store.run('then',() => pending.then(() => inspect('then')));
store.run('await', async () => {
  await pending;
  inspect('await');
});
store.run('resolver', resolve);
setImmediate(() => {
  hook.disable();
  console.log(JSON.stringify([parent(ids.get(pending)),parent(ids.get(child)),log]));
  Promise.resolve().then(() => {
    console.log(JSON.stringify([executionAsyncId(),triggerAsyncId()]));
    console.log('complete');
  });
});
