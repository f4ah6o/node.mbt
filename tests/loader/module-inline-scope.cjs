'use strict';
const { writeFileSync, mkdirSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
for (const type of ['commonjs', 'module']) {
  mkdirSync(type);
  writeFileSync(type + '/package.json', JSON.stringify({ type }));
  const probe = 'console.log(typeof module,typeof require,typeof exports,typeof __dirname)';
  for (const prefix of ['', 'import fs from "node:fs";', 'await 0;']) {
    for (const evalArg of [true, false]) {
      const code = prefix + probe;
      const r = spawnSync(process.execPath, ['--no-warnings', ...(evalArg ? ['-e', code] : ['-'])],
                          { cwd: type, encoding: 'utf8', env: {}, input: evalArg ? '' : code });
      console.log(JSON.stringify([type, evalArg, prefix, r.status, r.signal, r.stdout, r.stderr]));
    }
  }
}
