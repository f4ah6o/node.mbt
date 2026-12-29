// Flags: --experimental-vfs
import { create } from 'node:vfs';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const v = create({ emitExperimentalWarning: false });
const generations = [];
const answer = (kind, ...values) => console.log(JSON.stringify([kind, ...values]));
for (let i = 0; i < 4; ++i) {
  v.writeFileSync('/dep.mjs', 'export const n=' + i);
  v.writeFileSync(
    '/index.mjs',
    "import {n} from './dep.mjs';export const val=n;export const original=import.meta.url;export const again=()=>import('./dep.mjs');"
  );
  v.writeFileSync('/child.cjs', 'module.exports={i:' + i + '}');
  v.writeFileSync('/leaf.json', JSON.stringify({ i }));
  const root = v.mount(),
    uri = pathToFileURL(root + '/').href;
  const js = await import(uri + 'index.mjs');
  const cjs = await import(uri + 'child.cjs');
  const json = await import(uri + 'leaf.json', { with: { type: 'json' } });
  answer(
    'mounted',
    i,
    js.val,
    js.original,
    js === (await import(uri + 'index.mjs')),
    (await js.again()).n,
    cjs.default.i,
    cjs.default === require(root + '/child.cjs'),
    json.default.i,
    json.default === require(root + '/leaf.json'),
    require(root + '/dep.mjs').n
  );
  generations.push(js);
  v.unmount();
  for (const f of ['dep.mjs', 'index.mjs', 'child.cjs']) {
    try {
      answer('unmounted', i, f, typeof (await import(uri + f)));
    } catch (e) {
      answer('error', i, f, e.name, e.code);
    }
  }
}
answer('retained', ...generations.map((x) => x.val));
console.log('done');
