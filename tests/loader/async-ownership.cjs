'use strict';
const { register } = require('node:module');
const loader = `
  import { markAsUntransferable } from 'node:worker_threads';
  let store;
  export function load(url, context, next) {
    if (!url.startsWith('probe:')) return next(url, context);
    const kind = url.slice(6);
    if (kind.startsWith('read-')) {
      const info = [store.byteLength, store.detached];
      return { shortCircuit: true, format: 'module', source: 'export default ' + JSON.stringify(info) };
    }
    if (kind === 'dom') throw new DOMException('bad syntax', 'SyntaxError');
    if (kind === 'type') throw Object.assign(new TypeError('bad request'), { code: 'ERR_INPUT', extra: 'field' });
    if (kind === 'cause') throw new Error('wrapper', { cause: new RangeError('inner') });
    const bytes = new TextEncoder().encode('export default 42');
    const Store = kind.startsWith('shared') ? SharedArrayBuffer : ArrayBuffer;
    const pad = kind.includes('view') ? 2 : 0;
    store = new Store(bytes.length + 2 * pad);
    if (kind.includes('marked')) markAsUntransferable(store);
    const view = new Uint8Array(store, pad, bytes.length);
    view.set(bytes);
    return { shortCircuit: true, format: 'module', source: pad ? view : store };
  }
`;
register('data:text/javascript,' + encodeURIComponent(loader));
(async () => {
  for (const kind of ['bytes', 'view', 'marked', 'marked-view', 'shared', 'shared-view',
                      'shared-marked-view', 'dom', 'type', 'cause']) {
    try { console.log(kind, (await import('probe:' + kind)).default); }
    catch (e) {
      console.log(kind, JSON.stringify([e.name, e.code, e.message, e.extra, e.cause?.name, e.cause?.message,
                                        e instanceof Error, e instanceof DOMException, Object.keys(e)]));
    }
    console.log('store', JSON.stringify((await import('probe:read-' + kind)).default));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
