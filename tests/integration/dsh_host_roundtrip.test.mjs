// Negative counterexample & positive unit tests for DSH Desktop Host round-trip validation.
// Encodes the Run 50625845119 failure, 2026-12-21 re-review counterexamples (Zstd=0,
// restart newMockTotalRequests=1, mockSummary.conversationRequests=2, platform-session
// upstream schema, and Host self-generated Web URL dummy token non-leakage on success/failure).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import {
  ROUNDTRIP_EXPECTED_HISTORY,
  ROUNDTRIP_PROMPT_IDS,
  ROUNDTRIP_SUMMARY_SCHEMA_VERSION,
  classifyMockRequestDetailed,
  classifyMockRequest,
  findMockPrompt,
  openSessionFollowObserver,
  redactSecrets,
  summarizeChildOutput,
  summarizeSessionHistory,
  validateDesktopHostEvent,
  validateHostLifecycle,
  validatePlatformSessionPayload,
  validateRoundtripSummary,
} from './dsh_host_roundtrip_lib.mjs';

const VALID_UUID_1 = '11111111-1111-4111-8111-111111111111';
const VALID_UUID_2 = '22222222-2222-4222-8222-222222222222';
const VALID_UUID_3 = '33333333-3333-4333-8333-333333333333';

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
    schemaVersion: ROUNDTRIP_SUMMARY_SCHEMA_VERSION,
    mockBeforeRestart: {
      totalRequests: 3,
      conversationRequests: 2,
      titleRequests: 1,
    },
    mockBeforeFinalRestart: {
      totalRequests: 6,
      conversationRequests: 5,
      titleRequests: 1,
    },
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
        mockConversationRequestsAfterFirstTurn: 1,
        mockConversationRequests: 2,
        mockTitleRequests: 1,
        userMessagePresent: true,
        assistantHasPartial: true,
        assistantHasFinal: true,
        historyAfterFirstTurn: { order: [...ROUNDTRIP_EXPECTED_HISTORY.afterFirstTurn] },
        secondTurn: {
          sessionId: 'sess-1',
          promptAccepted: true,
          waitReason: 'idle',
          running: false,
          mockConversationRequests: 2,
          userMessagePresent: true,
          assistantHasPartial: true,
          assistantHasFinal: true,
        },
        history: { order: [...ROUNDTRIP_EXPECTED_HISTORY.afterSecondTurn] },
      },
      persistence: {
        dshHomeFiles: 5,
        sessionFilesCount: 2,
        zstdFilesCount: 1,
        zstdDecompressedCount: 1,
        zstdContainsPrompt: true,
        zstdContainsPartial: true,
        zstdContainsFinal: true,
        zstdContainsAllPrompts: true,
        zstdContainsAllPartials: true,
        zstdContainsAllFinals: true,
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
        history: { order: [...ROUNDTRIP_EXPECTED_HISTORY.afterSecondTurn] },
        newMockConversationRequests: 0,
        newMockTotalRequests: 0,
      },
      postRestore: {
        sessionId: 'sess-1',
        promptAccepted: true,
        waitReason: 'idle',
        running: false,
        mockConversationRequests: 3,
        userMessagePresent: true,
        assistantHasPartial: true,
        assistantHasFinal: true,
        history: { order: [...ROUNDTRIP_EXPECTED_HISTORY.afterRestoreTurn] },
      },
      cancellation: {
        promptAccepted: true,
        cancelAccepted: true,
        waitReason: 'idle',
        running: false,
        mockConversationRequests: 4,
        providerRequestObserved: true,
        providerPartialSent: true,
        hostPartialObserved: true,
        providerStreamClosed: true,
        userMessagePresent: true,
        assistantHasPartial: true,
        assistantHasFinal: false,
        history: { order: [...ROUNDTRIP_EXPECTED_HISTORY.afterCancellation] },
      },
      reuseAfterCancel: {
        sessionId: 'sess-1',
        promptAccepted: true,
        waitReason: 'idle',
        running: false,
        mockConversationRequests: 5,
        userMessagePresent: true,
        assistantHasPartial: true,
        assistantHasFinal: true,
        history: { order: [...ROUNDTRIP_EXPECTED_HISTORY.afterReuse] },
      },
      diagnostics: summarizeChildOutput('', ''),
    },
    run3: {
      code: 0,
      signal: null,
      events: makeValidEvents(VALID_UUID_3, 41236),
      auth: {
        unauthenticated: { status: 401, bytes: 12 },
        wrongCookie: { status: 401, bytes: 12 },
        unauthenticatedApi: { status: 401, bytes: 12 },
        authenticated: { status: 200, bytes: 2048 },
      },
      restore: {
        sessionListed: true,
        sessionId: 'sess-1',
        history: { order: [...ROUNDTRIP_EXPECTED_HISTORY.afterReuse] },
        newMockConversationRequests: 0,
        newMockTotalRequests: 0,
      },
      diagnostics: summarizeChildOutput('', ''),
    },
    concurrentScenario: {
      label: 'concurrent-two-sessions',
      code: 0,
      signal: null,
      workError: null,
      events: [
        { ok: true, type: 'starting', lifecycle: true, runId: '44444444-4444-4444-8444-444444444444' },
        { ok: true, type: 'ready', lifecycle: true, url: 'http://127.0.0.1:41237/' },
        { ok: true, type: 'shutdown-complete', lifecycle: true },
      ],
      diagnostics: summarizeChildOutput('', ''),
      scenario: {
        workspaceId: 'ws-c1',
        sessionA: 'sess-a',
        sessionB: 'sess-b',
        bothSessionsListed: true,
        mockConversationRequests: 2,
        cancelled: {
          promptAccepted: true,
          cancelAccepted: true,
          waitReason: 'idle',
          running: false,
          providerPartialSent: true,
          hostPartialObserved: true,
          providerStreamClosed: true,
          userMessagePresent: true,
          assistantHasPartial: true,
          assistantHasFinal: false,
          otherSessionLeaked: false,
        },
        completed: {
          promptAccepted: true,
          waitReason: 'idle',
          running: false,
          userMessagePresent: true,
          assistantHasPartial: true,
          assistantHasFinal: true,
          otherSessionLeaked: false,
        },
      },
    },
    mockSummary: {
      totalRequests: 6,
      conversationRequests: 5,
      titleRequests: 1,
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
  assert.ok(res.errors.some(e => e.includes('conversationRequests === 5')));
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

test('counterexample: delayed title request after the final restart snapshot is rejected', () => {
  const s = makeValidSummary();
  // Simulate a delayed title request arriving after the mockBeforeFinalRestart
  // snapshot, bumping final mockSummary.titleRequests and totalRequests.
  s.mockSummary.titleRequests = 2;
  s.mockSummary.totalRequests = 7;
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('final counts drifted from mockBeforeFinalRestart')));

  // A stale pre-restart snapshot is caught when final counts claim fewer/more
  // conversation requests than the two initial turns actually made.
  const s2 = makeValidSummary();
  s2.mockBeforeRestart = { totalRequests: 2, conversationRequests: 1, titleRequests: 1 };
  const res2 = validateRoundtripSummary(s2);
  assert.equal(res2.ok, false);
  assert.ok(res2.errors.some(e => e.includes('expected conversationRequests === 2 after two turns')));
  assert.ok(res2.errors.some(e => e.includes('mismatch with run1.conversation')));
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

test('R5 schema: legacy single-turn v1 summary and unknown schema versions are rejected', () => {
  for (const version of [undefined, 1, 3, '2']) {
    const s = makeValidSummary();
    if (version === undefined) delete s.schemaVersion;
    else s.schemaVersion = version;
    const res = validateRoundtripSummary(s);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some(e => e.includes('schemaVersion must be 2')));
  }
});

test('R5 second turn: missing or mismatched same-session evidence is rejected', () => {
  const missing = makeValidSummary();
  delete missing.run1.conversation.secondTurn;
  const missingRes = validateRoundtripSummary(missing);
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.errors.some(e => e.includes('missing second-turn evidence')));

  const otherSession = makeValidSummary();
  otherSession.run1.conversation.secondTurn.sessionId = 'sess-other';
  const otherRes = validateRoundtripSummary(otherSession);
  assert.equal(otherRes.ok, false);
  assert.ok(otherRes.errors.some(e => e.includes('run1.secondTurn: sessionId mismatch')));

  const notIdle = makeValidSummary();
  notIdle.run1.conversation.secondTurn.waitReason = 'timeout';
  notIdle.run1.conversation.secondTurn.running = true;
  const idleRes = validateRoundtripSummary(notIdle);
  assert.equal(idleRes.ok, false);
  assert.ok(idleRes.errors.some(e => e.includes('run1.secondTurn: session did not reach idle')));

  const missingToken = makeValidSummary();
  missingToken.run1.conversation.secondTurn.assistantHasFinal = false;
  const tokenRes = validateRoundtripSummary(missingToken);
  assert.equal(tokenRes.ok, false);
  assert.ok(tokenRes.errors.some(e => e.includes('run1.secondTurn: assistantHasFinal must be true')));

  const wrongCount = makeValidSummary();
  wrongCount.run1.conversation.mockConversationRequests = 1;
  wrongCount.run1.conversation.secondTurn.mockConversationRequests = 1;
  const countRes = validateRoundtripSummary(wrongCount);
  assert.equal(countRes.ok, false);
  assert.ok(countRes.errors.some(e => e.includes('expected exactly 2 mock conversation requests')));
  assert.ok(countRes.errors.some(e => e.includes('run1.secondTurn: expected cumulative mock conversation request count 2')));

  const firstCount = makeValidSummary();
  firstCount.run1.conversation.mockConversationRequestsAfterFirstTurn = 2;
  const firstRes = validateRoundtripSummary(firstCount);
  assert.equal(firstRes.ok, false);
  assert.ok(firstRes.errors.some(e => e.includes('expected exactly 1 mock conversation request after the first turn')));
});

test('R5 history order: reordered, missing, or extra events after the second turn are rejected', () => {
  const swapped = makeValidSummary();
  swapped.run1.conversation.history.order = [
    'user:turn1',
    'turnEnd:1:completed',
    'assistant:turn1:complete',
    'user:turn2',
    'assistant:turn2:complete',
    'turnEnd:2:completed',
  ];
  const swappedRes = validateRoundtripSummary(swapped);
  assert.equal(swappedRes.ok, false);
  assert.ok(swappedRes.errors.some(e => e.includes('run1.conversation.history: history order mismatch')));

  const missingTurn = makeValidSummary();
  missingTurn.run1.conversation.history.order = [...ROUNDTRIP_EXPECTED_HISTORY.afterFirstTurn];
  const missingRes = validateRoundtripSummary(missingTurn);
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.errors.some(e => e.includes('run1.conversation.history: history order mismatch')));

  const firstTurnWrong = makeValidSummary();
  firstTurnWrong.run1.conversation.historyAfterFirstTurn.order = ['assistant:turn1:complete', 'user:turn1', 'turnEnd:1:completed'];
  const firstRes = validateRoundtripSummary(firstTurnWrong);
  assert.equal(firstRes.ok, false);
  assert.ok(firstRes.errors.some(e => e.includes('run1.conversation.historyAfterFirstTurn: history order mismatch')));

  const notArray = makeValidSummary();
  notArray.run1.conversation.history = { order: 'user:turn1' };
  const notArrayRes = validateRoundtripSummary(notArray);
  assert.equal(notArrayRes.ok, false);
  assert.ok(notArrayRes.errors.some(e => e.includes('run1.conversation.history: missing ordered history')));
});

test('R5 Zstd persistence: both initial turns must be present in decompressed session files', () => {
  const s = makeValidSummary();
  s.run1.persistence.zstdContainsAllPrompts = false;
  s.run1.persistence.zstdContainsAllFinals = false;
  s.run1.persistence.zstdContainsAllPartials = false;
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('missing one or more persisted prompts/final responses')));
  assert.ok(res.errors.some(e => e.includes('missing one or more persisted partial responses')));
});

test('R5 restart: reordered restored history or replayed requests are rejected', () => {
  const reordered = makeValidSummary();
  reordered.run2.restore.history.order = [...ROUNDTRIP_EXPECTED_HISTORY.afterSecondTurn].reverse();
  const reorderedRes = validateRoundtripSummary(reordered);
  assert.equal(reorderedRes.ok, false);
  assert.ok(reorderedRes.errors.some(e => e.includes('run2.restore.history: history order mismatch')));

  const replay = makeValidSummary();
  replay.run2.restore.newMockConversationRequests = 1;
  replay.run2.restore.newMockTotalRequests = 1;
  const replayRes = validateRoundtripSummary(replay);
  assert.equal(replayRes.ok, false);
  assert.ok(replayRes.errors.some(e => e.includes('unexpected replay on restart')));
  assert.ok(replayRes.errors.some(e => e.includes('unexpected mock requests on restart')));

  const missing = makeValidSummary();
  delete missing.run2.restore.history;
  const missingRes = validateRoundtripSummary(missing);
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.errors.some(e => e.includes('run2.restore.history: missing ordered history')));
});

test('R5 post-restore turn: missing prompt/response, wrong count, or wrong history is rejected', () => {
  const missing = makeValidSummary();
  delete missing.run2.postRestore;
  const missingRes = validateRoundtripSummary(missing);
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.errors.some(e => e.includes('missing post-restore additional user message verification')));

  const noFinal = makeValidSummary();
  noFinal.run2.postRestore.assistantHasFinal = false;
  noFinal.run2.postRestore.running = true;
  const noFinalRes = validateRoundtripSummary(noFinal);
  assert.equal(noFinalRes.ok, false);
  assert.ok(noFinalRes.errors.some(e => e.includes('run2.postRestore: assistantHasFinal must be true')));
  assert.ok(noFinalRes.errors.some(e => e.includes('run2.postRestore: session did not reach idle')));

  const wrongCount = makeValidSummary();
  wrongCount.run2.postRestore.mockConversationRequests = 2;
  const countRes = validateRoundtripSummary(wrongCount);
  assert.equal(countRes.ok, false);
  assert.ok(countRes.errors.some(e => e.includes('run2.postRestore: expected cumulative mock conversation request count 3')));

  const wrongHistory = makeValidSummary();
  wrongHistory.run2.postRestore.history.order = [...ROUNDTRIP_EXPECTED_HISTORY.afterSecondTurn];
  const historyRes = validateRoundtripSummary(wrongHistory);
  assert.equal(historyRes.ok, false);
  assert.ok(historyRes.errors.some(e => e.includes('run2.postRestore.history: history order mismatch')));

  const wrongSession = makeValidSummary();
  wrongSession.run2.postRestore.sessionId = 'other';
  const sessionRes = validateRoundtripSummary(wrongSession);
  assert.equal(sessionRes.ok, false);
  assert.ok(sessionRes.errors.some(e => e.includes('run2.postRestore: sessionId mismatch')));
});

test('R5 streaming cancellation: every required abort signal must be verified', () => {
  const cases = [
    ['cancelAccepted', false, 'session/cancel was not accepted'],
    ['promptAccepted', false, 'cancellation prompt was not accepted'],
    ['providerRequestObserved', false, 'mock provider did not observe'],
    ['providerPartialSent', false, 'did not flush the partial streaming token'],
    ['hostPartialObserved', false, 'DSH Host did not observe the streamed partial delta'],
    ['providerStreamClosed', false, 'stream was not closed after cancellation'],
    ['userMessagePresent', false, 'missing cancellation user prompt'],
    ['assistantHasPartial', false, 'missing interrupted partial assistant response'],
    ['assistantHasFinal', true, 'unexpectedly contains a final response token'],
    ['mockConversationRequests', 3, 'expected cumulative mock conversation request count 4'],
  ];
  for (const [field, value, expectedError] of cases) {
    const s = makeValidSummary();
    s.run2.cancellation[field] = value;
    const res = validateRoundtripSummary(s);
    assert.equal(res.ok, false, `${field} mutation must fail`);
    assert.ok(res.errors.some(e => e.includes(expectedError)), `${field}: ${res.errors.join('; ')}`);
  }
  const stuck = makeValidSummary();
  stuck.run2.cancellation.waitReason = 'timeout';
  stuck.run2.cancellation.running = true;
  const stuckRes = validateRoundtripSummary(stuck);
  assert.equal(stuckRes.ok, false);
  assert.ok(stuckRes.errors.some(e => e.includes('run2.cancellation: cancelled session did not reach idle')));

  const completedInstead = makeValidSummary();
  completedInstead.run2.cancellation.history.order = ROUNDTRIP_EXPECTED_HISTORY.afterCancellation.map(label =>
    label === 'assistant:turn4:interrupted'
      ? 'assistant:turn4:complete'
      : label === 'turnEnd:4:aborted:user'
        ? 'turnEnd:4:completed'
        : label);
  const completedRes = validateRoundtripSummary(completedInstead);
  assert.equal(completedRes.ok, false);
  assert.ok(completedRes.errors.some(e => e.includes('run2.cancellation.history: history order mismatch')));

  const missing = makeValidSummary();
  delete missing.run2.cancellation;
  const missingRes = validateRoundtripSummary(missing);
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.errors.some(e => e.includes('missing streaming cancellation verification')));
});

test('R5 same-session reuse after cancellation: incomplete reuse or wrong order is rejected', () => {
  const noFinal = makeValidSummary();
  noFinal.run2.reuseAfterCancel.assistantHasFinal = false;
  noFinal.run2.reuseAfterCancel.mockConversationRequests = 4;
  const noFinalRes = validateRoundtripSummary(noFinal);
  assert.equal(noFinalRes.ok, false);
  assert.ok(noFinalRes.errors.some(e => e.includes('run2.reuseAfterCancel: assistantHasFinal must be true')));
  assert.ok(noFinalRes.errors.some(e => e.includes('run2.reuseAfterCancel: expected cumulative mock conversation request count 5')));

  const wrongOrder = makeValidSummary();
  wrongOrder.run2.reuseAfterCancel.history.order = [...ROUNDTRIP_EXPECTED_HISTORY.afterCancellation];
  const orderRes = validateRoundtripSummary(wrongOrder);
  assert.equal(orderRes.ok, false);
  assert.ok(orderRes.errors.some(e => e.includes('run2.reuseAfterCancel.history: history order mismatch')));

  const wrongSession = makeValidSummary();
  wrongSession.run2.reuseAfterCancel.sessionId = 'other';
  const sessionRes = validateRoundtripSummary(wrongSession);
  assert.equal(sessionRes.ok, false);
  assert.ok(sessionRes.errors.some(e => e.includes('run2.reuseAfterCancel: sessionId mismatch')));

  const missing = makeValidSummary();
  delete missing.run2.reuseAfterCancel;
  const missingRes = validateRoundtripSummary(missing);
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.errors.some(e => e.includes('missing same-session reuse after cancellation verification')));
});

test('R5 final restart: complete persisted history is required and replay is rejected', () => {
  const missingRun = makeValidSummary();
  delete missingRun.run3;
  const missingRunRes = validateRoundtripSummary(missingRun);
  assert.equal(missingRunRes.ok, false);
  assert.ok(missingRunRes.errors.some(e => e.includes('missing run3')));

  const truncated = makeValidSummary();
  truncated.run3.restore.history.order = [...ROUNDTRIP_EXPECTED_HISTORY.afterCancellation];
  const truncatedRes = validateRoundtripSummary(truncated);
  assert.equal(truncatedRes.ok, false);
  assert.ok(truncatedRes.errors.some(e => e.includes('run3.restore.history: history order mismatch')));

  const replay = makeValidSummary();
  replay.run3.restore.newMockConversationRequests = 1;
  replay.run3.restore.newMockTotalRequests = 1;
  const replayRes = validateRoundtripSummary(replay);
  assert.equal(replayRes.ok, false);
  assert.ok(replayRes.errors.some(e => e.includes('unexpected replay on final restart')));
  assert.ok(replayRes.errors.some(e => e.includes('unexpected mock requests on final restart')));

  const otherSession = makeValidSummary();
  otherSession.run3.restore.sessionId = 'sess-other';
  const otherRes = validateRoundtripSummary(otherSession);
  assert.equal(otherRes.ok, false);
  assert.ok(otherRes.errors.some(e => e.includes('run3: restored sessionId mismatch')));
});

test('R5 request accounting: post-restart conversation/title deltas and final drift are rejected', () => {
  const fewerTitles = makeValidSummary();
  fewerTitles.mockBeforeFinalRestart = { totalRequests: 5, conversationRequests: 5, titleRequests: 0 };
  fewerTitles.mockSummary = { totalRequests: 5, conversationRequests: 5, titleRequests: 0 };
  const fewerRes = validateRoundtripSummary(fewerTitles);
  assert.equal(fewerRes.ok, false);
  assert.ok(fewerRes.errors.some(e => e.includes('title request count decreased after restart')));

  const wrongDelta = makeValidSummary();
  wrongDelta.mockBeforeFinalRestart = { totalRequests: 5, conversationRequests: 4, titleRequests: 1 };
  wrongDelta.mockSummary = { totalRequests: 5, conversationRequests: 4, titleRequests: 1 };
  const deltaRes = validateRoundtripSummary(wrongDelta);
  assert.equal(deltaRes.ok, false);
  assert.ok(deltaRes.errors.some(e => e.includes('expected conversationRequests === 5 after cancellation and reuse')));
  assert.ok(deltaRes.errors.some(e => e.includes('expected 3 new conversation requests after restart')));
  assert.ok(deltaRes.errors.some(e => e.includes('expected final conversationRequests === 5')));

  const inconsistentTotal = makeValidSummary();
  inconsistentTotal.mockBeforeFinalRestart.totalRequests = 7;
  const totalRes = validateRoundtripSummary(inconsistentTotal);
  assert.equal(totalRes.ok, false);
  assert.ok(totalRes.errors.some(e => e.includes('mockBeforeFinalRestart: totalRequests (7) !== conversationRequests + titleRequests (6)')));
});

test('R5 mock classification: a later turn picks the latest user prompt, not an earlier transcript nonce', () => {
  const specs = [
    { id: ROUNDTRIP_PROMPT_IDS.firstTurn, nonce: 'NONCE_TURN_ONE' },
    { id: ROUNDTRIP_PROMPT_IDS.secondTurn, nonce: 'NONCE_TURN_TWO' },
    { id: ROUNDTRIP_PROMPT_IDS.afterRestore, nonce: 'NONCE_TURN_THREE' },
  ];
  const secondTurnBody = JSON.stringify({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Please reply with token NONCE_TURN_ONE' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'answer one' }] },
      { role: 'user', content: [{ type: 'text', text: 'Please reply with token NONCE_TURN_TWO' }] },
    ],
  });
  assert.equal(findMockPrompt(secondTurnBody, specs)?.id, ROUNDTRIP_PROMPT_IDS.secondTurn);
  assert.deepEqual(classifyMockRequestDetailed(secondTurnBody, specs), {
    kind: 'conversation',
    promptId: ROUNDTRIP_PROMPT_IDS.secondTurn,
  });

  const thirdTurnBody = JSON.stringify({
    messages: [
      { role: 'user', content: 'Please reply with token NONCE_TURN_ONE' },
      { role: 'assistant', content: 'answer one' },
      { role: 'user', content: 'Please reply with token NONCE_TURN_TWO' },
      { role: 'assistant', content: 'answer two' },
      { role: 'user', content: [{ type: 'text', text: 'Please reply with token NONCE_TURN_THREE' }] },
    ],
  });
  assert.equal(findMockPrompt(thirdTurnBody, specs)?.id, ROUNDTRIP_PROMPT_IDS.afterRestore);

  const titleBody = JSON.stringify({
    messages: [{ role: 'user', content: 'Generate a concise title for: NONCE_TURN_TWO' }],
  });
  assert.deepEqual(classifyMockRequestDetailed(titleBody, specs), { kind: 'title', promptId: null });
  assert.deepEqual(classifyMockRequestDetailed('{"messages":[]}', specs), { kind: 'auxiliary', promptId: null });

  const unknownLatest = JSON.stringify({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Please reply with token NONCE_TURN_ONE' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'answer one' }] },
      { role: 'user', content: [{ type: 'text', text: 'Summarize the conversation in five words' }] },
    ],
  });
  assert.equal(findMockPrompt(unknownLatest, specs), null);
  assert.deepEqual(classifyMockRequestDetailed(unknownLatest, specs), { kind: 'auxiliary', promptId: null });
});

test('R5 history extraction: labels durable user/assistant/turn-end events and ignores injected context', () => {
  const specs = [
    { id: 'turn1', nonce: 'P1', partialToken: 'PA1', finalToken: 'FA1' },
    { id: 'turn4', nonce: 'P4', partialToken: 'PA4', finalToken: 'FA4' },
    { id: 'turn5', nonce: 'P5', partialToken: 'PA5', finalToken: 'FA5' },
  ];
  const eventsPage = {
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 0, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 1, data: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current working directory: /tmp' }] } } },
      { type: 'event', event: { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Please reply with token P1' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 3, data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'PA1 FA1' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } } },
      { type: 'event', event: { type: 'user/message', seq: 5, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Please reply with token P4' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 6, data: { turn: 4, interrupted: true, message: { role: 'assistant', content: [{ type: 'text', text: 'PA4' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 7, data: { turn: 4, reason: { kind: 'aborted', reason: { kind: 'user' } } } } },
      { type: 'event', event: { type: 'user/message', seq: 8, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Please reply with token P5' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 9, data: { turn: 5, message: { role: 'assistant', content: [{ type: 'text', text: 'PA5 FA5' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 10, data: { turn: 5, reason: { kind: 'completed' } } } },
    ],
  };
  const history = summarizeSessionHistory(eventsPage, specs);
  assert.deepEqual(history.order, [
    'user:turn1',
    'assistant:turn1:complete',
    'turnEnd:1:completed',
    'user:turn4',
    'assistant:turn4:interrupted',
    'turnEnd:4:aborted:user',
    'user:turn5',
    'assistant:turn5:complete',
    'turnEnd:5:completed',
  ]);
  assert.deepEqual(summarizeSessionHistory({ records: [] }, specs), { order: [] });
  assert.deepEqual(summarizeSessionHistory(null, specs), { order: [] });
});

test('R4: validateHostLifecycle re-validates starting.runId and ready.url even when ev.ok is true', () => {
  for (const badRunId of [undefined, null, '', 123, 'not-a-uuid', '11111111-1111-4111-8111-11111111111']) {
    const events = makeValidEvents(VALID_UUID_1, 41234);
    if (badRunId === undefined) delete events[0].runId;
    else events[0].runId = badRunId;
    const lc = validateHostLifecycle(events, 0, null);
    assert.equal(lc.ok, false, `expected invalid runId=${JSON.stringify(badRunId)} to fail`);
    assert.ok(lc.errors.some(e => e.includes('starting.runId must be a UUID')), lc.errors.join('; '));
  }

  for (const badUrl of [undefined, null, '', 42, 'https://example.com/', 'http://127.0.0.1/', 'http://127.0.0.1:41234/path', 'http://127.0.0.1:41234/?token=x']) {
    const events = makeValidEvents(VALID_UUID_1, 41234);
    if (badUrl === undefined) delete events[1].url;
    else events[1].url = badUrl;
    const lc = validateHostLifecycle(events, 0, null);
    assert.equal(lc.ok, false, `expected invalid url=${JSON.stringify(badUrl)} to fail`);
    assert.ok(lc.errors.some(e => e.includes('ready.url must be a loopback')), lc.errors.join('; '));
  }
});

test('R4: validateHostLifecycle rejects null/non-object elements without throwing and validates platform-session shapes', () => {
  const withNullFirst = [null, ...makeValidEvents(VALID_UUID_1, 41234)];
  const lcNullFirst = validateHostLifecycle(withNullFirst, 0, null);
  assert.equal(lcNullFirst.ok, false);
  assert.ok(lcNullFirst.errors.some(e => e.includes('invalid IPC event at index 0')));

  const withNullMid = [...makeValidEvents(VALID_UUID_1, 41234)];
  withNullMid.splice(2, 0, null);
  const lcNullMid = validateHostLifecycle(withNullMid, 0, null);
  assert.equal(lcNullMid.ok, false);
  assert.ok(lcNullMid.errors.some(e => e.includes('invalid IPC event at index 2')));

  const badSummaryNotif = makeValidEvents(VALID_UUID_1, 41234);
  delete badSummaryNotif[2].hasSession;
  const lcBadNotif = validateHostLifecycle(badSummaryNotif, 0, null);
  assert.equal(lcBadNotif.ok, false);
  assert.ok(lcBadNotif.errors.some(e => e.includes('missing boolean hasSession')));

  const badRawNotif = makeValidEvents(VALID_UUID_1, 41234);
  badRawNotif[2] = { ok: true, type: 'platform-session', lifecycle: false, session: { origin: 'http://evil.example', token: 'tok', userId: 'u1' } };
  const lcBadRaw = validateHostLifecycle(badRawNotif, 0, null);
  assert.equal(lcBadRaw.ok, false);
  assert.ok(lcBadRaw.errors.some(e => e.includes('invalid platform-session payload')));

  const unknownType = makeValidEvents(VALID_UUID_1, 41234);
  unknownType.splice(2, 0, { ok: true, type: 'unknown-ev', lifecycle: false });
  const lcUnknown = validateHostLifecycle(unknownType, 0, null);
  assert.equal(lcUnknown.ok, false);
  assert.ok(lcUnknown.errors.some(e => e.includes('unknown DesktopHostEvent type')));
});

test('R4: validateRoundtripSummary rejects missing/invalid starting.runId or ready.url across run1..run3 and duplicate runId, while allowing port reuse', () => {
  for (const runKey of ['run1', 'run2', 'run3']) {
    for (const [type, field] of [['starting', 'runId'], ['ready', 'url']]) {
      const s = makeValidSummary();
      const ev = s[runKey].events.find(e => e.type === type);
      delete ev[field];
      const res = validateRoundtripSummary(s);
      assert.equal(res.ok, false, `${runKey} missing ${type}.${field} must fail`);
      assert.ok(res.errors.some(e => e.startsWith(`${runKey}:`)), res.errors.join('; '));
    }
  }

  for (const [a, b] of [['run1', 'run2'], ['run2', 'run3'], ['run1', 'run3']]) {
    const s = makeValidSummary();
    const runIdA = s[a].events.find(e => e.type === 'starting').runId;
    s[b].events.find(e => e.type === 'starting').runId = runIdA.toUpperCase();
    const res = validateRoundtripSummary(s);
    assert.equal(res.ok, false, `duplicate runId between ${a} and ${b} must fail`);
    assert.ok(res.errors.some(e => e.includes('duplicate starting.runId')), res.errors.join('; '));
  }

  // Port reuse across startups is allowed.
  const reusedPort = makeValidSummary();
  for (const runKey of ['run1', 'run2', 'run3']) {
    reusedPort[runKey].events.find(e => e.type === 'ready').url = 'http://127.0.0.1:41234/';
  }
  const reuseRes = validateRoundtripSummary(reusedPort);
  assert.equal(reuseRes.ok, true, reuseRes.errors.join('; '));
});

test('validateHostLifecycle: rejects mixed platform-session with inconsistent or non-boolean hasSession', () => {
  const baseEvents = [
    { ok: true, type: 'starting', lifecycle: true, runId: VALID_UUID_1 },
    { ok: true, type: 'ready', lifecycle: true, url: 'http://127.0.0.1:41234/' },
    {
      ok: true,
      type: 'platform-session',
      lifecycle: false,
      session: null,
      hasSession: true,
    },
    { ok: true, type: 'shutdown-complete', lifecycle: true },
  ];
  const res = validateHostLifecycle(baseEvents, 0, null);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('inconsistent hasSession')));
});

test('openSessionFollowObserver: deterministically observes partial deltas across varied intervals', async () => {
  for (const delayMs of [0, 30, 120]) {
    let sentOpen = null;
    class FakeWebSocket extends EventTarget {
      constructor(url, opts) {
        super();
        this.url = url;
        this.opts = opts;
        this.readyState = 0;
        queueMicrotask(() => {
          this.readyState = 1;
          this.dispatchEvent(new Event('open'));
        });
      }
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.type === 'open') {
          sentOpen = msg;
          queueMicrotask(() => {
            this.dispatchEvent(new MessageEvent('message', {
              data: JSON.stringify({
                type: 'item',
                streamId: msg.streamId,
                value: { type: 'snapshot', cursor: 1, records: [], hasMore: false, projections: {} },
              }),
            }));
          });
          setTimeout(() => {
            if (this.readyState !== 1) return;
            this.dispatchEvent(new MessageEvent('message', {
              data: JSON.stringify({
                type: 'item',
                streamId: msg.streamId,
                value: {
                  type: 'assistant-stream',
                  frame: { type: 'chunk', chunk: { text: `PARTIAL_TOKEN_${delayMs}` } },
                },
              }),
            }));
          }, delayMs);
        }
      }
      close() {
        this.readyState = 3;
      }
    }

    const obs = await openSessionFollowObserver('http://127.0.0.1:41234', 'sec123', 'sess-1', {
      readyTimeoutMs: 2000,
      WebSocketImpl: FakeWebSocket,
    });
    assert.equal(sentOpen.endpoint, 'session/follow');
    assert.equal(sentOpen.payload.args.request.assistantStream, true);
    const res = await obs.waitForToken(`PARTIAL_TOKEN_${delayMs}`, 2000);
    obs.close();
    assert.equal(res.observed, true);
    assert.equal(res.source, 'assistant-stream');
    assert.equal(res.reason, null);
  }
});

test('openSessionFollowObserver: returns explicit failure reasons on timeout, stream error, and premature end', async () => {
  const makeFakeWs = onOpenMsg => class FakeWebSocket extends EventTarget {
    constructor() {
      super();
      this.readyState = 0;
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      });
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === 'open') {
        queueMicrotask(() => {
          this.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({
              type: 'item',
              streamId: msg.streamId,
              value: { type: 'snapshot', cursor: 1, records: [], hasMore: false, projections: {} },
            }),
          }));
          onOpenMsg(this, msg.streamId);
        });
      }
    }
    close() { this.readyState = 3; }
  };

  const obsTimeout = await openSessionFollowObserver('http://127.0.0.1:41234', 'sec', 's1', {
    WebSocketImpl: makeFakeWs(() => {}),
  });
  const timeoutRes = await obsTimeout.waitForToken('NEVER_ARRIVES', 40);
  obsTimeout.close();
  assert.equal(timeoutRes.observed, false);
  assert.equal(timeoutRes.reason, 'timeout-after-40ms');

  const obsErr = await openSessionFollowObserver('http://127.0.0.1:41234', 'sec', 's1', {
    WebSocketImpl: makeFakeWs((ws, streamId) => {
      setTimeout(() => {
        ws.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({
            type: 'error',
            streamId,
            error: { code: 'session/not-found', message: 'gone', details: {} },
          }),
        }));
      }, 10);
    }),
  });
  const errRes = await obsErr.waitForToken('TOKEN', 1000);
  obsErr.close();
  assert.equal(errRes.observed, false);
  assert.equal(errRes.reason, 'stream-error:session/not-found:gone');

  const obsEnd = await openSessionFollowObserver('http://127.0.0.1:41234', 'sec', 's1', {
    WebSocketImpl: makeFakeWs((ws, streamId) => {
      setTimeout(() => {
        ws.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ type: 'end', streamId }),
        }));
      }, 10);
    }),
  });
  const endRes = await obsEnd.waitForToken('TOKEN', 1000);
  obsEnd.close();
  assert.equal(endRes.observed, false);
  assert.equal(endRes.reason, 'stream-ended');
});

test('validateRoundtripSummary: rejects concurrentScenario failures and cross-session leakage', () => {
  const missing = makeValidSummary();
  delete missing.concurrentScenario;
  assert.equal(validateRoundtripSummary(missing).ok, false);

  const sameId = makeValidSummary();
  sameId.concurrentScenario.scenario.sessionB = sameId.concurrentScenario.scenario.sessionA;
  const sameRes = validateRoundtripSummary(sameId);
  assert.equal(sameRes.ok, false);
  assert.ok(sameRes.errors.some(e => e.includes('distinct sessions')));

  const leaked = makeValidSummary();
  leaked.concurrentScenario.scenario.cancelled.otherSessionLeaked = true;
  const leakedRes = validateRoundtripSummary(leaked);
  assert.equal(leakedRes.ok, false);
  assert.ok(leakedRes.errors.some(e => e.includes('leaked tokens from sibling session')));

  const unobs = makeValidSummary();
  unobs.concurrentScenario.scenario.cancelled.hostPartialObserved = false;
  const unobsRes = validateRoundtripSummary(unobs);
  assert.equal(unobsRes.ok, false);
  assert.ok(unobsRes.errors.some(e => e.includes('did not observe partial delta')));
});

test('openSessionFollowObserver: close() immediately settles pending waitForToken waiters without timer leak', async () => {
  class HangingWs extends EventTarget {
    constructor() {
      super();
      this.readyState = 0;
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      });
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === 'open') {
        queueMicrotask(() => {
          this.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({
              type: 'item',
              streamId: msg.streamId,
              value: { type: 'snapshot', cursor: 1, records: [], hasMore: false, projections: {} },
            }),
          }));
        });
      }
    }
    close() { this.readyState = 3; }
  }
  const obs = await openSessionFollowObserver('http://127.0.0.1:41234', 'sec', 's1', {
    WebSocketImpl: HangingWs,
  });
  const pending = obs.waitForToken('NEVER_ARRIVES', 60000);
  obs.close();
  obs.close(); // idempotent
  const res = await pending;
  assert.equal(res.observed, false);
  assert.equal(res.reason, 'observer-closed');
  const afterClose = await obs.waitForToken('NEVER_ARRIVES', 60000);
  assert.equal(afterClose.observed, false);
  assert.equal(afterClose.reason, 'observer-closed');
});

test('validateRoundtripSummary: rejects concurrentScenario with invalid lifecycle or missing diagnostics', () => {
  const badLc = makeValidSummary();
  badLc.concurrentScenario.events = [];
  const lcRes = validateRoundtripSummary(badLc);
  assert.equal(lcRes.ok, false);
  assert.ok(lcRes.errors.some(e => e.includes('concurrentScenario: no IPC events recorded')));

  const badDiag = makeValidSummary();
  delete badDiag.concurrentScenario.diagnostics;
  const diagRes = validateRoundtripSummary(badDiag);
  assert.equal(diagRes.ok, false);
  assert.ok(diagRes.errors.some(e => e.includes('concurrentScenario') && e.includes('diagnostics')));
});
