import { register, registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';

// The default loader should honor a supplied source even if the file
// doesn't exist. Observe both the value and the public load result shape.
writeFileSync('hooks.mjs', `
  export function resolve(key, context, next) {
    if (!key.startsWith('virtual:')) return next(key, context);
    return { url: key, format: 'module', shortCircuit: true };
  }
  export function load(url, context, next) {
    if (!url.startsWith('virtual:')) return next(url, context);
    const [key, format] = JSON.parse(decodeURIComponent(url.slice(8)));
    const observe = r => {
      const data = [Object.keys(r), String(r.format), typeof r.source, String(r.source),
                    r.responseURL, Object.getPrototypeOf(r) === null];
      return { source: 'export default ' + JSON.stringify(data), format: 'module', shortCircuit: true };
    };
    const result = next(key, { format, source: '42' });
    return result?.then ? result.then(observe) : observe(result);
  }
`);
if (process.argv[2] === 'async') register('./hooks.mjs', import.meta.url);
else registerHooks(await import('./hooks.mjs'));
for (const key of ['node:fs', 'data:text/javascript,2', new URL('./missing.mjs', import.meta.url).href]) {
  for (const format of [null, 'module', 'commonjs', 'text']) {
    const spec = 'virtual:' + encodeURIComponent(JSON.stringify([key, format]));
    const { default: observation } = await import(spec);
    console.log(JSON.stringify([key, format, observation]));
  }
}
