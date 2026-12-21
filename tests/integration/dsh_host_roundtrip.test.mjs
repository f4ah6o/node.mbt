// Negative counterexample & positive unit tests for DSH Desktop Host round-trip validation.
// Encodes the Run 50625845119 failure, 2026-12-21 re-review counterexamples (Zstd=0,
// restart newMockTotalRequests=1, mockSummary.conversationRequests=2, platform-session
// upstream schema, and Host self-generated Web URL dummy token non-leakage on success/failure).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import {
  classifyMockRequest,
  redactSecrets,
  summarizeChildOutput,
  validateDesktopHostEvent,
  validateHostLifecycle,
  validatePlatformSessionPayload,
  validateRoundtripSummary,
} from './dsh_host_roundtrip_lib.mjs';

const VALID_UUID_1 = '11111111-1111-4111-8111-111111111111';
const VALID_UUID_2 = '22222222-2222-4222-8222-222222222222';

function makeValidEvents(runId, port) {
  return [
    validateDesktopHostEvent({ type: 'starting', runId }),
    validateDesktopHostEvent({ type: 'ready', url: `http://127.0.0.1:${port}/` }),
    validateDesktopHostEvent({ type: 'platform-session', session: null }),
    validateDesktopHostEvent({ type: 'platform-session', session: null }),
    validateDesktopHostEvent({ type: 'shutdown-complete' }),
  ];
}

function makeValidSummary() {
  return {
    run1: {
      code: 0,
      signal: null,
      events: makeValidEvents(VALID_UUID_1, 41234),
      auth: {
        unauthenticated: { status: 401, bytes: 12 },
        wrongCookie: { status: 401, bytes: 12 },
        unauthenticatedApi: { status: 401, bytes: 12 },
        authenticated: { status: 200, bytes: 2048 },
      },
      conversation: {
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
        promptAccepted: true,
        waitReason: 'idle',
        running: false,
        mockConversationRequests: 1,
        mockTitleRequests: 0,
        userMessagePresent: true,
        assistantHasPartial: true,
        assistantHasFinal: true,
      },
      persistence: {
        dshHomeFiles: 5,
        sessionFilesCount: 2,
        zstdFilesCount: 1,
        zstdDecompressedCount: 1,
        zstdContainsPrompt: true,
        zstdContainsPartial: true,
        zstdContainsFinal: true,
      },
      diagnostics: summarizeChildOutput('', ''),
    },
    run2: {
      code: 0,
      signal: null,
      events: makeValidEvents(VALID_UUID_2, 41235),
      auth: {
        unauthenticated: { status: 401, bytes: 12 },
        wrongCookie: { status: 401, bytes: 12 },
        unauthenticatedApi: { status: 401, bytes: 12 },
        authenticated: { status: 200, bytes: 2048 },
      },
      restore: {
        sessionListed: true,
        sessionId: 'sess-1',
        userMessagePresent: true,
        assistantHasPartial: true,
        assistantHasFinal: true,
        newMockConversationRequests: 0,
        newMockTotalRequests: 0,
      },
      diagnostics: summarizeChildOutput('', ''),
    },
    mockSummary: {
      totalRequests: 1,
      conversationRequests: 1,
      titleRequests: 0,
    },
  };
}

test('valid round-trip summary with platform-session notifications passes', () => {
  const res = validateRoundtripSummary(makeValidSummary(), ['secret-run-1', 'secret-run-2']);
  assert.equal(res.ok, true, `expected valid summary to pass, got errors: ${res.errors.join('; ')}`);
});

test('counterexample: observed Run 50625845119 failure (HTTP 401, mockRequests=0, clean IPC) is rejected', () => {
  const s = makeValidSummary();
  s.run1.auth.authenticated = { status: 401, bytes: 13527 };
  s.run1.conversation.mockConversationRequests = 0;
  s.run1.persistence.zstdFilesCount = 0;
  s.mockSummary.conversationRequests = 0;
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('authenticated GET / must return 200')));
  assert.ok(res.errors.some(e => e.includes('mock conversation request')));
});

test('counterexample: zstdFilesCount=0 is rejected', () => {
  const s = makeValidSummary();
  s.run1.persistence.zstdFilesCount = 0;
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('Zstd-compressed')));
});

test('counterexample: restart newMockTotalRequests=1 is rejected', () => {
  const s = makeValidSummary();
  s.run2.restore.newMockTotalRequests = 1;
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('newMockTotalRequests=1')));
});

test('counterexample: final mockSummary.conversationRequests=2 is rejected', () => {
  const s = makeValidSummary();
  s.mockSummary.conversationRequests = 2;
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('conversationRequests === 1')));
});

test('counterexample: raw stdout/stderr fields in summary are rejected', () => {
  const s = makeValidSummary();
  s.run1.stdout = 'some raw stdout';
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('raw stdout/stderr must not be included')));
});

test('counterexample: separately generated Host Web URL dummy token never leaks on success or failure', () => {
  const hostDummyToken = `dummy_host_web_tok_${randomBytes(16).toString('hex')}`;
  const simulatedStdout = `Desktop host listening\nWeb UI: http://127.0.0.1:41234/?token=${hostDummyToken}\n`;
  const simulatedStderr = `warn: auth check failed for http://127.0.0.1:41234/?token=${hostDummyToken}\n`;

  // Success path: diagnostics contain only counts/flags, zero raw output
  const sOk = makeValidSummary();
  sOk.run1.diagnostics = summarizeChildOutput(simulatedStdout, simulatedStderr);
  const outOk = redactSecrets(JSON.stringify(sOk), ['unrelated-parent-secret']);
  assert.equal(outOk.includes(hostDummyToken), false);
  assert.equal(validateRoundtripSummary(sOk).ok, true);

  // Failure path: fatal IPC event + workError carrying the URL token
  const sFail = makeValidSummary();
  sFail.run1.code = 1;
  sFail.run1.events.push(
    validateDesktopHostEvent({
      type: 'fatal',
      message: `connect failed at http://127.0.0.1:41234/?token=${hostDummyToken}`,
    }),
  );
  sFail.run1.workError = redactSecrets(
    `Error: request to http://127.0.0.1:41234/?token=${hostDummyToken} failed`,
    ['unrelated-parent-secret'],
  );
  sFail.run1.diagnostics = summarizeChildOutput(simulatedStdout, simulatedStderr);
  const outFail = redactSecrets(JSON.stringify(sFail), ['unrelated-parent-secret']);
  assert.equal(outFail.includes(hostDummyToken), false);
  assert.equal(validateRoundtripSummary(sFail).ok, false);
});

test('platform-session matches upstream host-process.ts#L108-L126', () => {
  // Valid: null session
  assert.equal(validatePlatformSessionPayload(null), true);
  // Valid: userId === null with https origin and safe optional fields
  assert.equal(
    validatePlatformSessionPayload({
      origin: 'https://platform.example.com',
      token: 'tok-123',
      userId: null,
      embeddedPageDist: '/opt/dsh/dist',
      requestHeaders: { 'x-custom-client': 'dsh-desktop' },
    }),
    true,
  );
  // Valid: loopback http origin with string userId
  assert.equal(
    validatePlatformSessionPayload({
      origin: 'http://127.0.0.1:8080',
      token: 'tok-123',
      userId: 'user-1',
    }),
    true,
  );
  // Invalid: non-loopback http origin
  assert.equal(
    validatePlatformSessionPayload({
      origin: 'http://example.com',
      token: 'tok-123',
      userId: null,
    }),
    false,
  );
  // Invalid: origin with path or credentials
  assert.equal(
    validatePlatformSessionPayload({
      origin: 'https://user:pass@platform.example.com',
      token: 'tok-123',
      userId: null,
    }),
    false,
  );
  // Invalid: missing userId property
  assert.equal(
    validatePlatformSessionPayload({
      origin: 'https://platform.example.com',
      token: 'tok-123',
    }),
    false,
  );
  // Invalid: forbidden requestHeader (authorization)
  assert.equal(
    validatePlatformSessionPayload({
      origin: 'https://platform.example.com',
      token: 'tok-123',
      userId: null,
      requestHeaders: { authorization: 'Bearer x' },
    }),
    false,
  );
});

test('counterexample: title-generation-only request is classified as title, not conversation', () => {
  const nonce = 'HOST_RT_NONCE_abc123';
  assert.equal(
    classifyMockRequest(
      JSON.stringify({ messages: [{ role: 'user', content: `Generate a concise title for: ${nonce}` }] }),
      nonce,
    ),
    'title',
  );
  assert.equal(
    classifyMockRequest(
      JSON.stringify({ messages: [{ role: 'user', content: `Please echo ${nonce}` }] }),
      nonce,
    ),
    'conversation',
  );
});

test('counterexample: restart restoring a different sessionId is rejected', () => {
  const s = makeValidSummary();
  s.run2.restore.sessionId = 'sess-other';
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('restored sessionId mismatch')));
});

test('counterexample: IPC fatal, unknown event, malformed platform-session, and order violations are rejected', () => {
  assert.equal(validateDesktopHostEvent({ type: 'unknown-xyz' }).ok, false);
  assert.equal(validateDesktopHostEvent({ type: 'starting', runId: 'not-a-uuid' }).ok, false);
  assert.equal(validateDesktopHostEvent({ type: 'ready', url: 'https://example.com/' }).ok, false);
  assert.equal(validateDesktopHostEvent({ type: 'platform-session', session: { origin: 123 } }).ok, false);

  const fatalLc = validateHostLifecycle(
    [
      validateDesktopHostEvent({ type: 'starting', runId: VALID_UUID_1 }),
      validateDesktopHostEvent({ type: 'fatal', message: 'boom' }),
    ],
    1,
    null,
  );
  assert.equal(fatalLc.ok, false);
  assert.ok(fatalLc.errors.some(e => e.includes('fatal')));
});

test('counterexample: secret leaked into summary is rejected', () => {
  const s = makeValidSummary();
  s.run1.leaked = 'top-secret-cookie-value';
  const res = validateRoundtripSummary(s, ['top-secret-cookie-value']);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('secret leaked')));
});

test('counterexample: delayed title request between restore and shutdown is rejected', () => {
  const s = makeValidSummary();
  // Simulate stale onReady snapshot (newMockTotalRequests=0) while a delayed title
  // request arrives before run2 exits, bumping final mockSummary.titleRequests and totalRequests.
  s.run2.restore.newMockTotalRequests = 0;
  s.mockSummary.titleRequests = 1;
  s.mockSummary.totalRequests = 2;
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('unexpected requests between restore and shutdown')));

  // Also verify with explicit mockBeforeRestart snapshot
  const s2 = makeValidSummary();
  s2.mockBeforeRestart = { totalRequests: 1, conversationRequests: 1, titleRequests: 0 };
  s2.mockSummary.titleRequests = 1;
  s2.mockSummary.totalRequests = 2;
  const res2 = validateRoundtripSummary(s2);
  assert.equal(res2.ok, false);
  assert.ok(res2.errors.some(e => e.includes('unexpected requests after restart')));
});
