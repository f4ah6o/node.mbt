'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { Worker, isMainThread } = require('node:worker_threads');

if (!isMainThread) {
  process.exit(7);
} else if (process.argv[2]) {
  Error.stackTraceLimit = 50;
  Error.prepareStackTrace = () => { throw new Error('Do not use a user stack formatter'); };
  switch (process.argv[2]) {
    case 'implicit': process.exitCode = 6; break;
    case 'explicit-nine': process.exit(9); break;
    case 'worker': {
      const worker = new Worker(__filename, { stderr: true });
      worker.stderr.on('data', chunk => process.stdout.write(chunk));
      worker.once('exit', code => { process.exitCode = code; });
      break;
    }
    case 'direct':
      process.reallyExit({ valueOf() { process.stdout.write('once'); return 4294967303; } });
      break;
    case 'overridden':
      process.reallyExit = code => { process.exitCode = code; };
      process.exit(2);
      break;
    case 'listener':
      process.on('exit', code => { process.exitCode = code + 1; });
      process.exit(4);
      break;
    default: process.exit(3);
  }
} else {
  for (const flags of [['--title='], ['--title', '-x'], ['--stack-trace-limit=']]) {
    const invalid = spawnSync(process.execPath, ['--trace-exit', ...flags, __filename], {
      argv0: 'synthetic', encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(invalid.error);
    assert.equal(invalid.status, 9);
    assert.equal(invalid.signal, null);
    assert.equal(invalid.stdout, '');
    assert.equal(invalid.stderr, 'synthetic: ' + flags[0] + ' requires an argument\n');
  }
  for (const [action, limit, status, warning, extra = []] of [
    ['implicit', '0', 6, false],
    ['explicit-nine', '0', 9, true],
    ['explicit', '0', 3, true],
    ['explicit', '-4', 3, true, ['--no-warnings']],
    ['explicit', '4294967296', 3, true],
    ['explicit', '0', 3, false, ['--no-trace-exit']],
    ['worker', '0', 7, true],
    ['listener', '0', 5, true],
    ['direct', '0', 7, true],
    ['overridden', '0', 2, false],
  ]) {
    const result = spawnSync(process.execPath, [
      '--trace-exit', '--stack-trace-limit=' + limit, ...extra, __filename, action,
    ], { encoding: 'utf8', timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, status);
    assert.equal(result.signal, null);
    assert.equal(result.stdout, action === 'direct' ? 'once' : '');
    const id = result.pid + (action === 'worker' ? ', thread:1' : '');
    const expected = '(node:' + id + ') WARNING: Exited the environment with code ' + status + '\n\n';
    assert.equal(result.stderr, warning ? expected : '');
    console.log(JSON.stringify([action, limit, result.status, result.stderr.replace(String(result.pid), 'PID')]));
  }
}
