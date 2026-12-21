// Start the unmodified DSH Desktop Host with the full Desktop profile,
// official desktop-auth IPC handshake, dsh-desktop-session cookie auth probes,
// real workspace + session + unique-prompt conversation against a local loopback
// mock SSE provider, Zstd persistence verification, clean shutdown, and restart
// with the same DSH_HOME verifying session reload with 0 replays.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import {
  DESKTOP_AUTH_COOKIE,
  classifyMockRequest,
  redactSecrets,
  summarizeChildOutput,
  validateDesktopHostEvent,
  validateRoundtripSummary,
} from './dsh_host_roundtrip_lib.mjs';

function startMockProvider(promptNonce, partialToken, finalToken) {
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
    const kind = classifyMockRequest(body, promptNonce);
    requests.push({
      kind,
      method: req.method,
      url: req.url,
      bytes: body.length,
    });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
    });
    const ev = data => `data: ${JSON.stringify(data)}\n\n`;
    if (kind === 'title') {
      res.write(ev({
        type: 'message_start',
        message: { id: 'host-rt-title', model: 'mock-model', usage: { input_tokens: 1, output_tokens: 0 } },
      }));
      res.write(ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
      res.write(ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Roundtrip Title' } }));
      res.write(ev({ type: 'content_block_stop', index: 0 }));
      res.write(ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }));
      res.end(ev({ type: 'message_stop' }));
      return;
    }
    res.write(ev({
      type: 'message_start',
      message: { id: 'host-rt-conv', model: 'mock-model', usage: { input_tokens: 4, output_tokens: 0 } },
    }));
    res.write(ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    res.write(ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `${partialToken} ` } }));
    setTimeout(() => {
      if (res.destroyed) return;
      res.write(ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: finalToken } }));
      res.write(ev({ type: 'content_block_stop', index: 0 }));
      res.write(ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }));
      res.end(ev({ type: 'message_stop' }));
    }, 30);
  });
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', () => {
      resolvePromise({
        url: `http://127.0.0.1:${server.address().port}`,
        requests,
        conversationCount() {
          return requests.filter(r => r.kind === 'conversation').length;
        },
        titleCount() {
          return requests.filter(r => r.kind === 'title').length;
        },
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

function httpCall(baseUrl, { method = 'GET', path = '/', cookie = null, body = null, timeoutMs = 15000 }) {
  const origin = new URL(baseUrl);
  assert.equal(origin.protocol, 'http:');
  assert.ok(origin.hostname === '127.0.0.1' || origin.hostname === 'localhost');
  assert.ok(Number(origin.port) > 0);
  const headers = {
    Host: origin.host,
  };
  if (cookie !== null) {
    headers.Cookie = `${DESKTOP_AUTH_COOKIE}=${cookie}`;
  }
  let payloadBuf = null;
  if (body !== null) {
    payloadBuf = Buffer.from(JSON.stringify(body), 'utf8');
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(payloadBuf.length);
  }
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        host: origin.hostname,
        port: Number(origin.port),
        method,
        path,
        headers,
        agent: false,
        timeout: timeoutMs,
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolvePromise({
            status: res.statusCode,
            contentType: res.headers['content-type'] || '',
            bytes: buf.length,
            text: buf.toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.once('timeout', () => req.destroy(new Error(`HTTP timeout on ${method} ${path}`)));
    req.once('error', reject);
    if (payloadBuf !== null) req.write(payloadBuf);
    req.end();
  });
}

async function rpcCall(baseUrl, secret, endpoint, args, timeoutMs = 35000) {
  const rpcId = randomUUID();
  const res = await httpCall(baseUrl, {
    method: 'POST',
    path: `/api/${endpoint}`,
    cookie: secret,
    body: {
      type: 'client-request',
      rpcId,
      method: endpoint,
      payload: { args },
    },
    timeoutMs,
  });
  if (res.status !== 200) {
    throw new Error(`RPC ${endpoint} failed with HTTP ${res.status}: ${res.text.slice(0, 300)}`);
  }
  const parsed = JSON.parse(res.text);
  if (parsed?.type !== 'server-response' || parsed?.rpcId !== rpcId) {
    throw new Error(`RPC ${endpoint} invalid response envelope`);
  }
  if (!parsed.result?.ok) {
    throw new Error(`RPC ${endpoint} error: ${JSON.stringify(parsed.result?.error)}`);
  }
  return parsed.result.value;
}

async function runAuthProbes(baseUrl, secret) {
  const unauth = await httpCall(baseUrl, { method: 'GET', path: '/', cookie: null });
  const wrongSecret = randomBytes(32).toString('base64url');
  const wrong = await httpCall(baseUrl, { method: 'GET', path: '/', cookie: wrongSecret });
  const unauthApi = await httpCall(baseUrl, {
    method: 'POST',
    path: '/api/session/list',
    cookie: null,
    body: {
      type: 'client-request',
      rpcId: randomUUID(),
      method: 'session/list',
      payload: { args: { _request: {} } },
    },
  });
  const authed = await httpCall(baseUrl, { method: 'GET', path: '/', cookie: secret });
  return {
    unauthenticated: { status: unauth.status, bytes: unauth.bytes },
    wrongCookie: { status: wrong.status, bytes: wrong.bytes },
    unauthenticatedApi: { status: unauthApi.status, bytes: unauthApi.bytes },
    authenticated: { status: authed.status, bytes: authed.bytes, contentType: authed.contentType },
  };
}

function inspectPersistedFiles(dshHome, { promptNonce, partialToken, finalToken }) {
  let dshHomeFiles = 0;
  let sessionFilesCount = 0;
  let zstdFilesCount = 0;
  let zstdDecompressedCount = 0;
  let zstdContainsPrompt = false;
  let zstdContainsPartial = false;
  let zstdContainsFinal = false;

  const walk = cur => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else {
        dshHomeFiles += 1;
        if (full.includes('session')) sessionFilesCount += 1;
        try {
          const buf = readFileSync(full);
          const hasZstdMagic =
            buf.length >= 4 &&
            buf[0] === 0x28 &&
            buf[1] === 0xb5 &&
            buf[2] === 0x2f &&
            buf[3] === 0xfd;
          if (ent.name.endsWith('.zst') || hasZstdMagic) {
            zstdFilesCount += 1;
            if (hasZstdMagic) {
              try {
                const decoded = zstdDecompressSync(buf).toString('utf8');
                zstdDecompressedCount += 1;
                if (decoded.includes(promptNonce)) zstdContainsPrompt = true;
                if (decoded.includes(partialToken)) zstdContainsPartial = true;
                if (decoded.includes(finalToken)) zstdContainsFinal = true;
              } catch {
                // leave zstdDecompressedCount unincremented on corrupt frame
              }
            }
          }
        } catch {
          // ignore unreadable files
        }
      }
    }
  };
  try {
    walk(dshHome);
  } catch {
    // ignore missing dir
  }
  return {
    dshHomeFiles,
    sessionFilesCount,
    zstdFilesCount,
    zstdDecompressedCount,
    zstdContainsPrompt,
    zstdContainsPartial,
    zstdContainsFinal,
  };
}

function extractEventTexts(eventsPage) {
  return JSON.stringify(eventsPage ?? {});
}

async function sendIpc(child, message) {
  await new Promise((resolvePromise, reject) => {
    child.send(message, err => (err ? reject(err) : resolvePromise()));
  });
}

async function runHostSession({
  executable,
  extraArgs,
  runtime,
  project,
  root,
  mockUrl,
  label,
  onReady,
}) {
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
    timeout: 90000,
  });

  const events = [];
  const stdout = [];
  const stderr = [];
  let readyMs = null;
  let authDelivered = false;
  let workResult = null;
  let workError = null;
  let workStarted = false;

  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));

  child.on('message', msg => {
    const validated = validateDesktopHostEvent(msg);
    events.push(validated);
    if (validated.ok && validated.type === 'starting' && !authDelivered) {
      authDelivered = true;
      sendIpc(child, { type: 'desktop-auth', secret }).catch(err => {
        workError = redactSecrets(`desktop-auth send failed: ${String(err?.message || err)}`, [secret]);
      });
    }
    if (validated.ok && validated.type === 'ready' && !workStarted) {
      workStarted = true;
      readyMs = Date.now() - startedAt;
      Promise.resolve()
        .then(() => onReady(validated.url, secret))
        .then(
          res => {
            workResult = res;
          },
          err => {
            workError = redactSecrets(String(err?.stack || err?.message || err), [secret]);
          },
        )
        .finally(() => {
          if (child.connected) {
            sendIpc(child, { type: 'shutdown' }).catch(() => {});
          }
        });
    }
    if (validated.ok && validated.type === 'fatal') {
      stderr.push(Buffer.from(String(validated.message)));
    }
  });

  const [code, signal] = await once(child, 'close');
  const stdoutText = Buffer.concat(stdout).toString('utf8');
  const stderrText = Buffer.concat(stderr).toString('utf8');
  return {
    secret,
    result: {
      label,
      argv,
      events,
      readyMs,
      totalMs: Date.now() - startedAt,
      code,
      signal,
      workError,
      ...(workResult || {}),
      diagnostics: summarizeChildOutput(stdoutText, stderrText),
    },
  };
}

const executable = resolve(process.argv[2]);
const tree = resolve(process.argv[3]);
const extraArgs = process.argv.slice(4);
const executable_sha256 = createHash('sha256').update(readFileSync(executable)).digest('hex');
const runtime = join(tree, 'apps/desktop-host');
const root = mkdtempSync(join(tmpdir(), 'node-mbt-dsh-host-rt-'));
const workspaceDir = join(root, 'workspace');
for (const sub of ['tmp', 'dsh-home', 'agents', 'config', 'cache', 'data', 'state', 'workspace']) {
  mkdirSync(join(root, sub), { recursive: true });
}

const runNonce = randomBytes(6).toString('hex');
const promptNonce = `DSH_HOST_RT_PROMPT_${runNonce}`;
const partialToken = `DSH_HOST_RT_PARTIAL_${runNonce}`;
const finalToken = `DSH_HOST_RT_FINAL_${runNonce}`;
const uniquePrompt = `Please reply with token ${promptNonce}`;

const mock = await startMockProvider(promptNonce, partialToken, finalToken);
const secrets = [];
try {
  const project = prepareProject(tree, root);

  let createdSessionId = '';
  const run1Out = await runHostSession({
    executable,
    extraArgs,
    runtime,
    project,
    root,
    mockUrl: mock.url,
    label: 'initial',
    async onReady(baseUrl, secret) {
      const auth = await runAuthProbes(baseUrl, secret);
      const wsRes = await rpcCall(baseUrl, secret, 'workspace/create', {
        request: { path: workspaceDir },
      });
      const workspaceId = wsRes?.workspace?.workspaceId || '';
      const sessRes = await rpcCall(baseUrl, secret, 'session/create', {
        request: { workspaceId },
      });
      const sessionId = sessRes?.sessionId || '';
      createdSessionId = sessionId;

      const promptRes = await rpcCall(baseUrl, secret, 'session/prompt', {
        request: {
          requestId: randomUUID(),
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: uniquePrompt }],
        },
      });

      let waitRes = null;
      const deadline = Date.now() + 45000;
      while (Date.now() < deadline) {
        waitRes = await rpcCall(baseUrl, secret, 'session/wait', {
          request: { sessionId, timeoutMs: 15000 },
        });
        if (waitRes?.reason === 'idle' && waitRes?.state?.running === false) break;
      }

      const eventsPage = await rpcCall(baseUrl, secret, 'session/events', {
        request: {
          address: { kind: 'session', sessionId },
          maxMessages: 50,
        },
      });
      const serialized = extractEventTexts(eventsPage);

      return {
        auth,
        conversation: {
          workspaceId,
          sessionId,
          promptAccepted: promptRes?.accepted === true,
          waitReason: waitRes?.reason ?? null,
          running: waitRes?.state?.running ?? null,
          mockConversationRequests: mock.conversationCount(),
          mockTitleRequests: mock.titleCount(),
          userMessagePresent: serialized.includes(promptNonce),
          assistantHasPartial: serialized.includes(partialToken),
          assistantHasFinal: serialized.includes(finalToken),
        },
      };
    },
  });
  secrets.push(run1Out.secret);
  const persistence = inspectPersistedFiles(join(root, 'dsh-home'), {
    promptNonce,
    partialToken,
    finalToken,
  });
  run1Out.result.persistence = persistence;

  const mockConvBeforeRestart = mock.conversationCount();
  const mockTitleBeforeRestart = mock.titleCount();
  const mockTotalBeforeRestart = mock.requests.length;
  if (run1Out.result.conversation) {
    run1Out.result.conversation.mockConversationRequests = mockConvBeforeRestart;
    run1Out.result.conversation.mockTitleRequests = mockTitleBeforeRestart;
  }

  const run2Out = await runHostSession({
    executable,
    extraArgs,
    runtime,
    project,
    root,
    mockUrl: mock.url,
    label: 'restart',
    async onReady(baseUrl, secret) {
      const auth = await runAuthProbes(baseUrl, secret);
      const listRes = await rpcCall(baseUrl, secret, 'session/list', {
        _request: {},
      });
      const items = Array.isArray(listRes?.items) ? listRes.items : [];
      const found = items.find(item => item?.sessionId === createdSessionId);
      const restoredSessionId = found?.sessionId || '';
      const eventsPage = restoredSessionId
        ? await rpcCall(baseUrl, secret, 'session/events', {
            request: {
              address: { kind: 'session', sessionId: restoredSessionId },
              maxMessages: 50,
            },
          })
        : null;
      const serialized = extractEventTexts(eventsPage);
      return {
        auth,
        restore: {
          sessionListed: Boolean(found),
          sessionId: restoredSessionId,
          userMessagePresent: serialized.includes(promptNonce),
          assistantHasPartial: serialized.includes(partialToken),
          assistantHasFinal: serialized.includes(finalToken),
        },
      };
    },
  });
  secrets.push(run2Out.secret);
  if (run2Out.result.restore) {
    run2Out.result.restore.newMockConversationRequests = mock.conversationCount() - mockConvBeforeRestart;
    run2Out.result.restore.newMockTotalRequests = mock.requests.length - mockTotalBeforeRestart;
  }

  const summary = {
    mockBeforeRestart: {
      totalRequests: mockTotalBeforeRestart,
      conversationRequests: mockConvBeforeRestart,
      titleRequests: mockTitleBeforeRestart,
    },
    executable,
    executable_sha256,
    extraArgs,
    run1: run1Out.result,
    run2: run2Out.result,
    mockSummary: {
      totalRequests: mock.requests.length,
      conversationRequests: mock.conversationCount(),
      titleRequests: mock.titleCount(),
    },
  };

  const validation = validateRoundtripSummary(summary, secrets);
  summary.validation = validation;

  const output = redactSecrets(JSON.stringify(summary, null, 2), secrets);
  console.log(output);

  if (run1Out.result.workError) {
    assert.fail(`run1 workError: ${run1Out.result.workError}`);
  }
  if (run2Out.result.workError) {
    assert.fail(`run2 workError: ${run2Out.result.workError}`);
  }
  assert.equal(
    validation.ok,
    true,
    `round-trip validation failed:\n- ${validation.errors.join('\n- ')}`,
  );
} finally {
  mock.close();
  rmSync(root, { force: true, recursive: true });
}
