'use strict';
const { register } = require('node:module');
const { writeFileSync } = require('node:fs');
writeFileSync('view-loader.mjs', `
  const source = 'export default "λ";';
  function data(source, kind) {
    const bytes = new TextEncoder().encode(source);
    const pad = kind === 'shared' ? 0 : 3;
    const Store = kind.startsWith('shared') ? SharedArrayBuffer : ArrayBuffer;
    const buffer = new Store(bytes.length + 2 * pad);
    const body = new Uint8Array(buffer, pad, bytes.length);
    body.set(bytes);
    if (kind === 'shared') return buffer;
    if (kind === 'data' || kind === 'shared-data') return new DataView(buffer, pad, bytes.length);
    return body;
  }
  export function load(url, context, next) {
    if (!url.startsWith('virtual:')) return next(url, context);
    const [format, kind] = url.slice('virtual:'.length).split('/');
    const input = format === 'json' ? '{"str":"雪"}' : source;
    return { shortCircuit: true, format, source: data(input, kind) };
  }
`);
register('./view-loader.mjs', require('node:url').pathToFileURL(__filename));
(async () => {
  for (const kind of ['shared', 'data', 'view', 'shared-data', 'shared-view']) {
    for (const type of ['module', 'json', 'text']) {
      const url = 'virtual:' + type + '/' + kind;
      const options = type === 'module' ? {} : { with: { type } };
      try {
        const ns = await import(url, options);
        console.log(JSON.stringify([url, ns.default, ns === await import(url, options)]));
      } catch (e) { console.log(url, e.name, e.code, e.message); }
    }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
