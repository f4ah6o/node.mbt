'use strict';
const { writeFileSync } = require('node:fs');
const { registerHooks } = require('node:module');
const source = '  \r\n{\n "s":"😺a';
const cases = [source, '"', '["text', '"a\\', '"a\\u', '"a\\u1rs"', '"\\a"', '"a\tb"',
  '"a\rb"', '"a\nb"', '["\ud800', '"\udc00', '"\u2028\u2029'];
const parse = url => import(url, { with: { type: 'json' } });
async function observe(read) {
  try { console.log('value', await read()); }
  catch (e) {
    console.log(JSON.stringify([e.name, e.code, e.message.replaceAll(process.cwd(), '<cwd>')]));
  }
}
(async () => {
  for (const input of cases) {
    await observe(() => JSON.parse(input));
    await observe(() => parse('data:application/json,' + encodeURIComponent(input)));
  }
  writeFileSync('broken.json', source);
  await observe(() => require('./broken.json'));
  for (const suffix of ['', '?query', '#fragment']) await observe(() => parse('./broken.json' + suffix));
  await observe(() => parse('data:application/json;base64,' + Buffer.from(source).toString('base64')));
  const hook = registerHooks({
    load() { return { format: 'json', source, shortCircuit: true }; },
  });
  try { await observe(() => parse('data:custom/json,body')); }
  finally { hook.deregister(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
