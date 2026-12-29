'use strict';
const { writeFileSync } = require('node:fs');

(async () => {
  const modules = {
    cjs: 'exports.value = 17;',
    js: 'exports.value = 17;',
    ts: 'exports.value = 17;',
    cts: 'exports.value = 17;',
    'd.ts': 'export type RecordType = { field: string };',
    'empty.ts': '',
    mts: 'export const value = 17;',
    mjs: 'export const value = 17;',
    'empty.js': '',
  };
  for (const [suffix, source] of Object.entries(modules)) {
    const leaf = './leaf.' + suffix;
    writeFileSync(leaf, source);
    for (const mode of ['import', 'require', 'nested']) {
      const entry = './entry-' + mode + '-' + suffix + '.mjs';
      writeFileSync(entry, 'import { absent as alias } from "' + leaf + '";');
      const root = entry + '.mjs';
      writeFileSync(root, 'import "' + entry + '";');
      try {
        if (mode === 'require') require(entry);
        else await import(mode === 'nested' ? root : entry);
        console.log('loaded', mode, suffix);
      } catch (e) { console.log(JSON.stringify([suffix, mode, e.name, e.code, e.message])); }
    }
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
