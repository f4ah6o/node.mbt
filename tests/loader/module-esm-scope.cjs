'use strict';
const { mkdirSync, writeFileSync } = require('node:fs');
mkdirSync('pkg');
writeFileSync('pkg/package.json', '{"type":"module"}');
const modes = [
  ['import', 'js', ''], ['require', 'js', ''],
  ['import', 'js', '?x=42#hi'], ['import', 'mjs', ''],
];
(async () => {
  for (const key of ['module', 'require', 'exports', '__filename', '__dirname', 'other']) {
    for (const [via, ext, query] of modes) {
      const spec = './pkg/' + key + '-' + via + '.' + ext;
      writeFileSync(spec, key + ';');
      try {
        if (via === 'import') await import(spec + query);
        else require(spec);
      } catch (e) {
        console.log(key, via, ext, query, e.name,
          JSON.stringify(e.message.replaceAll(process.cwd(), '<cwd>')), Object.keys(e).join(','));
      }
    }
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
