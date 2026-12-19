import { AsyncLocalStorage, createHook, executionAsyncResource, asyncWrapProviders } from 'node:async_hooks';
import { once } from 'node:events';
import * as zlib from 'node:zlib';

const log = value => console.log(JSON.stringify(value));
log([Object.getPrototypeOf(asyncWrapProviders) === null, Object.isFrozen(asyncWrapProviders),
     Object.entries(asyncWrapProviders)]);

const store = new AsyncLocalStorage({ defaultValue:'root' });
const contexts = [], calls = [];
let handle;
const hook = createHook({
  init(id,type,trigger,resource) {
    if (type === 'ZLIB') {
      handle = resource;
      contexts.push(store.getStore());
    }
  },
}).enable();
const gzip = store.run('create',() => zlib.createGzip());
log([contexts,handle === gzip._handle]);
const closed = once(gzip,'close');
store.run('listen',() => {
  for (const name of ['data','prefinish','finish','end','close']) {
    gzip.on(name,() => calls.push([name,store.getStore(),executionAsyncResource() === handle]));
  }
});
store.run('write',() => gzip.write('a',() => calls.push(['write',store.getStore()])));
store.run('last',() => gzip.end('b',() => calls.push(['end-callback',store.getStore()])));
await closed;
hook.disable();
log(calls);
log(await Promise.all(['gzip','deflateRaw','brotliCompress','gunzip'].map(op =>
  store.run(op,() => new Promise(resolve => {
    zlib[op]('input', (err, value) => resolve([store.getStore(), !!err, Buffer.isBuffer(value)]));
  })))));
log(store.getStore());
console.log('complete');
