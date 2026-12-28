'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { parseEnv } = require('node:util');
const { loadEnvFile, env } = require('node:process');
assert.equal(loadEnvFile.length, 0);
const content = [
  'A=one', 'A=last', 'export    B ="with\\nnewline" ignored',
  "C='literal\\n#value'", 'D=`multi', 'line`', 'E=${A}', 'F=x # tail',
  'G="unclosed#literal', 'H=', 'export J=', 'K=tail\r',
].join('\n');
const parsed = parseEnv(content);
assert.equal(Object.getPrototypeOf(parsed), null);
console.log(JSON.stringify(parsed));
assert.equal(parsed.G, '"unclosed#literal');
assert.equal(parsed['export J'], '');
assert.equal(parsed.B, 'with\nnewline');
assert.equal(parsed.C, 'literal\\n#value');
assert.equal(parsed.D, 'multi\nline');
assert.equal(parsed.E, '${A}');
const unicode = parseEnv('\u{1F4BE}=wide\n\uE100=bmp\n\uD800=first\n\uDC00=last\nx=\uDFFF');
assert.deepEqual(Object.keys(unicode), ['x', '\uE100', '\uFFFD', '\u{1F4BE}']);
assert.equal(unicode['\uFFFD'], 'last');
assert.equal(unicode.x, '\uFFFD');
console.log(JSON.stringify(unicode));
const original = env.TEST_VALUE;
env.EMPTY = '';
fs.mkdirSync('folder');
const names = [undefined, null, 'values.env', Buffer.from('values.env'),
  Uint8Array.from(Buffer.from('values.env')), pathToFileURL('values.env')];
for (const [i, path] of names.entries()) {
  const key = 'TEST_KEY_' + i;
  fs.writeFileSync(path == null ? '.env' : 'values.env',
    key + '=first\n' + key + '=last\nEMPTY=override\nTEST_VALUE=override\n');
  assert.equal(loadEnvFile(path), undefined);
  assert.equal(env[key], 'last');
  assert.equal(env.TEST_VALUE, original);
  assert.equal(env.EMPTY, '');
}
fs.writeFileSync('later.env', 'NODE_OPTIONS=--no-warnings\n__proto__=text\n');
const count = process.listenerCount('warning');
loadEnvFile('later.env');
assert.equal(env.NODE_OPTIONS, '--no-warnings');
assert.equal(process.listenerCount('warning'), count);
assert.equal(env.__proto__, 'text');
for (const bad of ['missing.env', Buffer.from('missing.env'), './folder', {},
                   new URL('https://invalid.example/file'), 'x\0y', true]) {
  assert.throws(() => loadEnvFile(bad), error => {
    console.log(JSON.stringify([error.name, error.code, error.message, error.syscall, error.path]));
    return true;
  });
}
console.log('loaded', names.length, env.EMPTY, env.TEST_VALUE, env.__proto__);
