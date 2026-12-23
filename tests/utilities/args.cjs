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
// allowNegative applies to strict parsing as well, and a valueless --no-X
// token is stored as X: false even when an option named no-X exists.
for (const [args, optionSet, config] of [
  [['--no-color'], { color: { type: 'boolean' }, 'no-color': { type: 'boolean' } },
    { allowNegative: true, tokens: true }],
  [['--no-color'], { 'no-color': { type: 'boolean' } }, { allowNegative: true }],
  [['--no-color'], { 'no-color': { type: 'boolean' } }, { strict: false, allowNegative: true }],
  [['--no-color'], { 'no-color': { type: 'boolean' } }, { allowNegative: true, tokens: true }],
  [['-c'], { 'no-cache': { type: 'boolean', short: 'c' } }, { allowNegative: true, tokens: true }],
  [['--no-color=red'], { 'no-color': { type: 'boolean' }, color: { type: 'boolean' } },
    { allowNegative: true }],
  [['--no-color'], { 'no-color': { type: 'string' } }, { allowNegative: true }],
  [['--no-__proto__'], {}, { strict: false, allowNegative: true }],
  [['--a"b'], {}, { allowPositionals: true }]
]) {
  try {
    console.log(JSON.stringify(parseArgs({ args, options: optionSet, ...config })));
  } catch (e) { console.log(JSON.stringify([e.name, e.code, e.message])); }
}
