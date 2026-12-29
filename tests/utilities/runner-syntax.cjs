'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('node:test');
const { pathToFileURL } = require('node:url');
const { Script } = require('node:vm');

const cwd = fs.mkdtempSync(path.resolve('statements-'));
const samples = [
  'if /* continued */ λ {}', 'if \\u0061bc {}', 'if 0x12 {}', 'if "text" {}',
  'if `value` {}', 'if enum {}', 'if async {}', 'if class {}', 'if #secret {}',
  'if let {}', '"use strict"; if let {}', 'if \\u0069f {}', 'if => {}', 'if',
  'while false {}', 'while (true', 'switch (value next) {}', 'switch null {}',
  'do {} while item', 'do {} while (false;', 'for item of data {}', 'if (',
];

function describe(error) {
  assert(error instanceof SyntaxError);
  return [error.name, error.code, error.message];
}

async function check() {
  const files = [];
  for (const source of samples) {
    const file = path.join(cwd, 'statement-' + files.length + '.mjs');
    files.push(file);
    fs.writeFileSync(file, source);
    let scriptError;
    assert.throws(() => new Script(source), error => {
      scriptError = describe(error);
      return true;
    });
    let moduleError;
    try {
      await import(pathToFileURL(file));
    } catch (error) {
      moduleError = describe(error);
    }
    assert(moduleError);
    console.log(JSON.stringify([source, scriptError, moduleError]));
  }

  // Exercise the in-process runner independently of the module cache.
  const file = path.join(cwd, 'run.mjs');
  fs.writeFileSync(file, 'export function f() { while (value next) {} }');
  const events = [];
  for await (const { type, data } of run({ files: [file], isolation: 'none' })) {
    if (type === 'test:enqueue' || type === 'test:fail') {
      assert.equal(data.file, file);
      events.push([type, data.details?.error?.toString()]);
    }
  }
  assert.deepEqual(events.map(e => e[0]), ['test:enqueue', 'test:fail']);
  console.log(JSON.stringify(events));

  const valid = 'let n = 0; if (1) n++; while (n < 2) n++; do { n++ } while (false); ' +
    'for (const value of [2, 3]) n += value; switch (n) { case 8: n++; }';
  assert.equal(new Script(valid + 'n').runInNewContext(), 9);
  const ok = path.join(cwd, 'valid.mjs');
  fs.writeFileSync(ok, valid + 'export default n');
  assert.equal((await import(pathToFileURL(ok))).default, 9);
}
check().finally(() => fs.rmSync(cwd, { recursive: true, force: true }));
