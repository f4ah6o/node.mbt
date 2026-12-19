// Run the built DSH Desktop host itself. A shutdown during startup is a
// supported IPC exchange and needs neither a profile nor a login.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const executable = resolve(process.argv[2]);
const entry = resolve(process.argv[3], 'apps/desktop-host/lib/index.js');
const extraArgs = process.argv.slice(4);
const executable_sha256 = createHash('sha256').update(readFileSync(executable)).digest('hex');
const temp = mkdtempSync(join(tmpdir(), 'node-mbt-dsh-host-'));
try {
  const argv = [...extraArgs, '--expose-internals', entry, temp, temp, ''];
  const child = spawn(executable, argv, {
    cwd: temp,
    env: {
      PATH: '/nonexistent',
      TMPDIR: temp,
      ELECTRON_RUN_AS_NODE: '1',
      DSH_HOME: temp,
      DSH_TELEMETRY_DISABLED: '1',
      XDG_CONFIG_HOME: temp,
      XDG_CACHE_HOME: temp,
      XDG_DATA_HOME: temp,
      XDG_STATE_HOME: temp,
    },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    timeout: 30000,
  });
  const messages = [];
  let started = false;
  child.on('message', message => {
    messages.push(message.type);
    if (message.type === 'starting' && !started) {
      started = typeof message.runId === 'string' && message.runId.length > 0;
      child.send({ type: 'shutdown' });
    }
  });
  const [code, signal] = await once(child, 'close');
  console.log(JSON.stringify({ executable, executable_sha256, argv, messages, started, code, signal }));
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.equal(started, true);
  assert.deepEqual(messages, ['starting', 'shutdown-complete']);
} finally {
  rmSync(temp, { force: true, recursive: true });
}
