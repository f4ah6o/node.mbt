// A real Node parent opens the same IPC descriptor used by the Desktop host.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';

const executable = resolve(process.argv[2]);
const argv = ['-e', 'process.send({type:"sample",n:42})'];
const child = spawn(executable, argv, {
  cwd: process.cwd(),
  env: { PATH: '/nonexistent', TMPDIR: process.cwd() },
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  timeout: 10000,
});
const messages = [];
const stdout = [];
const stderr = [];
child.on('message', message => messages.push(message));
child.stdout.on('data', chunk => stdout.push(chunk));
child.stderr.on('data', chunk => stderr.push(chunk));
const [code, signal] = await once(child, 'close');
console.log(JSON.stringify({ executable, argv, messages, code, signal,
  stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }));
assert.equal(signal, null);
assert.equal(code, 0);
assert.deepEqual(messages, [{ type: 'sample', n: 42 }]);
