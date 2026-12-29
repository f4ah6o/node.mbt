import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
const { getOptionValue } = createRequire(import.meta.url)('internal/options');
for (const flag of ['--entry-url', '--no-entry-url', '--experimental-import-meta-resolve',
                    '--no-experimental-import-meta-resolve']) {
  console.log(flag, process.allowedNodeEnvironmentFlags.has(flag), getOptionValue(flag));
}
const resolve = import.meta.resolve;
console.log(JSON.stringify([Reflect.ownKeys(import.meta), resolve.name, resolve.length,
  Object.hasOwn(resolve, 'prototype'), Object.values(Object.getOwnPropertyDescriptors(import.meta))
    .map(item => [item.writable, item.configurable, item.enumerable])]));
const original = import.meta.url;
import.meta.url = 'dummy:changed';
const local = pathToFileURL('sub/parent.mjs');
for (const parent of [undefined, null, local, local.href, 'data:text/javascript,export{}',
                      'assets://host/a/source', 'relative', 13, {}]) {
  for (const key of ['path', 'node:fs', './a?x#y', '../sibling', original,
                     'data:text/plain,abc', 'assets:part', 'missing-package',
                     './foo%2fbar', 'file://host/a.js', new URL('node:path'), Symbol()]) {
    try { console.log(JSON.stringify(['ok', resolve(key, parent)])); }
    catch (e) { console.log(JSON.stringify([e.name, e.code, e.message, e.url, e.input])); }
  }
}
