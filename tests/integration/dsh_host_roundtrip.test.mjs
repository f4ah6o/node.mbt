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

test('R3 diagnostics: retain structured QuickJS nm-leak prefix with gcType and refCount', () => {
  const record = 'nm-leak: gc_type=4 ref=2';
  const signal = summarizeChildOutput('', record);
  const other = summarizeChildOutput('', 'x'.repeat(record.length));
  assert.notDeepEqual(signal, other);
  assert.equal(signal.quickjsLeaks?.observed, true);
  assert.equal(signal.quickjsLeaks?.count, 1);
  assert.equal(signal.quickjsLeaks?.truncated, false);
  assert.deepEqual(signal.quickjsLeaks?.entries, [{ kind: 'gc_type', gcType: 4, refCount: 2 }]);

  const s = makeValidSummary();
  s.run1.diagnostics = signal;
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('QuickJS leaks recorded')));
});

test('R3 diagnostics: retain uv_loop_close rc for both error (-16) and explicit diagnostic ok (0)', () => {
  const errRecord = 'node-mbt: uv_loop_close returned -16 (resource busy or locked)';
  const errDiag = summarizeChildOutput('', errRecord);
  const other = summarizeChildOutput('', 'x'.repeat(errRecord.length));
  assert.notDeepEqual(errDiag, other);
  assert.deepEqual(errDiag.uvLoopClose, {
    observed: true,
    rc: -16,
    error: 'resource busy or locked',
    eventCount: 1,
    successCount: 0,
    failureCount: 1,
    failures: [{ rc: -16, error: 'resource busy or locked' }],
    truncated: false,
    lastRc: -16,
    lastError: 'resource busy or locked',
  });

  const s = makeValidSummary();
  s.run2.diagnostics = errDiag;
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('uv_loop_close returned non-zero (-16)')));

  // Explicit rc=0 in diagnostic build is distinguishable from unobserved stderr
  const okDiag = summarizeChildOutput('', 'node-mbt: uv_loop_close returned 0 (OK)');
  assert.deepEqual(okDiag.uvLoopClose, {
    observed: true,
    rc: 0,
    error: null,
    eventCount: 1,
    successCount: 1,
    failureCount: 0,
    failures: [],
    truncated: false,
    lastRc: 0,
    lastError: null,
  });
  assert.equal(summarizeChildOutput('', '').uvLoopClose, undefined);
});

test('R3 counterexample: missing run2.signal (undefined) is rejected; explicit null required', () => {
  const s = makeValidSummary();
  assert.equal(validateRoundtripSummary(s).ok, true);
  delete s.run2.signal;
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('signal must be explicitly null')));
});

test('R3 counterexample: non-null workError cannot authorize adoption from JSON', () => {
  const s = makeValidSummary();
  assert.equal(validateRoundtripSummary(s).ok, true);
  s.run2.workError = 'fixture-error';
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('workError must be null')));
});

test('R3 counterexample: code=0 with assertion diagnostic in summary is rejected', () => {
  const s = makeValidSummary();
  assert.equal(validateRoundtripSummary(s).ok, true);
  s.run1.diagnostics = summarizeChildOutput('', "Assertion `failed' failed.");
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('assertion failure recorded')));
});

test('R3 counterexample: negative request counts cannot cancel out', () => {
  const s = makeValidSummary();
  s.run1.conversation.mockTitleRequests = -1;
  s.mockBeforeRestart = { totalRequests: 0, conversationRequests: 1, titleRequests: -1 };
  s.mockSummary = { totalRequests: 0, conversationRequests: 1, titleRequests: -1 };
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('non-negative safe integer')));
});

test('R3 counterexample: stringified counts cannot pass by numeric coercion', () => {
  const s = makeValidSummary();
  s.mockBeforeRestart = { totalRequests: 2, conversationRequests: 1, titleRequests: 1 };
  s.run1.conversation.mockTitleRequests = 1;
  s.mockSummary = { totalRequests: 2, conversationRequests: 1, titleRequests: '1' };
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('mockSummary.titleRequests must be a non-negative safe integer')));
});

test('R3 counterexample: 3-point count mismatch between run1.conversation and mockBeforeRestart is rejected', () => {
  const s = makeValidSummary();
  s.run1.conversation.mockTitleRequests = 2;
  s.mockBeforeRestart = { totalRequests: 2, conversationRequests: 1, titleRequests: 1 };
  s.mockSummary = { totalRequests: 2, conversationRequests: 1, titleRequests: 1 };
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('mockBeforeRestart: mismatch with run1.conversation')));
});

test('R4 diagnostics: retain structured QuickJS nm-relink lines without failing clean summary', () => {
  const diag = summarizeChildOutput(
    '',
    'nm-relink: mod_id=9 idx=40 old_id=682 old_origin=8 new_id=900 new_origin=3\nnode-mbt: uv_loop_close returned 0 (OK)\n',
  );
  assert.deepEqual(diag.quickjsRelinks, {
    observed: true,
    count: 1,
    truncated: false,
    entries: [{ modId: 9, idx: 40, oldId: 682, oldOrigin: 8, newId: 900, newOrigin: 3 }],
  });
  assert.equal(diag.quickjsLeaks, undefined);
  assert.equal(diag.stderrHasAssertionFailure, false);
  const s = makeValidSummary();
  s.run1.diagnostics = diag;
  assert.equal(validateRoundtripSummary(s).ok, true);
});
