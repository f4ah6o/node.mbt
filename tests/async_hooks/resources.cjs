'use strict';
const hooks = require('node:async_hooks');
const { EventEmitterAsyncResource } = require('node:events');
const store = new hooks.AsyncLocalStorage();
const log = [], selected = new Set();
const root = hooks.executionAsyncId();
const hook = hooks.createHook({
  init(id,type,trigger,resource) {
    if (type === 'record') {
      selected.add(id);
      log.push(['init', trigger === root, resource instanceof hooks.AsyncResource]);
    }
  },
  before(id) { if (selected.has(id)) log.push('before'); },
  after(id) { if (selected.has(id)) log.push('after'); },
  destroy(id) { if (selected.has(id)) log.push('destroy'); },
}).enable();
const resource = store.run('create',()=>new hooks.AsyncResource('record',{requireManualDestroy:true}));
const result = store.run('dispatch',()=>{
  const inner = resource.runInAsyncScope(function (n) {
    return [this.id,n,store.getStore(),hooks.executionAsyncId()===resource.asyncId(),
      hooks.executionAsyncResource()===resource,hooks.triggerAsyncId()===root];
  },{id:'thisArg'},7);
  const fn = resource.bind(function (x) {return [x,this.name,store.getStore()]});
  return [inner,fn.call({name:'bound'},1),store.getStore()];
});
console.log(JSON.stringify(result));
resource.emitDestroy();
const ee = store.run('origin',()=>new EventEmitterAsyncResource({name:'notify'}));
ee.on('evt',function (n) {
  console.log(JSON.stringify([n,this===ee,store.getStore(),hooks.executionAsyncId()===ee.asyncId,
    hooks.executionAsyncResource()===ee.asyncResource,ee.asyncResource.eventEmitter===ee]));
});
store.run('caller',()=>ee.emit('evt',99));
ee.emitDestroy();
setImmediate(()=>{
  hook.disable();
  console.log(JSON.stringify(log));
  console.log('complete');
});
