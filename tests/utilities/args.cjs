'use strict';
const { parseArgs } = require('node:util');
const options = {
  verbose: { type: 'boolean', short: 'v', default: true },
  json: { type: 'boolean', short: 'j' },
  indent: { type: 'string', short: 'i' },
  single: { type: 'boolean', short: '1' },
  tag: { type: 'string', short: 't', multiple: true, default: ['x'] },
  yaml: { type: 'string', default: '1.2' }
};
for (const args of [
  ['-j1i', '4', '--yaml=1.1', 'lex', '-tRed', '-t', 'Blue', '--', '-v'],
  ['--no-verbose', '--tag=x', '--tag=y', '-', '--', 'abc'], ['--indent='], ['--indent'],
  ['-i', '-v'], ['--json=0'], ['--unknown'], ['--__proto__=x'], ['--', 'test'],
  ['-t=foo'], ['-i-1'], ['--yaml', '--'], ['-jv', 'abc', 'xyz']
]) {
  for (const config of [{}, { allowPositionals: true, allowNegative: true }, { strict: false }]) {
    try {
      const parsed = parseArgs({ args, options, tokens: true, ...config });
      console.log(JSON.stringify([Object.getPrototypeOf(parsed.values) === null, parsed]));
    } catch (e) { console.log(JSON.stringify([e.name, e.code, e.message])); }
  }
}
