'use strict';
const { writeFileSync: put } = require('node:fs');
put('target.cjs', 'globalThis.guest = true; exports.one = 1;');
put('second.cjs', 'exports.one = 1;');
const statements = {
  many: 'import {first as z, second as a, third as k} from "./target.cjs";',
  reversed: 'import {zeta, alpha} from "./target.cjs";',
  named: 'import { two } from "./target.cjs";',
  renamed: 'import {one as x,two as y} from "./target.cjs";',
  multiline: 'import {\n two } from "./target.cjs";',
  reexport: 'export { two } from "./target.cjs";',
  quoted: 'import {"a-b" as test} from "./target.cjs";',
  together: 'import a, { one, two as y } from "./target.cjs";',
  second: 'import { one } from "./second.cjs";\nimport { two } from "./target.cjs";',
};
(async () => {
  for (const via of ['require', 'import']) {
    for (const [name, stmt] of Object.entries(statements)) {
      const file = './' + name + '-' + via + '.mjs';
      put(file, stmt);
      try {
        if (via === 'require') require(file);
        else await import(file);
      } catch (e) {
        console.log(via, name, e.name, JSON.stringify(e.message));
      }
    }
  }
  console.log('effects', globalThis.guest);
})().catch(e => { console.error(e); process.exitCode = 1; });
