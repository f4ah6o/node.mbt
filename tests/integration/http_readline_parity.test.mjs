// Regression tests for PR #5 runtime behavior differences inspected vs main (b9b8969d):
// 1. HTTP/1.1 client half-close with delayed server response:
//    - httpAllowHalfOpen=false (default) closes the socket on client FIN, matching Node.js.
//    - httpAllowHalfOpen=true keeps the write side open so the delayed response completes.
// 2. REPL history persistence on an existing 0o644 file:
//    - Existing permissions are preserved (no forced chmod(0o600)), matching Node.js,
//      while existing lines are retained and new entries are appended.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Always exercise the runtime under test. Falling back to process.execPath
// would silently make this a Node.js self-test and provide no regression
// protection for node-mbt.
const RUNTIME = process.env.NODE_MBT_BIN || fileURLToPath(new URL('../../dist/node-mbt', import.meta.url));

function runProbe(script, env = {}) {
  const out = execFileSync(RUNTIME, ['--input-type=module', '-e', script], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 15000,
  });
  return JSON.parse(out.trim());
}

test('http half-close delayed response matches Node.js httpAllowHalfOpen contract', () => {
  const script = `
    import http from 'node:http';
    import net from 'node:net';
    async function probe(allowHalfOpen) {
      const srv = http.createServer((req, res) => {
        setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('DELAYED_OK');
          }
        }, 40);
      });
      srv.httpAllowHalfOpen = allowHalfOpen;
      await new Promise(r => srv.listen(0, '127.0.0.1', r));
      const { port } = srv.address();
      const body = await new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.end('GET / HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\n\\r\\n');
        });
        let data = '';
        sock.on('data', d => { data += d.toString('utf8'); });
        sock.on('end', () => resolve(data));
        sock.on('error', reject);
      });
      await new Promise(r => srv.close(r));
      return body;
    }
    const denied = await probe(false);
    const allowed = await probe(true);
    console.log(JSON.stringify({ denied, allowed }));
  `;
  const result = runProbe(script);
  assert.equal(result.denied, '');
  assert.match(result.allowed, /200 OK/);
  assert.match(result.allowed, /DELAYED_OK/);
});

test('repl setupHistory preserves existing 0o644 file mode and appends history entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'node-mbt-rl-perm-'));
  try {
    const historyPath = join(dir, 'history.txt');
    writeFileSync(historyPath, 'previous-entry\n', { mode: 0o644 });
    chmodSync(historyPath, 0o644);
    const beforeMode = statSync(historyPath).mode & 0o777;
    assert.equal(beforeMode, 0o644);

    const script = `
      import repl from 'node:repl';
      import fs from 'node:fs';
      import { PassThrough } from 'node:stream';
      const historyPath = ${JSON.stringify(historyPath)};
      const input = new PassThrough();
      const output = new PassThrough();
      const r = repl.start({ input, output, terminal: true });
      await new Promise((resolve, reject) => {
        r.setupHistory(historyPath, err => (err ? reject(err) : resolve()));
      });
      const loaded = r.history.slice();
      const closed = new Promise(resolve => r.once('close', resolve));
      input.write('1 + 1\\r');
      await new Promise(r => setTimeout(r, 80));
      r.close();
      await closed;
      await new Promise(r => setTimeout(r, 40));
      const mode = fs.statSync(historyPath).mode & 0o777;
      const content = fs.readFileSync(historyPath, 'utf8');
      console.log(JSON.stringify({ mode, loaded, content }));
    `;
    const result = runProbe(script);
    assert.equal(result.mode, 0o644);
    assert.ok(result.loaded.includes('previous-entry'), `missing previous-entry in ${JSON.stringify(result.loaded)}`);
    assert.ok(result.content.includes('previous-entry'), `missing previous-entry in ${JSON.stringify(result.content)}`);
    assert.ok(result.content.includes('1 + 1'), `missing appended entry in ${JSON.stringify(result.content)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
