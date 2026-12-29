'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const cwd = fs.mkdtempSync(path.resolve('interrupt-'));
const files = ['one.cjs', 'two.cjs', 'three.cjs'];
const write = (name, data) => fs.writeFileSync(path.join(cwd, name), data);
try {
  for (const name of files) {
    write(name, `
      require('node:fs').appendFileSync('executed', '${name} ');
      require('node:test')('check', () => { throw new Error('stop'); });
    `);
  }
  write('report.cjs', `
    module.exports = async function* (stream) {
      for await (const { type, data } of stream) {
        if (type === 'test:fail') {
          yield data.details.error.cause.message + '\\n';
          if (process.env.INTERRUPT) process.emit(process.env.INTERRUPT);
        } else if (type === 'test:interrupted') {
          yield JSON.stringify(data.tests.map(({ name, line, column, nesting }) =>
            [name, line, column, nesting])) + '\\n';
        }
      }
    };
  `);
  for (const signal of ['SIGINT', 'SIGTERM', '']) {
    write('executed', '');
    const result = spawnSync(process.execPath, [
      '--test', '--test-concurrency=1', '--test-reporter=./report.cjs', ...files
    ], { cwd, env: { ...process.env, INTERRUPT: signal }, encoding: 'utf8', timeout: 4000 });
    const seen = fs.readFileSync(path.join(cwd, 'executed'), 'utf8');
    assert.equal(seen, signal ? 'one.cjs ' : [...files].sort().join(' ') + ' ');
    assert.equal(result.status, 1);
    assert.equal(result.signal, null);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, signal ? 'stop\n[["one.cjs",1,1,0]]\n' : 'stop\nstop\nstop\n');
    console.log(JSON.stringify([signal, seen, result.status, result.stdout]));
  }
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}
