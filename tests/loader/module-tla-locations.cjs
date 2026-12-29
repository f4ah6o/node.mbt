'use strict';
const { writeFileSync } = require('node:fs');
const norm = text => text.replaceAll(process.cwd(), '<cwd>');
const sources = {
  using: 'async function go(){await 1;}\n  await using held=null;\nawait 2;',
  combo: '/*await */ async function a(){await 3;}\n' +
    'if (false) { await 4; } const p = await await a(); for await (const v of []) {}',
  lines: '\tlet str="😃";\t await 4;\r\n  for await (const it of []){}',
  raw: 'let value = 42;\rawait 0;\u2028await 1;',
  shared: 'import "./using.mjs"; import "./combo.mjs"; import "./lines.mjs"; await 9;',
  nested: 'import "./shared.mjs";import "./lines.mjs";import "./combo.mjs";',
  cycle1: 'import "./cycle2.mjs";await 9;',
  cycle2: 'import "./cycle1.mjs";\nawait 0;',
  indirect: 'export * from "./cycle1.mjs";',
  noAwait: 'async function go() {await 1;} export const key="await";',
};
for (const [name, text] of Object.entries(sources))
  writeFileSync(name + '.mjs', 'globalThis.executed=true;\n' + text);

for (const name of Object.keys(sources)) {
  try {
    const ns = require('./' + name + '.mjs');
    console.log(name, 'return', ns.key);
  } catch (e) {
    const loc = e.topLevelAwaitLocations;
    console.log(norm(JSON.stringify([
      name, e.name, e.code, e.message, e.requireStack, Object.keys(e),
      Object.getOwnPropertyDescriptor(e, 'topLevelAwaitLocations'),
      loc?.every(x => Object.getPrototypeOf(x) === null), globalThis.executed,
    ])));
  }
}
