'use strict';
const { writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
writeFileSync('auto.js', 'globalThis.seen=true;export const answer=42;');
writeFileSync('lex.js', 'globalThis.seen=true; const __filename="x";');
writeFileSync('entry.cjs', `
  const norm = s => s.replaceAll(process.cwd(), '<cwd>');
  (async () => {
    for (const file of ['auto', 'lex']) {
      globalThis.seen = false;
      for (const op of ['import', 'require']) {
        try {
          const spec = './' + file + '.js';
          const x = op === 'import' ? await import(spec) : require(spec);
          console.log(file, op, Object.keys(x), x.answer, globalThis.seen);
        } catch (e) {
          console.log(file, op, e.name, e.code, norm(e.message), globalThis.seen);
        }
      }
    }
  })();
`);
const detect = '--no-experimental-detect-module';
const disable = '--no-require-module';
for (const flags of [[], [detect], [disable], [detect, disable]]) {
  const r = spawnSync(process.execPath, ['--no-warnings', ...flags, 'entry.cjs'], {encoding:'utf8'});
  console.log(JSON.stringify([flags, r.status, r.signal, r.stdout, r.stderr]));
}
for (const name of ['require', 'module', 'exports', '__filename', '__dirname']) {
  const code = 'const ' + name + '=123;console.log(' + name + ',typeof require,typeof module,typeof exports);';
  for (const script of [true, false]) {
    const args = script ? ['--no-warnings', '-e', code] : ['--no-warnings', '-'];
    const r = spawnSync(process.execPath, args, {encoding:'utf8', input:script ? '' : code});
    console.log(JSON.stringify([name, script, r.status, r.stdout, r.stderr]));
  }
}
