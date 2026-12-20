// Negative counterexample & positive unit tests for DSH Desktop Host round-trip validation.
// Specifically encodes the observed Run 50625845119 failure so a false pass cannot recur.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyMockRequest,
  validateDesktopHostEvent,
  validateHostLifecycle,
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
      },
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
      },
    },
  };
}

test('valid round-trip summary with platform-session notifications passes', () => {
  const res = validateRoundtripSummary(makeValidSummary(), ['secret-run-1', 'secret-run-2']);
  assert.equal(res.ok, true, `expected valid summary to pass, got errors: ${res.errors.join('; ')}`);
});

test('counterexample: observed Run 50625845119 failure (HTTP 401, mockRequests=0, clean IPC) is rejected', () => {
  const run50625845119 = {
    run1: {
      code: 0,
      signal: null,
      events: makeValidEvents(VALID_UUID_1, 38911),
      auth: {
        unauthenticated: { status: 401, bytes: 13527 },
        wrongCookie: { status: 401, bytes: 13527 },
        unauthenticatedApi: { status: 401, bytes: 12 },
        authenticated: { status: 401, bytes: 13527 },
      },
      conversation: {
        workspaceId: '',
        sessionId: '',
        promptAccepted: false,
        waitReason: null,
        running: null,
        mockConversationRequests: 0,
        mockTitleRequests: 0,
        userMessagePresent: false,
        assistantHasPartial: false,
        assistantHasFinal: false,
      },
      persistence: { dshHomeFiles: 3, sessionFilesCount: 0, zstdFilesCount: 0 },
    },
    run2: {
      code: 0,
      signal: null,
      events: makeValidEvents(VALID_UUID_2, 38912),
      auth: {
        unauthenticated: { status: 401, bytes: 13527 },
        wrongCookie: { status: 401, bytes: 13527 },
        unauthenticatedApi: { status: 401, bytes: 12 },
        authenticated: { status: 401, bytes: 13527 },
      },
      restore: {
        sessionListed: false,
        sessionId: '',
        userMessagePresent: false,
        assistantHasPartial: false,
        assistantHasFinal: false,
        newMockConversationRequests: 0,
      },
    },
  };
  const res = validateRoundtripSummary(run50625845119);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('authenticated GET / must return 200')));
  assert.ok(res.errors.some(e => e.includes('mock conversation request')));
});

test('counterexample: authenticated 404 is rejected even with valid IPC', () => {
  const s = makeValidSummary();
  s.run1.auth.authenticated = { status: 404, bytes: 9 };
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('must return 200, got 404')));
});

test('counterexample: unauthenticated 200 (auth bypass) is rejected', () => {
  const s = makeValidSummary();
  s.run1.auth.unauthenticated = { status: 200, bytes: 2048 };
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('unauthenticated GET / must return 401')));
});

test('counterexample: 0 conversation requests is rejected', () => {
  const s = makeValidSummary();
  s.run1.conversation.mockConversationRequests = 0;
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('expected exactly 1 mock conversation request')));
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

test('counterexample: replay on restart is rejected', () => {
  const s = makeValidSummary();
  s.run2.restore.newMockConversationRequests = 1;
  const res = validateRoundtripSummary(s);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('unexpected replay on restart')));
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

  const dupReadyLc = validateHostLifecycle(
    [
      validateDesktopHostEvent({ type: 'starting', runId: VALID_UUID_1 }),
      validateDesktopHostEvent({ type: 'ready', url: 'http://127.0.0.1:4000/' }),
      validateDesktopHostEvent({ type: 'ready', url: 'http://127.0.0.1:4000/' }),
      validateDesktopHostEvent({ type: 'shutdown-complete' }),
    ],
    0,
    null,
  );
  assert.equal(dupReadyLc.ok, false);
});

test('counterexample: secret leaked into summary is rejected', () => {
  const s = makeValidSummary();
  s.run1.leaked = 'top-secret-cookie-value';
  const res = validateRoundtripSummary(s, ['top-secret-cookie-value']);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes('secret leaked')));
});
