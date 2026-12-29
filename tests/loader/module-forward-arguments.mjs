import { register } from 'node:module';
import { writeFileSync } from 'node:fs';

writeFileSync('base.mjs', `
  export function resolve(s, c, next) { return next(s, c); }
  export function load(s, c, next) { return next(s, c); }
`);
writeFileSync('active.mjs', `
  let resolved;
  async function probe(next, value) {
    const observations = [next.name, next.length, typeof next.prototype];
    for (const args of [[42], [null], [undefined], [value], ['node:fs', 123],
                        ['node:fs', []], ['node:fs', null], ['node:fs', 'no'],
                        ['node:fs', false], ['node:path', 0]]) {
      try {
        const field = await next(...args);
        observations.push(['ok', field.format, field.url ?? field.responseURL]);
      } catch (e) {
        observations.push([e.name, e.code, e.message]);
      }
    }
    return observations;
  }
  export async function resolve(key, context, next) {
    if (key !== 'virtual:input') return next(key, context);
    resolved = await probe(next, 'node:path');
    return { url: key, format: 'module', shortCircuit: true };
  }
  export async function load(url, context, next) {
    if (url !== 'virtual:input') return next(url, context);
    const loaded = await probe(next, 'bad');
    return { format: 'module', shortCircuit: true,
             source: 'export default ' + JSON.stringify([resolved, loaded]) };
  }
`);
if (process.argv[2] === 'chain') register('./base.mjs', import.meta.url);
register('./active.mjs', import.meta.url);
console.log(JSON.stringify((await import('virtual:input')).default));
