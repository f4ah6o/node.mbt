import { AsyncLocalStorage } from 'node:async_hooks';
import { Readable } from 'node:stream';

const log = value => console.log(JSON.stringify(value));
for (const Stack of [DisposableStack, AsyncDisposableStack]) {
  const async = Stack === AsyncDisposableStack;
  const dispose = async ? Symbol.asyncDispose : Symbol.dispose;
  const stack = new Stack();
  const entries = [];
  const resource = {
    get [Symbol.dispose]() {
      entries.push('lookup');
      return function () { entries.push(['resource', this === resource]); };
    },
  };
  log([Object.prototype.toString.call(stack), stack.disposed,
       stack[dispose] === (async ? stack.disposeAsync : stack.dispose)]);
  log([stack.use(resource) === resource, stack.use(null), stack.use(undefined)]);
  Object.defineProperty(resource, Symbol.dispose, { value() { entries.push('changed'); } });
  log(stack.adopt(7, function (v) { entries.push(['adopt', this === undefined, v]); }));
  stack.defer(function () { entries.push(['defer', this === undefined]); });
  if (async) stack.use({
    [Symbol.dispose]() { entries.push('sync'); },
    async [Symbol.asyncDispose]() { await Promise.resolve(); entries.push('async'); },
  });
  const moved = stack.move();
  log([stack.disposed, moved.disposed, entries.slice()]);
  for (const op of ['move','use','adopt','defer']) {
    try { stack[op](); } catch (err) { log([op,err.name]); }
  }
  await stack[dispose]();
  await moved[dispose]();
  await moved[dispose]();
  log([moved.disposed,entries]);
  const errors = new Stack();
  errors.defer(() => { throw 'first'; });
  errors.defer(() => { throw undefined; });
  errors.defer(() => { throw 'third'; });
  try { await errors[dispose](); } catch (err) {
    log([err instanceof SuppressedError, err.error, err.suppressed instanceof SuppressedError,
         err.suppressed.error === undefined, err.suppressed.suppressed]);
  }
}

const store = new AsyncLocalStorage({ defaultValue:'base' });
const records = [];
{
  await using stack = new AsyncDisposableStack();
  stack.use(store.withScope('resource'));
  const stream = stack.use(new Readable({ read() {} }));
  stream.on('error', err => records.push(err.name));
  stream.on('close', () => records.push('closed'));
  stack.defer(async () => { await Promise.resolve(); records.push(store.getStore()); });
}
log([records,store.getStore()]);
console.log('complete');
