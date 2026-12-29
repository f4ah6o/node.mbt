import { register } from 'node:module';
import { writeFileSync } from 'node:fs';
writeFileSync('prefix.mjs', `
  export function resolve(key, context, next) {
    if (key.startsWith('helper:')) key = './' + key.slice(7) + '.mjs';
    return next(key, context);
  }
`);
writeFileSync('one.mjs', 'export default "assets://example.invalid/lib/entry.mjs"');
writeFileSync('two.mjs', 'export default "export default 42"');
writeFileSync('bundle.mjs', `
  export async function resolve(key, context, next) {
    if (key !== 'bundle') return next(key, context);
    return next((await import('helper:one')).default, context);
  }
  export async function load(url, context, next) {
    if (!url.startsWith('assets:')) return next(url, context);
    const source = url.endsWith('/entry.mjs') ?
      "export { default } from './sub.mjs'" : (await import('helper:two')).default;
    return { shortCircuit: true, format: 'module', source };
  }
`);
register('./prefix.mjs', import.meta.url);
register('./bundle.mjs', import.meta.url);
const loaded = await import('bundle');
const expected = Object.defineProperty({ __proto__: null, default: 42 }, Symbol.toStringTag, { value: 'Module' });
const { isDeepStrictEqual, types } = await import('node:util');
console.log(loaded.default, loaded === await import('bundle'), isDeepStrictEqual(loaded, expected),
            types.isModuleNamespaceObject(loaded), types.isModuleNamespaceObject(expected));
