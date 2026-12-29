'use strict';
const { registerHooks } = require('node:module');
const hook = registerHooks({
  load(url, context, next) {
    if (!url.startsWith('data:custom/')) return next(url, context);
    const bytes = new Uint8Array([1, 239, 187, 191, 207, 128, 0, 255, 2]);
    const source = url.endsWith('str') ? '\ufeffhello' : bytes.subarray(1, -1);
    return { format: 'text', source, shortCircuit: true };
  },
});
const text = { with: { type: 'text' } };
(async () => {
  for (const url of [
    'data:custom/test,bytes', 'data:custom/test,str', 'data:text/plain,a+b?c#d',
    'data:,noMime', 'data:text/plain,%%5Z%2b%00%ff%ed%a0%80', 'data:text/plain;charset=us-ascii,%CF%80',
    'data:application/octet-stream;base64,YWJjAA==', 'data:text/plain;base64,QQ', 'data:text/plain;base64,A',
    'data:text/plain;base64,YQ%3D%3D', 'data:application/json;foo="test,",0',
  ]) {
    for (const attributes of [undefined, text, { with: { type: 'json' } }]) {
      try {
        const ns = await import(url, attributes);
        console.log(JSON.stringify([url, attributes, Object.keys(ns), ns.default]));
      } catch (e) { console.log(JSON.stringify([url, attributes, e.name, e.code, e.message])); }
    }
  }
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => hook.deregister());
