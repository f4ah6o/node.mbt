// Start the actual DSH Desktop host with just the loopback web server and
// Connection. There is no UI, account, model provider or user profile here.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function setup(project, tree) {
  const bundle = join(project, 'node_modules/fixture-bundle');
  mkdirSync(bundle, { recursive: true });
  writeFileSync(join(project, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop', private: true, dependencies: {},
    dsh: { profile: { bundles: ['fixture-bundle'] } },
  }));
  writeFileSync(join(project, 'cordis.patch.yml'), '[]\n');
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({
    name: 'fixture-bundle', version: '1.0.0', type: 'module',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }));
  const plugin = path => pathToFileURL(join(tree, 'packages', path)).href;
  const config = [{ insert: [
    { id: 'local-server', name: plugin('host/webserver/lib/index.js'),
      config: { host: '127.0.0.1', port: 0 } },
    { id: 'local-connection', name: plugin('client/connection/lib/types/index.js') },
  ] }];
  writeFileSync(join(bundle, 'cordis.patch.yml'), JSON.stringify(config));
}

async function request(url) {
  const origin = new URL(url);
  assert.equal(origin.protocol, 'http:');
  assert.equal(origin.hostname, '127.0.0.1');
  assert.ok(Number(origin.port) > 0);
  // The two plugins register no UI or fallback route. A missing page must
  // receive an empty 404 from this child, without following any redirect.
  const req = get({ host: '127.0.0.1', port: origin.port, path: '/fixture-absent',
    agent: false, timeout: 3000 });
  req.once('timeout', () => req.destroy(new Error('loopback timeout')));
  const [response] = await once(req, 'response');
  let bytes = 0;
  for await (const chunk of response) bytes += chunk.length;
  return { status: response.statusCode, bytes };
}

const executable = resolve(process.argv[2]);
const tree = resolve(process.argv[3]);
const extraArgs = process.argv.slice(4);
const executable_sha256 = createHash('sha256').update(readFileSync(executable)).digest('hex');
const runtime = join(tree, 'apps/desktop-host');
const root = mkdtempSync(join(tmpdir(), 'node-mbt-dsh-ready-'));
try {
  const project = join(root, 'profiles/desktop');
  setup(project, tree);
  // Same private IPC handshake as the DSH shell. Generate a one-use value in
  // memory. Never put it in the command line, environment or evidence.
  const value = randomBytes(32).toString('base64url');
  const argv = [...extraArgs, '--expose-internals', join(runtime, 'lib/index.js'), runtime, project, ''];
  const child = spawn(executable, argv, {
    cwd: root,
    env: {
      PATH: '/nonexistent', TMPDIR: root, ELECTRON_RUN_AS_NODE: '1',
      DSH_HOME: root, DSH_AGENTS_HOME: join(root, 'agents'), DSH_TELEMETRY_DISABLED: '1',
      XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    timeout: 30000,
  });
  const messages = [];
  const stdout = [];
  const stderr = [];
  let http;
  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));
  child.on('message', msg => {
    messages.push(msg.type);
    if (msg.type === 'starting' && messages.length === 1) {
      child.send({ type: 'desktop-auth', secret: value });
    }
    if (msg.type === 'ready') {
      request(msg.url).then(result => { http = result; }, () => { http = { error: true }; })
        .finally(() => { if (child.connected) child.send({ type: 'shutdown' }); });
    }
    if (msg.type === 'fatal') {
      stderr.push(Buffer.from(String(msg.message)));
      // A failed host closes its IPC channel itself.
    }
  });
  const [code, signal] = await once(child, 'close');
  const clean = parts => Buffer.concat(parts).toString().replaceAll(value, '<redacted>');
  console.log(JSON.stringify({ executable, executable_sha256, argv, messages, http, code, signal,
    stdout: clean(stdout), stderr: clean(stderr) }));
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.deepEqual(messages, ['starting', 'ready', 'shutdown-complete']);
  assert.deepEqual(http, { status: 404, bytes: 0 });
} finally {
  rmSync(root, { force: true, recursive: true });
}
