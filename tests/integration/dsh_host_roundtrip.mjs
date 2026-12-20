// Start the unmodified DSH Desktop Host with the full Desktop profile,
// desktop-auth IPC handshake, local loopback mock provider, authenticated HTTP
// check, clean shutdown, and restart with the same DSH_HOME.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

function startMockProvider() {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 4 << 20) {
        res.destroy();
        return;
      }
    }
    requests.push({ method: req.method, url: req.url, bytes: body.length });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
    });
    const ev = data => `data: ${JSON.stringify(data)}\n\n`;
    res.write(ev({
      type: 'message_start',
      message: { id: 'host-rt', model: 'mock-model', usage: { input_tokens: 1, output_tokens: 0 } },
    }));
    res.write(ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'host-ok' } }));
    res.write(ev({ type: 'content_block_stop', index: 0 }));
    res.write(ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }));
    res.end(ev({ type: 'message_stop' }));
  });
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', () => {
      resolvePromise({
        url: `http://127.0.0.1:${server.address().port}`,
        requests,
        close() {
          server.close();
          server.closeAllConnections();
        },
      });
    });
  });
}

function prepareProject(tree, root) {
  const app = join(tree, 'apps/desktop');
  const pkg = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
  const pnpmPkg = JSON.parse(readFileSync(join(app, 'node_modules/pnpm/package.json'), 'utf8'));
  const projectDir = join(root, 'project');
  const options = {
    projectDir,
    target: 'linux-x64',
    cliDir: join(tree, 'apps/cli'),
    hostDir: join(tree, 'apps/desktop-host'),
    dependencyDir: join(tree, 'node_modules/.pnpm/node_modules'),
    release: {
      schemaVersion: 1,
      version: pkg.version,
      hostProtocolVersion: 5,
      nodeVersion: '26.15.0',
      pnpmVersion: pnpmPkg.version,
    },
  };
  const script = join(root, 'prepare-project.ts');
  writeFileSync(
    script,
    `import { prepareDevelopmentProject } from ${JSON.stringify(join(app, 'scripts/development-project.ts'))};\n` +
      `prepareDevelopmentProject(${JSON.stringify(options)});\n`,
  );
  execFileSync(join(tree, 'node_modules/.bin/tsx'), [script], {
    cwd: root,
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin',
      HOME: root,
      TMPDIR: root,
      DSH_TELEMETRY_DISABLED: '1',
    },
    timeout: 60000,
    stdio: 'pipe',
  });
  return projectDir;
}

async function probeLoopback(url, secret) {
  const origin = new URL(url);
  assert.equal(origin.protocol, 'http:');
  assert.equal(origin.hostname, '127.0.0.1');
  assert.ok(Number(origin.port) > 0);
  const req = get({
    host: '127.0.0.1',
    port: origin.port,
    path: '/',
    headers: {
      Cookie: `dsh_desktop_auth=${secret}`,
      Authorization: `Bearer ${secret}`,
    },
    agent: false,
    timeout: 5000,
  });
  req.once('timeout', () => req.destroy(new Error('loopback timeout')));
  const [response] = await once(req, 'response');
  let bytes = 0;
  for await (const chunk of response) bytes += chunk.length;
  return {
    status: response.statusCode,
    contentType: response.headers['content-type'] || '',
    bytes,
  };
}

async function runHostOnce(executable, extraArgs, runtime, project, root, mockUrl, label) {
  const secret = randomBytes(32).toString('base64url');
  const argv = [...extraArgs, '--expose-internals', join(runtime, 'lib/index.js'), runtime, project, ''];
  const startedAt = Date.now();
  const child = spawn(executable, argv, {
    cwd: root,
    env: {
      PATH: '/nonexistent',
      HOME: root,
      TMPDIR: join(root, 'tmp'),
      ELECTRON_RUN_AS_NODE: '1',
      DSH_HOME: join(root, 'dsh-home'),
      DSH_AGENTS_HOME: join(root, 'agents'),
      DSH_TELEMETRY_DISABLED: '1',
      DEEPSEEK_API_KEY: 'dsh-host-roundtrip-dummy',
      DEEPSEEK_BASE_URL: mockUrl,
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_CACHE_HOME: join(root, 'cache'),
      XDG_DATA_HOME: join(root, 'data'),
      XDG_STATE_HOME: join(root, 'state'),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    timeout: 60000,
  });
  const messages = [];
  const stdout = [];
  const stderr = [];
  let http = null;
  let readyMs = null;
  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));
  child.on('message', msg => {
    messages.push(msg.type);
    if (msg.type === 'starting' && messages.length === 1) {
      child.send({ type: 'desktop-auth', secret });
    }
    if (msg.type === 'ready') {
      readyMs = Date.now() - startedAt;
      probeLoopback(msg.url, secret)
        .then(result => { http = result; }, err => { http = { error: String(err?.message || err) }; })
        .finally(() => {
          if (child.connected) child.send({ type: 'shutdown' });
        });
    }
    if (msg.type === 'fatal') {
      stderr.push(Buffer.from(String(msg.message)));
    }
  });
  const [code, signal] = await once(child, 'close');
  const clean = parts => Buffer.concat(parts).toString('utf8').replaceAll(secret, '<redacted>');
  return {
    label,
    argv,
    messages,
    readyMs,
    totalMs: Date.now() - startedAt,
    http,
    code,
    signal,
    stdout: clean(stdout).slice(-4096),
    stderr: clean(stderr).slice(-4096),
  };
}

function listTreeCount(dir) {
  let count = 0;
  const walk = cur => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      if (ent.isDirectory()) walk(join(cur, ent.name));
      else count += 1;
    }
  };
  try { walk(dir); } catch { /* ignore */ }
  return count;
}

const executable = resolve(process.argv[2]);
const tree = resolve(process.argv[3]);
const extraArgs = process.argv.slice(4);
const executable_sha256 = createHash('sha256').update(readFileSync(executable)).digest('hex');
const runtime = join(tree, 'apps/desktop-host');
const root = mkdtempSync(join(tmpdir(), 'node-mbt-dsh-host-rt-'));
for (const sub of ['tmp', 'dsh-home', 'agents', 'config', 'cache', 'data', 'state']) {
  mkdirSync(join(root, sub), { recursive: true });
}

const mock = await startMockProvider();
try {
  const project = prepareProject(tree, root);
  const run1 = await runHostOnce(executable, extraArgs, runtime, project, root, mock.url, 'initial');
  const dshHomeFilesAfterRun1 = listTreeCount(join(root, 'dsh-home'));
  const run2 = await runHostOnce(executable, extraArgs, runtime, project, root, mock.url, 'restart');
  const dshHomeFilesAfterRun2 = listTreeCount(join(root, 'dsh-home'));
  const summary = {
    executable,
    executable_sha256,
    extraArgs,
    run1,
    run2,
    dshHomeFilesAfterRun1,
    dshHomeFilesAfterRun2,
    mockRequests: mock.requests.length,
  };
  console.log(JSON.stringify(summary, null, 2));
  for (const r of [run1, run2]) {
    assert.equal(r.signal, null, `${r.label}: unexpected signal ${r.signal}`);
    assert.equal(r.code, 0, `${r.label}: non-zero exit ${r.code}: ${r.stderr}`);
    assert.deepEqual(r.messages, ['starting', 'ready', 'shutdown-complete'], `${r.label}: unexpected IPC sequence`);
    assert.ok(r.http && typeof r.http.status === 'number' && r.http.status < 500, `${r.label}: loopback HTTP failed: ${JSON.stringify(r.http)}`);
  }
} finally {
  mock.close();
  rmSync(root, { force: true, recursive: true });
}
