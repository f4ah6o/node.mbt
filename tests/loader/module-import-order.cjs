'use strict';
const { writeFileSync } = require('node:fs');
const { registerHooks } = require('node:module');
writeFileSync('leaf.mjs', 'console.log("leaf")');
writeFileSync('root.mjs', 'import "./leaf.mjs"; console.log("root"); export default 4');
writeFileSync('value.txt', 'line');
process.on('warning', w => console.log('warning', w.name, w.message));
const hook = registerHooks({
  resolve(id, context, next) { console.log('resolve', id); return next(id, context); },
  load(url, context, next) { console.log('load', url.split('/').pop()); return next(url, context); },
});
function schedule(name) {
  process.nextTick(() => console.log(name, 'tick'));
  queueMicrotask(() => console.log(name, 'micro'));
}
(async () => {
  schedule('before');
  const a = import('./value.txt', { with: { type: 'text' } });
  const b = import('./root.mjs');
  const c = import('./root.mjs');
  hook.deregister();
  schedule('after');
  console.log('sync');
  const [text, js, again] = await Promise.all([a, b, c]);
  console.log('done', text.default, js.default, js === again);
})().catch(error => { console.error(error); process.exitCode = 1; });
