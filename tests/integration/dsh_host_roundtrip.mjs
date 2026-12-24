// Start the unmodified DSH Desktop Host with the full Desktop profile,
// official desktop-auth IPC handshake, dsh-desktop-session cookie auth probes,
// real workspace + session conversation against a local loopback mock SSE
// provider, Zstd persistence verification, clean shutdown, restart with the
// same DSH_HOME verifying session reload with 0 replays, then exercise:
// - a second completed turn in the same session (turns 1 and 2)
// - ordered durable history after restart
// - an additional user message after restore (turn 3)
// - streaming cancellation while the provider holds the stream open (turn 4)
// - same-session reuse after cancellation (turn 5)
// - a final restart restoring the complete ordered history with 0 replays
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
  ROUNDTRIP_PROMPT_IDS,
  ROUNDTRIP_SUMMARY_SCHEMA_VERSION,
  classifyMockRequestDetailed,
  openSessionFollowObserver,
  redactSecrets,
  summarizeChildOutput,
  summarizeSessionHistory,
  validateDesktopHostEvent,
  validateRoundtripSummary,
} from './dsh_host_roundtrip_lib.mjs';

function createSignal() {
  let resolve;
  const promise = new Promise(r => {
    resolve = r;
  });
  return { promise, resolve, seen: false };
}

function startMockProvider(promptSpecs, { mockPartialDelayMs = 0 } = {}) {
  const requests = [];
  const partialSignals = new Map();
  const closeSignals = new Map();
  const signalFor = (map, id) => {
    if (!map.has(id)) map.set(id, createSignal());
    return map.get(id);
  };
  const mark = (map, id) => {
    const signal = signalFor(map, id);
    if (signal.seen) return;
    signal.seen = true;
    signal.resolve();
  };
  const waitFor = (map, id, timeoutMs) => {
    const signal = signalFor(map, id);
    if (signal.seen) return Promise.resolve(true);
    return new Promise(resolvePromise => {
      const timer = setTimeout(() => resolvePromise(false), timeoutMs);
      signal.promise.then(() => {
        clearTimeout(timer);
        resolvePromise(true);
      });
    });
  };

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
    const detail = classifyMockRequestDetailed(body, promptSpecs);
    requests.push({
      kind: detail.kind,
      promptId: detail.promptId,
      method: req.method,
      url: req.url,
      bytes: body.length,
    });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
    });
    const ev = data => `data: ${JSON.stringify(data)}\n\n`;
    if (detail.kind === 'title') {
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
    const spec = promptSpecs.find(candidate => candidate.id === detail.promptId);
    if (!spec) {
      // Unexpected auxiliary request: answer with a tiny complete stream so the
      // harness cannot hang, and let validation reject the extra request.
      res.write(ev({
        type: 'message_start',
        message: { id: 'host-rt-aux', model: 'mock-model', usage: { input_tokens: 1, output_tokens: 0 } },
      }));
      res.write(ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
      res.write(ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'auxiliary' } }));
      res.write(ev({ type: 'content_block_stop', index: 0 }));
      res.write(ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }));
      res.end(ev({ type: 'message_stop' }));
      return;
    }
    res.write(ev({
      type: 'message_start',
      message: { id: `host-rt-${spec.id}`, model: 'mock-model', usage: { input_tokens: 4, output_tokens: 0 } },
    }));
    res.write(ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    if (spec.mode === 'hang') {
      // Stream a partial delta (optionally after mockPartialDelayMs), then hold
      // the response open. Only cancellation can bring the turn to an end; the
      // final token is never emitted.
      const sendPartial = () => {
        if (res.destroyed || res.writableEnded) return;
        res.write(
          ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: spec.partialToken } }),
          () => mark(partialSignals, spec.id),
        );
      };
      let timer = null;
      if (mockPartialDelayMs > 0) {
        timer = setTimeout(sendPartial, mockPartialDelayMs);
      } else {
        sendPartial();
      }
      res.once('close', () => {
        if (timer) clearTimeout(timer);
        mark(closeSignals, spec.id);
      });
      return;
    }
    res.write(ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `${spec.partialToken} ` } }));
    setTimeout(() => {
      if (res.destroyed) return;
      res.write(ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: spec.finalToken } }));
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
        requestCountFor(promptId) {
          return requests.filter(r => r.promptId === promptId).length;
        },
        waitForPartial(promptId, timeoutMs = 15000) {
          return waitFor(partialSignals, promptId, timeoutMs);
        },
        waitForStreamClosed(promptId, timeoutMs = 15000) {
          return waitFor(closeSignals, promptId, timeoutMs);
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

async function sendPrompt(baseUrl, secret, sessionId, text) {
  return rpcCall(baseUrl, secret, 'session/prompt', {
    request: {
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text }],
    },
  });
}

async function waitForIdle(baseUrl, secret, sessionId, timeoutMs = 45000) {
  let waitRes = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    waitRes = await rpcCall(baseUrl, secret, 'session/wait', {
      request: { sessionId, timeoutMs: 15000 },
    });
    if (waitRes?.reason === 'idle' && waitRes?.state?.running === false) break;
  }
  return waitRes;
}

// Read the complete durable session log, following older pages when the first
// page is truncated so history-order checks never silently inspect a suffix.
async function readSessionEvents(baseUrl, secret, sessionId) {
  const bySeq = new Map();
  let beforeSeq = null;
  let pageCount = 0;
  let complete = false;
  for (; pageCount < 20; pageCount += 1) {
    const request = {
      address: { kind: 'session', sessionId },
      maxMessages: 500,
    };
    if (beforeSeq !== null) request.beforeSeq = beforeSeq;
    const page = await rpcCall(baseUrl, secret, 'session/events', { request });
    const records = Array.isArray(page?.records) ? page.records : [];
    for (const record of records) {
      const seq = record?.event?.seq;
      if (Number.isSafeInteger(seq)) bySeq.set(seq, record);
    }
    if (page?.hasMore !== true) {
      complete = true;
      break;
    }
    const firstSeq = records[0]?.event?.seq;
    if (!Number.isSafeInteger(firstSeq) || (beforeSeq !== null && firstSeq >= beforeSeq)) break;
    beforeSeq = firstSeq;
  }
  const records = [...bySeq.values()].sort((a, b) => a.event.seq - b.event.seq);
  return {
    cursor: records.length > 0 ? records[records.length - 1].event.seq : null,
    records,
    complete,
    pageCount,
  };
}

function inspectPersistedFiles(dshHome, { legacyTokens, requiredSpecs }) {
  let dshHomeFiles = 0;
  let sessionFilesCount = 0;
  let zstdFilesCount = 0;
  let zstdDecompressedCount = 0;
  let zstdContainsPrompt = false;
  let zstdContainsPartial = false;
  let zstdContainsFinal = false;
  const found = new Map(requiredSpecs.map(spec => [spec.id, { prompt: false, partial: false, final: false }]));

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
                if (decoded.includes(legacyTokens.promptNonce)) zstdContainsPrompt = true;
                if (decoded.includes(legacyTokens.partialToken)) zstdContainsPartial = true;
                if (decoded.includes(legacyTokens.finalToken)) zstdContainsFinal = true;
                for (const spec of requiredSpecs) {
                  const hit = found.get(spec.id);
                  if (decoded.includes(spec.nonce)) hit.prompt = true;
                  if (decoded.includes(spec.partialToken)) hit.partial = true;
                  if (decoded.includes(spec.finalToken)) hit.final = true;
                }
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
    zstdContainsAllPrompts: requiredSpecs.every(spec => found.get(spec.id).prompt),
    zstdContainsAllPartials: requiredSpecs.every(spec => found.get(spec.id).partial),
    zstdContainsAllFinals: requiredSpecs.every(spec => found.get(spec.id).final),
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
    timeout: 240000,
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
const tokens = id => ({
  nonce: `DSH_HOST_RT_${id}_PROMPT_${runNonce}`,
  partialToken: `DSH_HOST_RT_${id}_PARTIAL_${runNonce}`,
  finalToken: `DSH_HOST_RT_${id}_FINAL_${runNonce}`,
});
const promptSpecs = [
  { id: ROUNDTRIP_PROMPT_IDS.firstTurn, mode: 'complete', ...tokens('T1') },
  { id: ROUNDTRIP_PROMPT_IDS.secondTurn, mode: 'complete', ...tokens('T2') },
  { id: ROUNDTRIP_PROMPT_IDS.afterRestore, mode: 'complete', ...tokens('T3') },
  { id: ROUNDTRIP_PROMPT_IDS.cancelledStream, mode: 'hang', ...tokens('T4') },
  { id: ROUNDTRIP_PROMPT_IDS.reuseAfterCancel, mode: 'complete', ...tokens('T5') },
];
const specById = new Map(promptSpecs.map(spec => [spec.id, spec]));
const promptText = id => `Please reply with token ${specById.get(id).nonce}`;
const firstSpec = specById.get(ROUNDTRIP_PROMPT_IDS.firstTurn);

const parsedDelay = Number.parseInt(process.env.DSH_ROUNDTRIP_MOCK_PARTIAL_DELAY_MS || '0', 10);
const mockPartialDelayMs = Number.isFinite(parsedDelay) && parsedDelay > 0 ? parsedDelay : 0;
const mock = await startMockProvider(promptSpecs, { mockPartialDelayMs });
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

      // Turn 1.
      const promptRes = await sendPrompt(baseUrl, secret, sessionId, promptText(ROUNDTRIP_PROMPT_IDS.firstTurn));
      const waitRes = await waitForIdle(baseUrl, secret, sessionId);
      const eventsAfterFirst = await readSessionEvents(baseUrl, secret, sessionId);
      const serializedFirst = extractEventTexts(eventsAfterFirst);
      const historyAfterFirstTurn = summarizeSessionHistory(eventsAfterFirst, promptSpecs);
      const mockConversationRequestsAfterFirstTurn = mock.conversationCount();

      // Turn 2 in the same session.
      const secondPromptRes = await sendPrompt(baseUrl, secret, sessionId, promptText(ROUNDTRIP_PROMPT_IDS.secondTurn));
      const secondWaitRes = await waitForIdle(baseUrl, secret, sessionId);
      const eventsAfterSecond = await readSessionEvents(baseUrl, secret, sessionId);
      const serialized = extractEventTexts(eventsAfterSecond);
      const secondSpec = specById.get(ROUNDTRIP_PROMPT_IDS.secondTurn);

      return {
        auth,
        conversation: {
          workspaceId,
          sessionId,
          promptAccepted: promptRes?.accepted === true,
          waitReason: waitRes?.reason ?? null,
          running: waitRes?.state?.running ?? null,
          mockConversationRequestsAfterFirstTurn,
          mockConversationRequests: mock.conversationCount(),
          mockTitleRequests: mock.titleCount(),
          userMessagePresent: serializedFirst.includes(firstSpec.nonce),
          assistantHasPartial: serializedFirst.includes(firstSpec.partialToken),
          assistantHasFinal: serializedFirst.includes(firstSpec.finalToken),
          historyAfterFirstTurn,
          secondTurn: {
            sessionId,
            promptAccepted: secondPromptRes?.accepted === true,
            waitReason: secondWaitRes?.reason ?? null,
            running: secondWaitRes?.state?.running ?? null,
            mockConversationRequests: mock.conversationCount(),
            userMessagePresent: serialized.includes(secondSpec.nonce),
            assistantHasPartial: serialized.includes(secondSpec.partialToken),
            assistantHasFinal: serialized.includes(secondSpec.finalToken),
          },
          history: summarizeSessionHistory(eventsAfterSecond, promptSpecs),
        },
      };
    },
  });
  secrets.push(run1Out.secret);
  const persistence = inspectPersistedFiles(join(root, 'dsh-home'), {
    legacyTokens: {
      promptNonce: firstSpec.nonce,
      partialToken: firstSpec.partialToken,
      finalToken: firstSpec.finalToken,
    },
    requiredSpecs: [firstSpec, specById.get(ROUNDTRIP_PROMPT_IDS.secondTurn)],
  });
  run1Out.result.persistence = persistence;

  const mockConvBeforeRestart = mock.conversationCount();
  const mockTitleBeforeRestart = mock.titleCount();
  const mockTotalBeforeRestart = mock.requests.length;
  if (run1Out.result.conversation) {
    run1Out.result.conversation.mockConversationRequests = mockConvBeforeRestart;
    run1Out.result.conversation.mockTitleRequests = mockTitleBeforeRestart;
  }

  // Run 2: restart, verify ordered history + zero replay, then add a new user
  // message, cancel a streaming turn, and reuse the same session.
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
      const eventsAtRestore = restoredSessionId
        ? await readSessionEvents(baseUrl, secret, restoredSessionId)
        : { cursor: null, records: [], complete: false, pageCount: 0 };
      const serialized = extractEventTexts(eventsAtRestore);
      // Snapshot mock counts before any post-restore prompt: proves the restart
      // itself replayed nothing. Later operations use absolute cumulative counts.
      const restore = {
        sessionListed: Boolean(found),
        sessionId: restoredSessionId,
        userMessagePresent: serialized.includes(firstSpec.nonce),
        assistantHasPartial: serialized.includes(firstSpec.partialToken),
        assistantHasFinal: serialized.includes(firstSpec.finalToken),
        history: summarizeSessionHistory(eventsAtRestore, promptSpecs),
        newMockConversationRequests: mock.conversationCount() - mockConvBeforeRestart,
        newMockTotalRequests: mock.requests.length - mockTotalBeforeRestart,
      };

      // Additional user message after restore (turn 3).
      const thirdSpec = specById.get(ROUNDTRIP_PROMPT_IDS.afterRestore);
      const thirdPromptRes = await sendPrompt(baseUrl, secret, restoredSessionId, promptText(thirdSpec.id));
      const thirdWaitRes = await waitForIdle(baseUrl, secret, restoredSessionId);
      const eventsAfterThird = await readSessionEvents(baseUrl, secret, restoredSessionId);
      const serializedThird = extractEventTexts(eventsAfterThird);
      const postRestore = {
        sessionId: restoredSessionId,
        promptAccepted: thirdPromptRes?.accepted === true,
        waitReason: thirdWaitRes?.reason ?? null,
        running: thirdWaitRes?.state?.running ?? null,
        mockConversationRequests: mock.conversationCount(),
        userMessagePresent: serializedThird.includes(thirdSpec.nonce),
        assistantHasPartial: serializedThird.includes(thirdSpec.partialToken),
        assistantHasFinal: serializedThird.includes(thirdSpec.finalToken),
        history: summarizeSessionHistory(eventsAfterThird, promptSpecs),
      };

      // Streaming cancellation (turn 4): subscribe to session/follow with
      // assistantStream before sending the prompt, then cancel deterministically
      // once DSH Host itself emits the streamed partial delta (zero fixed sleep).
      const cancelSpec = specById.get(ROUNDTRIP_PROMPT_IDS.cancelledStream);
      const follower = await openSessionFollowObserver(baseUrl, secret, restoredSessionId, {
        readyTimeoutMs: 10000,
      });
      let cancelPromptRes;
      let providerPartialSent = false;
      let hostPartial = { observed: false, source: null, elapsedMs: 0, reason: 'not-started' };
      try {
        cancelPromptRes = await sendPrompt(baseUrl, secret, restoredSessionId, promptText(cancelSpec.id));
        const partialDeadlineMs = Math.max(15000, mockPartialDelayMs + 15000);
        [providerPartialSent, hostPartial] = await Promise.all([
          mock.waitForPartial(cancelSpec.id, partialDeadlineMs),
          follower.waitForToken(cancelSpec.partialToken, partialDeadlineMs),
        ]);
      } finally {
        follower.close();
      }
      const cancelRes = await rpcCall(baseUrl, secret, 'session/cancel', {
        request: { sessionId: restoredSessionId },
      });
      const providerStreamClosed = await mock.waitForStreamClosed(cancelSpec.id, 5000);
      const cancelWaitRes = await waitForIdle(baseUrl, secret, restoredSessionId);
      const eventsAfterCancel = await readSessionEvents(baseUrl, secret, restoredSessionId);
      const serializedCancel = extractEventTexts(eventsAfterCancel);
      const cancellation = {
        promptAccepted: cancelPromptRes?.accepted === true,
        cancelAccepted: cancelRes?.accepted === true,
        waitReason: cancelWaitRes?.reason ?? null,
        running: cancelWaitRes?.state?.running ?? null,
        mockConversationRequests: mock.conversationCount(),
        providerRequestObserved: mock.requestCountFor(cancelSpec.id) === 1,
        providerPartialSent,
        hostPartialObserved: hostPartial.observed === true,
        hostPartialSource: hostPartial.source,
        hostPartialElapsedMs: hostPartial.elapsedMs,
        hostPartialReason: hostPartial.reason,
        providerStreamClosed,
        userMessagePresent: serializedCancel.includes(cancelSpec.nonce),
        assistantHasPartial: serializedCancel.includes(cancelSpec.partialToken),
        assistantHasFinal: serializedCancel.includes(cancelSpec.finalToken),
        history: summarizeSessionHistory(eventsAfterCancel, promptSpecs),
      };

      // Same-session reuse after cancellation (turn 5).
      const reuseSpec = specById.get(ROUNDTRIP_PROMPT_IDS.reuseAfterCancel);
      const reusePromptRes = await sendPrompt(baseUrl, secret, restoredSessionId, promptText(reuseSpec.id));
      const reuseWaitRes = await waitForIdle(baseUrl, secret, restoredSessionId);
      const eventsAfterReuse = await readSessionEvents(baseUrl, secret, restoredSessionId);
      const serializedReuse = extractEventTexts(eventsAfterReuse);
      const reuseAfterCancel = {
        sessionId: restoredSessionId,
        promptAccepted: reusePromptRes?.accepted === true,
        waitReason: reuseWaitRes?.reason ?? null,
        running: reuseWaitRes?.state?.running ?? null,
        mockConversationRequests: mock.conversationCount(),
        userMessagePresent: serializedReuse.includes(reuseSpec.nonce),
        assistantHasPartial: serializedReuse.includes(reuseSpec.partialToken),
        assistantHasFinal: serializedReuse.includes(reuseSpec.finalToken),
        history: summarizeSessionHistory(eventsAfterReuse, promptSpecs),
      };

      return { auth, restore, postRestore, cancellation, reuseAfterCancel };
    },
  });
  secrets.push(run2Out.secret);

  const mockBeforeFinalRestart = {
    totalRequests: mock.requests.length,
    conversationRequests: mock.conversationCount(),
    titleRequests: mock.titleCount(),
  };

  // Run 3: final restart verifies the post-restore, cancelled, and reuse turns
  // all persisted in order and that restoring them replays nothing.
  const run3Out = await runHostSession({
    executable,
    extraArgs,
    runtime,
    project,
    root,
    mockUrl: mock.url,
    label: 'final-restart',
    async onReady(baseUrl, secret) {
      const auth = await runAuthProbes(baseUrl, secret);
      const listRes = await rpcCall(baseUrl, secret, 'session/list', {
        _request: {},
      });
      const items = Array.isArray(listRes?.items) ? listRes.items : [];
      const found = items.find(item => item?.sessionId === createdSessionId);
      const restoredSessionId = found?.sessionId || '';
      const eventsAtRestore = restoredSessionId
        ? await readSessionEvents(baseUrl, secret, restoredSessionId)
        : { cursor: null, records: [], complete: false, pageCount: 0 };
      return {
        auth,
        restore: {
          sessionListed: Boolean(found),
          sessionId: restoredSessionId,
          history: summarizeSessionHistory(eventsAtRestore, promptSpecs),
          newMockConversationRequests: mock.conversationCount() - mockBeforeFinalRestart.conversationRequests,
          newMockTotalRequests: mock.requests.length - mockBeforeFinalRestart.totalRequests,
        },
      };
    },
  });
  secrets.push(run3Out.secret);

  // Isolated practical scenario: fresh temp workspace & separate mock provider.
  // Creates two concurrent sessions, cancels sessionA deterministically after
  // DSH Host observes its streamed partial delta, and verifies sessionB runs
  // to completion without cross-session interference.
  const concurrentRoot = mkdtempSync(join(tmpdir(), 'node-mbt-dsh-host-concurrent-'));
  const concurrentWorkspaceDir = join(concurrentRoot, 'workspace');
  for (const sub of ['tmp', 'dsh-home', 'agents', 'config', 'cache', 'data', 'state', 'workspace']) {
    mkdirSync(join(concurrentRoot, sub), { recursive: true });
  }
  const concurrentSpecs = [
    { id: 'concurrentCancel', mode: 'hang', ...tokens('CA') },
    { id: 'concurrentComplete', mode: 'complete', ...tokens('CB') },
  ];
  const cancelASpec = concurrentSpecs[0];
  const completeBSpec = concurrentSpecs[1];
  const concurrentMock = await startMockProvider(concurrentSpecs, { mockPartialDelayMs });
  let concurrentOut;
  try {
    const concurrentProject = prepareProject(tree, concurrentRoot);
    concurrentOut = await runHostSession({
      executable,
      extraArgs,
      runtime,
      project: concurrentProject,
      root: concurrentRoot,
      mockUrl: concurrentMock.url,
      label: 'concurrent-two-sessions',
      async onReady(baseUrl, secret) {
        const wsRes = await rpcCall(baseUrl, secret, 'workspace/create', {
          request: { path: concurrentWorkspaceDir },
        });
        const workspaceId = wsRes?.workspace?.workspaceId || '';
        const [sessARes, sessBRes] = await Promise.all([
          rpcCall(baseUrl, secret, 'session/create', { request: { workspaceId } }),
          rpcCall(baseUrl, secret, 'session/create', { request: { workspaceId } }),
        ]);
        const sessionA = sessARes?.sessionId || '';
        const sessionB = sessBRes?.sessionId || '';

        const followerA = await openSessionFollowObserver(baseUrl, secret, sessionA, {
          readyTimeoutMs: 10000,
        });
        let promptARes;
        let promptBRes;
        let providerPartialSent = false;
        let hostPartial = { observed: false, source: null, elapsedMs: 0, reason: 'not-started' };
        try {
          [promptARes, promptBRes] = await Promise.all([
            sendPrompt(baseUrl, secret, sessionA, `Please reply with token ${cancelASpec.nonce}`),
            sendPrompt(baseUrl, secret, sessionB, `Please reply with token ${completeBSpec.nonce}`),
          ]);
          const partialDeadlineMs = Math.max(15000, mockPartialDelayMs + 15000);
          [providerPartialSent, hostPartial] = await Promise.all([
            concurrentMock.waitForPartial(cancelASpec.id, partialDeadlineMs),
            followerA.waitForToken(cancelASpec.partialToken, partialDeadlineMs),
          ]);
        } finally {
          followerA.close();
        }

        const cancelARes = await rpcCall(baseUrl, secret, 'session/cancel', {
          request: { sessionId: sessionA },
        });
        const [providerStreamClosed, waitARes, waitBRes] = await Promise.all([
          concurrentMock.waitForStreamClosed(cancelASpec.id, 5000),
          waitForIdle(baseUrl, secret, sessionA),
          waitForIdle(baseUrl, secret, sessionB),
        ]);
        const [eventsA, eventsB, listRes] = await Promise.all([
          readSessionEvents(baseUrl, secret, sessionA),
          readSessionEvents(baseUrl, secret, sessionB),
          rpcCall(baseUrl, secret, 'session/list', { _request: {} }),
        ]);
        const textA = extractEventTexts(eventsA);
        const textB = extractEventTexts(eventsB);
        const listedIds = new Set((Array.isArray(listRes?.items) ? listRes.items : []).map(i => i?.sessionId));
        return {
          scenario: {
            workspaceId,
            sessionA,
            sessionB,
            bothSessionsListed: listedIds.has(sessionA) && listedIds.has(sessionB),
            mockConversationRequests: concurrentMock.conversationCount(),
            cancelled: {
              promptAccepted: promptARes?.accepted === true,
              cancelAccepted: cancelARes?.accepted === true,
              waitReason: waitARes?.reason ?? null,
              running: waitARes?.state?.running ?? null,
              providerPartialSent,
              hostPartialObserved: hostPartial.observed === true,
              hostPartialSource: hostPartial.source,
              hostPartialElapsedMs: hostPartial.elapsedMs,
              hostPartialReason: hostPartial.reason,
              providerStreamClosed,
              userMessagePresent: textA.includes(cancelASpec.nonce),
              assistantHasPartial: textA.includes(cancelASpec.partialToken),
              assistantHasFinal: textA.includes(cancelASpec.finalToken),
              otherSessionLeaked:
                textA.includes(completeBSpec.nonce) ||
                textA.includes(completeBSpec.partialToken) ||
                textA.includes(completeBSpec.finalToken),
            },
            completed: {
              promptAccepted: promptBRes?.accepted === true,
              waitReason: waitBRes?.reason ?? null,
              running: waitBRes?.state?.running ?? null,
              userMessagePresent: textB.includes(completeBSpec.nonce),
              assistantHasPartial: textB.includes(completeBSpec.partialToken),
              assistantHasFinal: textB.includes(completeBSpec.finalToken),
              otherSessionLeaked:
                textB.includes(cancelASpec.nonce) ||
                textB.includes(cancelASpec.partialToken),
            },
          },
        };
      },
    });
    secrets.push(concurrentOut.secret);
  } finally {
    concurrentMock.close();
    rmSync(concurrentRoot, { recursive: true, force: true });
  }

  const summary = {
    schemaVersion: ROUNDTRIP_SUMMARY_SCHEMA_VERSION,
    mockBeforeRestart: {
      totalRequests: mockTotalBeforeRestart,
      conversationRequests: mockConvBeforeRestart,
      titleRequests: mockTitleBeforeRestart,
    },
    mockBeforeFinalRestart,
    executable,
    executable_sha256,
    extraArgs,
    run1: run1Out.result,
    run2: run2Out.result,
    run3: run3Out.result,
    concurrentScenario: concurrentOut.result,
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

  for (const key of ['run1', 'run2', 'run3', 'concurrentScenario']) {
    if (summary[key].workError) {
      assert.fail(`${key} workError: ${summary[key].workError}`);
    }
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
