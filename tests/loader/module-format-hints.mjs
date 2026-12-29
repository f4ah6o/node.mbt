import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';

writeFileSync('package.json', '{}');
writeFileSync('test.ts', 'export const n: number = 2;');
writeFileSync('test.cjs', 'module.exports = 3;');
writeFileSync('test.js', 'module.exports = 5;');
writeFileSync('test.mjs', 'export default 4;');
writeFileSync('test.odd', 'export default 4;');
registerHooks({
  resolve(key, context, next) {
    const result = next(key, context);
    console.log('resolve', key, JSON.stringify([Object.keys(result), result.url, String(result.format),
                                              Object.getPrototypeOf(result) === null]));
    return result;
  },
  load(url, context, next) {
    console.log('load', url, String(context.format));
    return next(url, context);
  },
});
for (const id of ['node:path', 'path', 'fs', 'node:missing', 'custom:abc',
                  'data:text/javascript,export%20default%201', 'data:text/plain,abc',
                  './test.js', './test.cjs', './test.mjs', './test.ts', './test.odd']) {
  try {
    const mod = await import(id);
    console.log('done', id, typeof mod.default);
  } catch (e) {
    console.log('error', id, e.code);
  }
}
