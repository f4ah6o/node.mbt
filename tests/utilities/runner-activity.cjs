'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('node:test');

const fixtures = {
  late: "test('late', () => { setImmediate(() => { throw Error('late failure'); }); });",
  active: "test('active', () => new Promise(() => setImmediate(() => { throw Error('active failure'); })));",
  hook: "beforeEach(() => { setTimeout(() => Promise.reject(Error('hook failure')), 20); });\ntest('hook', () => {});",
  clean: "test('clean', () => { setImmediate(() => Promise.reject('handled').catch(() => {})); });",
};

function listeners() {
  return ['uncaughtException', 'unhandledRejection', 'beforeExit'].map(name => process.listenerCount(name));
}
async function collect(isolation, name) {
  const file = name + '.cjs';
  fs.writeFileSync(file, "const { test, beforeEach } = require('node:test');\n" + fixtures[name]);
  const original = listeners();
  const events = [];
  for await (const { type, data } of run({ files: [file], isolation })) {
    if (type === 'test:diagnostic') {
      if (data.message.startsWith('Error:')) events.push([type, data.message]);
    } else if (type === 'test:summary') {
      const { tests, passed, failed, cancelled } = data.counts;
      events.push([type, data.success, tests, passed, failed, cancelled]);
    } else if (type === 'test:plan') {
      events.push([type, data.count]);
    } else {
      const error = data.details?.error;
      events.push([type, data.name, error?.message, error?.code, error?.failureType, error?.cause?.message]);
    }
  }
  assert.deepEqual(listeners(), original);
  console.log(JSON.stringify(events));
}

if (process.argv[2]) {
  collect(process.argv[2], process.argv[3]);
} else {
  const cwd = fs.mkdtempSync(path.resolve('activity-'));
  try {
    // Registration and early callback failures reach the fatal handler
    // before an ordinary test can run. They must not become late diagnostics.
    for (const statement of [
      "throw Error('bootstrap error')",
      "process.nextTick(() => { throw Error('bootstrap error'); })",
      "queueMicrotask(() => { throw Error('bootstrap error'); })",
    ]) {
      const source = "require('node:test')('ready', () => {}); " + statement;
      const result = spawnSync(process.execPath, ['-e', source], { cwd, encoding: 'utf8', timeout: 5000 });
      assert.equal(result.status, 7);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /^Error: bootstrap error$/m);
      console.log(JSON.stringify([statement, result.status]));
    }
    const invalid = spawnSync(process.execPath, ['-e',
      "require('node:test')('invalid', { tags: ['or'] }, () => {})",
    ], { cwd, encoding: 'utf8', timeout: 5000 });
    assert.equal(invalid.status, 7);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /^TypeError \[ERR_INVALID_ARG_VALUE\]: .*options\.tags\[0\]/m);
    console.log(JSON.stringify(['registration', invalid.status]));

    for (const isolation of ['process', 'none']) {
      for (const name of Object.keys(fixtures)) {
        const late = name === 'late' || name === 'hook';
        const failedFile = late && isolation === 'process';
        const result = spawnSync(process.execPath, [__filename, isolation, name], {
          cwd, encoding: 'utf8', timeout: 5000,
        });
        assert.equal(result.signal, null);
        assert.equal(result.stderr, '');
        assert.equal(result.status, late && isolation === 'none' ? 1 : 0);
        const events = JSON.parse(result.stdout);
        assert.deepEqual(events.at(-1), ['test:summary', name === 'clean',
          failedFile ? 2 : 1, name === 'active' ? 0 : 1, failedFile || name === 'active' ? 1 : 0, 0]);
        const diagnostics = events.filter(([type]) => type === 'test:diagnostic');
        assert.equal(diagnostics.length, Number(late));
        if (late) {
          const message = diagnostics[0][1];
          assert.match(message, name === 'hook' ? /hook "beforeEach" at hook\.cjs:2:1/ : /Test "late" at late\.cjs:2:1/);
          assert(message.includes(name === 'hook' ? 'unhandledRejection' : 'uncaughtException'));
        }
        console.log(JSON.stringify([isolation, name, result.status, events]));
      }
    }
    // A nested run awaiting its own beforeExit must finish before
    // the parent test decides its remaining promises are abandoned.
    fs.writeFileSync(path.join(cwd, 'inner.cjs'), "require('node:test')('inner', () => {});");
    fs.writeFileSync(path.join(cwd, 'outer.cjs'), `
      const { test, run } = require('node:test');
      test('outer', async () => {
        const passed = [];
        for await (const { type, data } of run({ files: ['inner.cjs'], isolation: 'none' })) {
          if (type === 'test:pass') passed.push(data.name);
        }
        require('node:assert/strict').deepEqual(passed, ['inner']);
      });
    `);
    const nested = spawnSync(process.execPath, ['--test-reporter=dot', 'outer.cjs'], {
      cwd, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(nested.status, 0);
    assert.equal(nested.stderr, '');
    assert.equal(nested.stdout, '.\n');
    console.log(JSON.stringify(['nested', nested.status, nested.stdout]));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}
