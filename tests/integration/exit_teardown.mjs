// Reproduce and verify clean QuickJS teardown (with gc_obj_list and weakref_list
// assertions enabled) across:
//   1. Normal event-loop exit (timers, HTTP server, SQLite, Zstd, WeakRef)
//   2. Explicit process.exit(0) and process.exit(7) synchronously and from callbacks
//   3. IPC child process receiving a shutdown message and calling process.exit(0)
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';

const runtime = resolve(process.argv[2]);
const extraArgs = process.argv.slice(3);

function assertCleanStderr(name, stderr) {
  assert.ok(
    !/uv_loop_close returned (?!0\b)/.test(stderr),
    `[${name}] uv_loop_close reported an unreleased handle\nstderr:\n${stderr}`,
  );
  assert.ok(
    !/nm-leak:/.test(stderr),
    `[${name}] QuickJS leak diagnostics emitted\nstderr:\n${stderr}`,
  );
  assert.ok(
    !/Assertion\s+`.*'\s+failed|SIGABRT|Aborted/i.test(stderr),
    `[${name}] assertion/abort text emitted\nstderr:\n${stderr}`,
  );
}

function runCase(name, code, expectedCode = 0, marker = null) {
  const res = spawnSync(runtime, [...extraArgs, '-e', code], {
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(
    res.signal,
    null,
    `[${name}] terminated by signal ${res.signal}\nstderr:\n${res.stderr}`,
  );
  assert.equal(
    res.status,
    expectedCode,
    `[${name}] expected exit ${expectedCode}, got ${res.status}\nstderr:\n${res.stderr}`,
  );
  assertCleanStderr(name, res.stderr);
  if (marker !== null) {
    assert.ok(
      res.stdout.includes(marker),
      `[${name}] async test body did not reach completion marker ${marker}\nstdout:\n${res.stdout}`,
    );
  }
  return res;
}

// 1. Normal exit with active HTTP server closed, Zstd, SQLite, WeakRef
runCase(
  'normal-exit-http-sqlite-zstd-weakref',
  `
  const fs = require('node:fs');
  const http = require('node:http');
  const zlib = require('node:zlib');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE t (k TEXT); INSERT INTO t VALUES ('ok')");
  const obj = { tag: 'weak' };
  const wr = new WeakRef(obj);
  const compressed = zlib.zstdCompressSync(Buffer.from('hello teardown'));
  const decompressed = zlib.zstdDecompressSync(compressed).toString();
  if (decompressed !== 'hello teardown' || !wr.deref()) process.exit(99);
  const srv = http.createServer((req, res) => res.end('ok'));
  srv.listen(0, '127.0.0.1', () => {
    const port = srv.address().port;
    http.get('http://127.0.0.1:' + port + '/', res => {
      res.resume();
      res.on('end', () => {
        srv.close(() => {
          db.close();
          fs.writeSync(1, 'NORMAL_EXIT_DONE\\n');
        });
      });
    });
  });
  `,
  0,
  'NORMAL_EXIT_DONE',
);

// 2a. Explicit synchronous process.exit(0) & process.exit(7)
runCase('explicit-exit-sync-0', 'process.exit(0);', 0);
runCase('explicit-exit-sync-7', 'process.exit(7);', 7);

// 2b. Explicit process.exit(0) while HTTP server + timers + SQLite + WeakRef are still open
runCase(
  'explicit-exit-with-open-handles',
  `
  const fs = require('node:fs');
  const http = require('node:http');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE t (x INT)');
  const wr = new WeakRef({ a: 1 });
  const srv = http.createServer((req, res) => res.end('ok'));
  setInterval(() => {}, 1000);
  srv.listen(0, '127.0.0.1', () => {
    setTimeout(() => {
      fs.writeSync(1, 'OPEN_HANDLES_EXIT_DONE\\n');
      process.exit(0);
    }, 20);
  });
  `,
  0,
  'OPEN_HANDLES_EXIT_DONE',
);

// 3. IPC child exiting on shutdown message (DSH Host shutdown pattern)
const childScript = `
const http = require('node:http');
const srv = http.createServer((req, res) => res.end('ok'));
const timer = setInterval(() => {}, 1000);
srv.listen(0, '127.0.0.1', () => {
  process.send({ type: 'ready', port: srv.address().port });
});
process.on('message', msg => {
  if (msg && msg.type === 'shutdown') {
    clearInterval(timer);
    srv.close(() => {
      process.send({ type: 'shutdown-complete' }, () => process.exit(0));
    });
  }
});
`;

const child = spawn(runtime, [...extraArgs, '-e', childScript], {
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  timeout: 20000,
});
const stderrChunks = [];
child.stderr.on('data', c => stderrChunks.push(c));
const messages = [];
child.on('message', msg => {
  messages.push(msg);
  if (msg?.type === 'ready') {
    child.send({ type: 'shutdown' });
  }
});
const [code, signal] = await once(child, 'close');
const stderrText = Buffer.concat(stderrChunks).toString('utf8');
assert.equal(signal, null, `[ipc-shutdown] terminated by signal ${signal}\nstderr:\n${stderrText}`);
assert.equal(code, 0, `[ipc-shutdown] expected exit 0, got ${code}\nstderr:\n${stderrText}`);
assertCleanStderr('ipc-shutdown', stderrText);
assert.deepEqual(
  messages.map(m => m.type),
  ['ready', 'shutdown-complete'],
  `[ipc-shutdown] unexpected messages: ${JSON.stringify(messages)}`,
);

console.log(JSON.stringify({ ok: true, runtime, cases: 5 }));
