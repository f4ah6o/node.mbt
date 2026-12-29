import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateKnownDifferences,
  evaluateNodeMbtEvidence,
  evaluateVerifyReport,
  loadKnownDifferences,
} from './integration_evidence.mjs';
import {
  ROUNDTRIP_EXPECTED_HISTORY,
  ROUNDTRIP_SUMMARY_SCHEMA_VERSION,
  summarizeChildOutput,
  validateDesktopHostEvent,
} from './dsh_host_roundtrip_lib.mjs';

const SHA1 = 'd5b3fbd15b1c382791acb154b2ad218257bb338a';
const NORMAL_SHA256 = '74194971b9574d6b91152a2cc112e36bfb3f4cb2b55ad2f5e1d175dc5ba7ec9b';
const DIAG_SHA256 = '0aa408369bc089efd34ef2d8920d00058a347f796d133a30cb0c104dad48f442';
const OTHER_SHA256 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const NORMAL_BYTES = 50488152;

function makeAllPassSuites() {
  return {
    addon: { PASS: 13 },
    'addon-upstream': { PASS: 47 },
    apps: { PASS: 164 },
    browser: { PASS: 21 },
    buffer: { PASS: 10 },
    cli: { PASS: 19 },
    compare: { PASS: 158 },
    diagnostics: { PASS: 15 },
    'dsh-compat': { PASS: 6 },
    engine: { PASS: 7 },
    fs: { PASS: 43 },
    'fs-apps': { PASS: 13 },
    grpc: { PASS: 17 },
    http: { PASS: 35 },
    'http-cache': { PASS: 4 },
    'http-clients': { PASS: 33 },
    http2: { PASS: 37 },
    https: { PASS: 6 },
    interactive: { PASS: 4 },
    interop: { PASS: 3 },
    isolation: { PASS: 9 },
    net: { PASS: 65 },
    npm: { PASS: 11 },
    path: { PASS: 1 },
    'program-name': { PASS: 5 },
    semver: { PASS: 9 },
    serialization: { PASS: 25 },
    stream: { PASS: 64 },
    'stream-apps': { PASS: 4 },
    tls: { PASS: 56 },
    'tls-apps': { PASS: 63 },
    upstream: { PASS: 1354 },
    utilities: { PASS: 64 },
    wasm: { PASS: 16 },
    web: { PASS: 34 },
    'webpack-cache': { PASS: 16 },
    worker: { PASS: 50 },
    'worker-apps': { PASS: 6 },
    'zip-interop': { PASS: 4 },
    zlib: { PASS: 15 },
  };
}

function makeAllPassTotals() {
  return {
    browser: { PASS: 21 },
    landlock: { PASS: 9 },
    'moon-js': { PASS: 262 },
    'node-parent': { PASS: 3 },
    official: { PASS: 1354 },
    'official-addon': { PASS: 47 },
    'program-name': { PASS: 5 },
    repeated: { PASS: 9 },
    standalone: { PASS: 1058 },
    'standalone-policy': { PASS: 1 },
    'webpack-cache': { PASS: 16 },
    'zip-interop': { PASS: 3 },
  };
}

function totalsFromSuites(suites, moonPass = 262) {
  const direct = {
    'addon-upstream': 'official-addon',
    browser: 'browser',
    interop: 'node-parent',
    isolation: 'landlock',
    'program-name': 'program-name',
    'webpack-cache': 'webpack-cache',
    upstream: 'official',
  };
  const totals = {};
  const add = (target, source) => {
    for (const [status, count] of Object.entries(source || {})) {
      if (typeof count === 'number' && count > 0) target[status] = (target[status] || 0) + count;
    }
  };
  for (const [suite, group] of Object.entries(direct)) {
    totals[group] = { ...(suites[suite] || {}) };
  }
  totals['zip-interop'] = { ...(suites['zip-interop'] || {}) };
  totals['zip-interop'].PASS = (totalsPass(totals['zip-interop']) - 1);
  if (totals['zip-interop'].PASS === 0) delete totals['zip-interop'].PASS;
  totals['standalone-policy'] = { PASS: 1 };
  totals.standalone = {};
  for (const [suite, counts] of Object.entries(suites)) {
    if (suite in direct || suite === 'zip-interop' || suite === 'semver') continue;
    add(totals.standalone, counts);
  }
  totals.repeated = { ...(suites.semver || {}) };
  totals['moon-js'] = { PASS: moonPass };
  return totals;
}

function totalsPass(counts) {
  return counts?.PASS || 0;
}

function makeAuditPass() {
  return {
    link: 'PASS',
    zlib: true,
    sqlite: true,
    node_api: true,
    amaro: true,
    wasmtime: true,
    trace: 'PASS',
    execs: 1,
  };
}

function makeStrictPassVerifyReport(sha = NORMAL_SHA256, bytes = NORMAL_BYTES, { prebuilt = true } = {}) {
  return {
    prebuilt,
    commands: [
      { name: prebuilt ? 'browser' : 'build', exit: 0 },
      { name: 'moon', exit: 0 },
      { name: 'standalone', exit: 0, evidence: 'standalone' },
      { name: 'official', exit: 0, evidence: 'official' },
    ],
    binary_sha256: sha,
    binary_bytes: bytes,
    binary_sha256_after: sha,
    binary_bytes_after: bytes,
    missing: [],
    status: 'PASS',
    summary: {
      same_binary: true,
      binaries: {
        audit: sha,
        'semver-audit': sha,
        apps: sha,
        net: sha,
        upstream: sha,
      },
      audits: {
        audit: makeAuditPass(),
        'semver-audit': makeAuditPass(),
      },
      suites: makeAllPassSuites(),
      totals: makeAllPassTotals(),
      exceptions: [],
    },
  };
}

function makeValidHostSummary(sha = NORMAL_SHA256) {
  const mkRun = n => ({
    events: [
      { type: 'starting', runId: `${String(n).repeat(8)}-1111-4111-8111-111111111111` },
      { type: 'ready', url: `http://127.0.0.1:${40100 + n}/` },
      { type: 'platform-session', session: null },
      { type: 'shutdown-complete' },
    ].map(ev => validateDesktopHostEvent(ev)),
    auth: {
      unauthenticated: { status: 401, bytes: 16 },
      wrongCookie: { status: 401, bytes: 16 },
      unauthenticatedApi: { status: 401, bytes: 16 },
      authenticated: { status: 200, bytes: 240 },
    },
    code: 0,
    signal: null,
    workError: null,
    diagnostics: summarizeChildOutput('', ''),
  });
  const run1 = mkRun(1);
  const run2 = mkRun(2);
  const run3 = mkRun(3);
  run1.conversation = {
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
  };
  run1.persistence = {
    dshHomeFiles: 5,
    sessionFilesCount: 2,
    zstdFilesCount: 1,
    zstdDecompressedCount: 1,
    zstdContainsPrompt: true,
    zstdContainsFinal: true,
    zstdContainsAllPrompts: true,
    zstdContainsAllPartials: true,
    zstdContainsAllFinals: true,
  };
  run2.restore = {
    sessionListed: true,
    sessionId: 'sess-1',
    userMessagePresent: true,
    assistantHasPartial: true,
    assistantHasFinal: true,
    history: { order: [...ROUNDTRIP_EXPECTED_HISTORY.afterSecondTurn] },
    newMockConversationRequests: 0,
    newMockTotalRequests: 0,
  };
  run2.postRestore = {
    sessionId: 'sess-1',
    promptAccepted: true,
    waitReason: 'idle',
    running: false,
    mockConversationRequests: 3,
    userMessagePresent: true,
    assistantHasPartial: true,
    assistantHasFinal: true,
    history: { order: [...ROUNDTRIP_EXPECTED_HISTORY.afterRestoreTurn] },
  };
  run2.cancellation = {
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
  };
  run2.reuseAfterCancel = {
    sessionId: 'sess-1',
    promptAccepted: true,
    waitReason: 'idle',
    running: false,
    mockConversationRequests: 5,
    userMessagePresent: true,
    assistantHasPartial: true,
    assistantHasFinal: true,
    history: { order: [...ROUNDTRIP_EXPECTED_HISTORY.afterReuse] },
  };
  run3.restore = {
    sessionListed: true,
    sessionId: 'sess-1',
    history: { order: [...ROUNDTRIP_EXPECTED_HISTORY.afterReuse] },
    newMockConversationRequests: 0,
    newMockTotalRequests: 0,
  };
  const concurrentScenario = {
    label: 'concurrent-two-sessions',
    events: [
      { ok: true, type: 'starting', lifecycle: true, runId: '44444444-4444-4444-8444-444444444444' },
      { ok: true, type: 'ready', lifecycle: true, url: 'http://127.0.0.1:41237/' },
      { ok: true, type: 'shutdown-complete', lifecycle: true },
    ],
    diagnostics: summarizeChildOutput('', ''),
    code: 0,
    signal: null,
    workError: null,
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
  };
  return {
    schemaVersion: ROUNDTRIP_SUMMARY_SCHEMA_VERSION,
    executable_sha256: sha,
    run1,
    run2,
    run3,
    concurrentScenario,
    mockBeforeRestart: { totalRequests: 3, conversationRequests: 2, titleRequests: 1 },
    mockBeforeFinalRestart: { totalRequests: 6, conversationRequests: 5, titleRequests: 1 },
    mockSummary: { totalRequests: 6, conversationRequests: 5, titleRequests: 1 },
  };
}

function makeBaseInput() {
  return {
    sourceSha: SHA1,
    dirty: false,
    measured: true,
    os: 'linux',
    arch: 'amd64',
    toolchain: { moon: '0.1.20261207', node_oracle: 'v26.15.0' },
    profile: 'desktop-host-dsh-compat',
    dependencies: { dsh: '5cbf6b8d614020bb10f4c1343b0f26c61a40767f' },
    binaryBytes: NORMAL_BYTES,
    verifyBytesBefore: NORMAL_BYTES,
    verifyBytesAfter: NORMAL_BYTES,
    postExtractBytes: NORMAL_BYTES,
    binaryHashes: {
      build: NORMAL_SHA256,
      host: NORMAL_SHA256,
      verifyBefore: NORMAL_SHA256,
      verifyAfter: NORMAL_SHA256,
      preUpload: NORMAL_SHA256,
      postExtract: NORMAL_SHA256,
    },
    oracleRc: 0,
    nodeMbtRc: 0,
    hostSummary: makeValidHostSummary(),
    verifyRc: 0,
    verifyReport: makeStrictPassVerifyReport(),
    evidencePaths: {
      roundtrip: 'verify-out/host-roundtrip-node-mbt.json',
      cleanExit: 'verify-out/host-roundtrip-node-mbt.json',
      verify: 'verify-suite-out/evidence/verification.json',
    },
  };
}

test('path 1 (success): all checks PASS with matching normal binary SHA-256 authorizes adoption', () => {
  const res = evaluateNodeMbtEvidence(makeBaseInput());
  assert.equal(res.adoptionAllowed, true, JSON.stringify(res.errors));
  assert.equal(res.classification, 'adoption-candidate');
  assert.equal(res.document.schemaVersion, 1);
  assert.equal(res.document.repository, 'f4ah6o/node.mbt');
  assert.equal(res.document.arch, 'x64');
  assert.deepEqual(res.document.checks.map(c => [c.id, c.status]), [
    ['node.host.roundtrip', 'PASS'],
    ['node.host.cleanExit', 'PASS'],
    ['node.verify', 'PASS'],
  ]);
});

test('path 1b (success): non-prebuilt strict PASS with build command authorizes adoption', () => {
  const input = makeBaseInput();
  input.verifyReport = makeStrictPassVerifyReport(NORMAL_SHA256, NORMAL_BYTES, { prebuilt: false });
  const res = evaluateNodeMbtEvidence(input);
  assert.equal(res.adoptionAllowed, true, JSON.stringify(res.errors));
});

test('path 2 (failure): SIGABRT after shutdown-complete or verify FAIL blocks adoption (diagnostic-only)', () => {
  const input = makeBaseInput();
  input.nodeMbtRc = 1;
  input.hostSummary.run1.code = null;
  input.hostSummary.run1.signal = 'SIGABRT';
  input.verifyRc = 2;
  input.verifyReport = { status: 'INCOMPLETE', missing: [] };
  const res = evaluateNodeMbtEvidence(input);
  assert.equal(res.adoptionAllowed, false);
  assert.equal(res.classification, 'diagnostic-only');
  assert.equal(res.document.measured, true);
  assert.equal(res.document.checks.find(c => c.id === 'node.host.cleanExit').status, 'FAIL');
  assert.equal(res.document.checks.find(c => c.id === 'node.verify').status, 'FAIL');
});

test('path 3 (diag-build-failure): diagnostic build failure is recorded distinctly without reusing normal binary', () => {
  const input = makeBaseInput();
  input.nodeMbtRc = 1;
  input.hostSummary.run2.code = null;
  input.hostSummary.run2.signal = 'SIGABRT';
  input.diagBuildRc = 2;
  input.diagTestRc = 0; // must be ignored/null when diagBuildRc !== 0
  const res = evaluateNodeMbtEvidence(input);
  assert.equal(res.adoptionAllowed, false);
  assert.equal(res.document.metrics.diagnosticRun.buildRc, 2);
  assert.equal(res.document.metrics.diagnosticRun.testRc, null);
  assert.ok(res.document.metrics.diagnosticRun.note.includes('NOT reused'));
});

test('path 4 (hash-mismatch): diagnostic binary overwriting upload path is rejected', () => {
  const input = makeBaseInput();
  // Reproduce Run 50713130485 bug: preUpload/postExtract has diagnostic binary hash instead of normal hash
  input.binaryHashes.preUpload = DIAG_SHA256;
  input.binaryHashes.postExtract = DIAG_SHA256;
  const res = evaluateNodeMbtEvidence(input);
  assert.equal(res.adoptionAllowed, false);
  assert.equal(res.document.metrics.binaryIdentityOk, false);
  assert.ok(res.errors.some(e => e.includes('binary SHA-256 mismatch')));
});

for (const [label, change] of [
  ['host hash', x => { x.hostSummary.executable_sha256 = DIAG_SHA256; }],
  ['missing host executable_sha256', x => { delete x.hostSummary.executable_sha256; }],
  ['verify hash', x => { x.verifyReport.binary_sha256 = DIAG_SHA256; }],
  ['missing verify binary_sha256', x => { delete x.verifyReport.binary_sha256; }],
  ['missing verify binary_sha256_after', x => { delete x.verifyReport.binary_sha256_after; }],
  ['wrong verify binary_bytes', x => { x.verifyReport.binary_bytes = NORMAL_BYTES + 1; }],
  ['wrong postExtractBytes', x => { x.postExtractBytes = NORMAL_BYTES - 1; }],
  ['missing dirty', x => { delete x.dirty; }],
  ['missing bytes', x => { delete x.binaryBytes; }],
  ['missing extracted hash', x => { delete x.binaryHashes.postExtract; }],
  ['wrong supplied artifact', x => {
    x.artifacts = [{ name: 'dist/node-mbt', sha256: DIAG_SHA256, bytes: 177 }];
  }],
  ['missing measured', x => { delete x.measured; }],
  ['missing verify size', x => { delete x.verifyBytesBefore; }],
  ['whitespace evidence', x => { x.evidencePaths.verify = ' '; }],
  ['wrong profile dsh-host-release', x => { x.profile = 'dsh-host-release'; }],
  ['strict PASS missing summary.suites', x => { delete x.verifyReport.summary.suites; }],
  ['strict PASS missing commands', x => { delete x.verifyReport.commands; }],
  ['strict PASS wrong summary.binaries', x => {
    x.verifyReport.summary.binaries = { audit: OTHER_SHA256, 'semver-audit': OTHER_SHA256 };
  }],
  ['strict PASS non-empty exceptions', x => {
    x.verifyReport.summary.exceptions = [{ group: 'standalone', suite: 'apps', name: 'x', status: 'DIFF' }];
  }],
  ['strict PASS nonzero command exit', x => {
    x.verifyReport.commands.find(c => c.name === 'moon').exit = 1;
  }],
]) test('R4 ' + label, () => {
  const x = makeBaseInput();
  change(x);
  assert.equal(evaluateNodeMbtEvidence(x).adoptionAllowed, false);
});

function makeKnownDiffVerifyReport() {
  const knownDifferences = loadKnownDifferences();
  const auditPass = makeAuditPass();
  return {
    knownDifferences,
    netReport: {
      cases: [
        { name: 'family-v4', reference: { timeout: true, exit: -9 }, native: { exit: 0, stderr: '' } },
        { name: 'family-v6', reference: { timeout: true, exit: -9 }, native: { exit: 0, stderr: '' } },
      ],
    },
    verifyReport: {
      prebuilt: true,
      commands: [
        { name: 'browser', exit: 0 },
        { name: 'moon', exit: 0 },
        { name: 'standalone', exit: 1, evidence: 'standalone' },
        { name: 'official', exit: 1, evidence: 'official' },
      ],
      binary_sha256: NORMAL_SHA256,
      binary_bytes: NORMAL_BYTES,
      binary_sha256_after: NORMAL_SHA256,
      binary_bytes_after: NORMAL_BYTES,
      missing: [],
      status: 'INCOMPLETE',
      summary: {
        same_binary: true,
        binaries: {
          audit: NORMAL_SHA256,
          'semver-audit': NORMAL_SHA256,
          apps: NORMAL_SHA256,
          net: NORMAL_SHA256,
          upstream: NORMAL_SHA256,
        },
        audits: { audit: { ...auditPass }, 'semver-audit': { ...auditPass } },
        suites: {
          addon: { PASS: 13 },
          'addon-upstream': { PASS: 47 },
          apps: { PASS: 161, DIFF: 3 },
          browser: { PASS: 21 },
          buffer: { PASS: 10 },
          cli: { PASS: 19 },
          compare: { PASS: 158 },
          diagnostics: { PASS: 15 },
          'dsh-compat': { PASS: 5, SKIP: 1 },
          engine: { PASS: 7 },
          fs: { PASS: 43 },
          'fs-apps': { PASS: 13 },
          grpc: { PASS: 17 },
          http: { PASS: 35 },
          'http-cache': { PASS: 4 },
          'http-clients': { PASS: 33 },
          http2: { PASS: 37 },
          https: { PASS: 6 },
          interactive: { PASS: 4 },
          interop: { PASS: 3 },
          isolation: { PASS: 9 },
          net: { PASS: 63, REFERENCE_TIMEOUT: 2 },
          npm: { PASS: 11 },
          path: { PASS: 1 },
          'program-name': { PASS: 5 },
          semver: { PASS: 9 },
          serialization: { PASS: 25 },
          stream: { PASS: 64 },
          'stream-apps': { PASS: 4 },
          tls: { PASS: 56 },
          'tls-apps': { PASS: 63 },
          upstream: { PASS: 1362, SKIP: 1, DIFF: 1 },
          utilities: { PASS: 64 },
          wasm: { PASS: 16 },
          web: { PASS: 34 },
          'webpack-cache': { PASS: 16 },
          worker: { PASS: 49, DIFF: 1 },
          'worker-apps': { PASS: 6 },
          'zip-interop': { PASS: 4 },
          zlib: { PASS: 15 },
        },
        totals: {
          standalone: { PASS: 1051, DIFF: 4, SKIP: 1, REFERENCE_TIMEOUT: 2 },
          'official-addon': { PASS: 47 },
          browser: { PASS: 21 },
          'node-parent': { PASS: 3 },
          landlock: { PASS: 9 },
          'program-name': { PASS: 5 },
          repeated: { PASS: 9 },
          official: { PASS: 1362, SKIP: 1, DIFF: 1 },
          'webpack-cache': { PASS: 16 },
          'zip-interop': { PASS: 3 },
          'standalone-policy': { PASS: 1 },
          'moon-js': { PASS: 262, FAIL: 0 },
        },
        exceptions: knownDifferences.entries.map(e => ({
          group: e.group,
          suite: e.suite,
          name: e.name,
          status: e.expectedStatus,
        })),
      },
    },
  };
}

test('known-diff gate (positive): all 9 pinned exceptions, clean audits, and clean net candidates authorize adoption', () => {
  const { verifyReport, knownDifferences, netReport } = makeKnownDiffVerifyReport();
  const input = makeBaseInput();
  input.verifyRc = 1;
  input.verifyReport = verifyReport;
  input.knownDifferences = knownDifferences;
  input.netReport = netReport;
  const res = evaluateNodeMbtEvidence(input);
  assert.equal(res.adoptionAllowed, true, JSON.stringify(res.errors));
  assert.equal(res.classification, 'adoption-candidate');
  assert.equal(res.document.checks.find(c => c.id === 'node.verify').status, 'PASS');
  assert.equal(res.document.metrics.verifyRawRc, 1);
  assert.equal(res.document.metrics.knownDifferences.matchedCount, 9);
  assert.equal(res.document.metrics.knownDifferences.unregisteredCount, 0);
  assert.equal(res.document.metrics.verifySummaryTotals['moon-js'].PASS, 262);
});

test('known-diff gate (positive): fewer than 9 pinned exceptions (fixed case turned PASS) is allowed', () => {
  const scenario = makeKnownDiffVerifyReport();
  scenario.verifyReport.summary.exceptions = scenario.verifyReport.summary.exceptions.filter(
    e => !(e.suite === 'worker' && e.name === 'worker/locks-release'),
  );
  delete scenario.verifyReport.summary.suites.worker.DIFF;
  scenario.verifyReport.summary.suites.worker.PASS = 50;
  scenario.verifyReport.summary.totals.standalone.DIFF = 3;
  scenario.verifyReport.summary.totals.standalone.PASS = 1052;
  const input = makeBaseInput();
  input.verifyRc = 1;
  input.verifyReport = scenario.verifyReport;
  input.knownDifferences = scenario.knownDifferences;
  input.netReport = scenario.netReport;
  const res = evaluateNodeMbtEvidence(input);
  assert.equal(res.adoptionAllowed, true, JSON.stringify(res.errors));
  assert.equal(res.document.metrics.knownDifferences.matchedCount, 8);
});

test('known-diff gate (positive): standalone exit 0 with only the pinned dsh-compat SKIP is allowed', () => {
  const scenario = makeKnownDiffVerifyReport();
  const summary = scenario.verifyReport.summary;
  const upstream = summary.suites.upstream;
  summary.suites = makeAllPassSuites();
  summary.suites.upstream = { ...upstream };
  summary.suites['dsh-compat'] = { PASS: 5, SKIP: 1 };
  summary.totals = totalsFromSuites(summary.suites);
  summary.exceptions = summary.exceptions.filter(
    e => e.group === 'official' || (e.suite === 'dsh-compat' && e.status === 'SKIP'),
  );
  scenario.verifyReport.commands.find(c => c.name === 'standalone').exit = 0;
  const input = makeBaseInput();
  input.verifyRc = 1;
  input.verifyReport = scenario.verifyReport;
  input.knownDifferences = scenario.knownDifferences;
  input.netReport = scenario.netReport;
  const res = evaluateNodeMbtEvidence(input);
  assert.equal(res.adoptionAllowed, true, JSON.stringify(res.errors));
  assert.equal(res.document.metrics.knownDifferences.matchedCount, 3);
});

test('known-diff gate (negative): resolved SQLite custom-functions skip is unregistered', () => {
  const scenario = makeKnownDiffVerifyReport();
  const summary = scenario.verifyReport.summary;
  const obsolete = { group: 'official', suite: 'upstream', name: 'test-sqlite-custom-functions.js',
    status: 'CANDIDATE_SKIP' };
  summary.exceptions.push(obsolete);
  for (const counts of [summary.suites.upstream, summary.totals.official]) {
    counts.PASS--;
    counts.CANDIDATE_SKIP = 1;
  }
  const kd = evaluateKnownDifferences({
    ...scenario,
    expectedBinarySha256: NORMAL_SHA256,
    expectedBinaryBytes: NORMAL_BYTES,
  });
  assert.equal(kd.ok, false);
  assert.deepEqual(kd.unregistered, [obsolete]);
  const input = makeBaseInput();
  input.verifyRc = 1;
  input.verifyReport = scenario.verifyReport;
  input.knownDifferences = scenario.knownDifferences;
  input.netReport = scenario.netReport;
  const res = evaluateNodeMbtEvidence(input);
  assert.equal(res.adoptionAllowed, false);
});

test('known-diff gate (positive): SKIP-only exceptions with both commands exit 0 are allowed', () => {
  const scenario = makeKnownDiffVerifyReport();
  const summary = scenario.verifyReport.summary;
  summary.suites = makeAllPassSuites();
  summary.suites.upstream = { PASS: 1363, SKIP: 1 };
  summary.suites['dsh-compat'] = { PASS: 5, SKIP: 1 };
  summary.totals = totalsFromSuites(summary.suites);
  summary.exceptions = summary.exceptions.filter(e => e.status === 'SKIP');
  for (const command of scenario.verifyReport.commands) command.exit = 0;
  scenario.netReport = null;
  const input = makeBaseInput();
  input.verifyRc = 1;
  input.verifyReport = scenario.verifyReport;
  input.knownDifferences = scenario.knownDifferences;
  input.netReport = null;
  const res = evaluateNodeMbtEvidence(input);
  assert.equal(res.adoptionAllowed, true, JSON.stringify(res.errors));
  assert.equal(res.document.metrics.knownDifferences.matchedCount, 2);
});

test('known-diff gate (negative): removing a non-whitelisted suite and its exceptions is rejected', () => {
  for (const suite of ['worker', 'net', 'dsh-compat', 'tls']) {
    const scenario = makeKnownDiffVerifyReport();
    const summary = scenario.verifyReport.summary;
    const removed = summary.suites[suite];
    delete summary.suites[suite];
    summary.exceptions = summary.exceptions.filter(e => e.suite !== suite);
    for (const [status, count] of Object.entries(removed)) {
      summary.totals.standalone[status] = (summary.totals.standalone[status] || 0) - count;
      if (summary.totals.standalone[status] === 0) delete summary.totals.standalone[status];
    }
    if (suite === 'net') scenario.netReport = null;
    const input = makeBaseInput();
    input.verifyRc = 1;
    input.verifyReport = scenario.verifyReport;
    input.knownDifferences = scenario.knownDifferences;
    input.netReport = scenario.netReport;
    const res = evaluateNodeMbtEvidence(input);
    assert.equal(res.adoptionAllowed, false, `${suite} removal unexpectedly authorized adoption`);
    assert.ok(
      res.errors.some(e => e.includes(`missing required summary.suites entry: ${suite}`)),
      `expected missing-suite error for ${suite}, got ${JSON.stringify(res.errors)}`,
    );
  }
});

test('known-diff gate (negative): collapsing every PASS count below pinned coverage floors is rejected', () => {
  const scenario = makeKnownDiffVerifyReport();
  const summary = scenario.verifyReport.summary;
  for (const counts of Object.values(summary.suites)) counts.PASS = 1;
  summary.totals = totalsFromSuites(summary.suites);
  const input = makeBaseInput();
  input.verifyRc = 1;
  input.verifyReport = scenario.verifyReport;
  input.knownDifferences = scenario.knownDifferences;
  input.netReport = scenario.netReport;
  const res = evaluateNodeMbtEvidence(input);
  assert.equal(res.adoptionAllowed, false);
  assert.ok(res.errors.some(e => e.includes('below pinned minimum')));
});

for (const [label, mutate] of [
  // 5 required counterexamples from Neon C review
  ['counterexample 1: standalone exit 137 (signal kill)', s => {
    s.verifyReport.commands.find(c => c.name === 'standalone').exit = 137;
  }],
  ['counterexample 2: missing official exit', s => {
    delete s.verifyReport.commands.find(c => c.name === 'official').exit;
  }],
  ['counterexample 3: same_binary=true with all summary.binaries replaced by another SHA-256', s => {
    s.verifyReport.summary.same_binary = true;
    for (const k of Object.keys(s.verifyReport.summary.binaries)) {
      s.verifyReport.summary.binaries[k] = OTHER_SHA256;
    }
  }],
  ['counterexample 4: missing summary.suites', s => {
    delete s.verifyReport.summary.suites;
  }],
  ['counterexample 5: exceptions=[], suites={}, raw rc=1', s => {
    s.verifyReport.summary.exceptions = [];
    s.verifyReport.summary.suites = {};
  }],
  // Additional structural & reconciliation negative tests
  ['duplicate command entry', s => {
    s.verifyReport.commands.push({ name: 'official', exit: 1, evidence: 'official' });
  }],
  ['negative signal exit (-9)', s => {
    s.verifyReport.commands.find(c => c.name === 'standalone').exit = -9;
  }],
  ['timeout exit (124)', s => {
    s.verifyReport.commands.find(c => c.name === 'official').exit = 124;
  }],
  ['truncated command flag', s => {
    s.verifyReport.commands.find(c => c.name === 'standalone').truncated = true;
  }],
  ['missing receipt evidence on standalone', s => {
    delete s.verifyReport.commands.find(c => c.name === 'standalone').evidence;
  }],
  ['missing summary.binaries', s => {
    delete s.verifyReport.summary.binaries;
  }],
  ['missing audit key in summary.binaries', s => {
    delete s.verifyReport.summary.binaries['semver-audit'];
  }],
  ['audit execs !== 1', s => {
    s.verifyReport.summary.audits.audit.execs = 2;
  }],
  ['missing required suite (isolation)', s => {
    delete s.verifyReport.summary.suites.isolation;
  }],
  ['reverse mismatch: exception suite missing from summary.suites', s => {
    delete s.verifyReport.summary.suites['dsh-compat'];
  }],
  ['reverse mismatch: totals non-PASS missing exception', s => {
    s.verifyReport.summary.totals.standalone.DIFF++;
  }],
  ['reverse mismatch: exception group missing from totals', s => {
    delete s.verifyReport.summary.totals.standalone.REFERENCE_TIMEOUT;
  }],
  ['standalone exit 1 with zero standalone exceptions', s => {
    s.verifyReport.summary.exceptions = s.verifyReport.summary.exceptions.filter(e => e.group === 'official');
    for (const suite of ['addon-upstream', 'apps', 'dsh-compat', 'net', 'worker']) {
      for (const k of Object.keys(s.verifyReport.summary.suites[suite])) {
        if (k !== 'PASS') delete s.verifyReport.summary.suites[suite][k];
      }
    }
    delete s.verifyReport.summary.totals.standalone.DIFF;
    delete s.verifyReport.summary.totals.standalone.SKIP;
    delete s.verifyReport.summary.totals.standalone.REFERENCE_TIMEOUT;
  }],
  ['official exit 1 with only SKIP official exception', s => {
    s.verifyReport.summary.exceptions = s.verifyReport.summary.exceptions.filter(
      e => !(e.group === 'official' && e.status !== 'SKIP'),
    );
    delete s.verifyReport.summary.suites.upstream.NOT_RUN;
    delete s.verifyReport.summary.suites.upstream.CANDIDATE_SKIP;
    delete s.verifyReport.summary.suites.upstream.DIFF;
    delete s.verifyReport.summary.totals.official.NOT_RUN;
    delete s.verifyReport.summary.totals.official.CANDIDATE_SKIP;
    delete s.verifyReport.summary.totals.official.DIFF;
  }],
  ['duplicate net case in netReport', s => {
    s.netReport.cases.push({ name: 'family-v4', reference: { timeout: true, exit: -9 }, native: { exit: 0, stderr: '' } });
  }],
  ...['worker/broadcast', 'worker/locks'].map(name => [name + ' regresses to DIFF', s => {
    const summary = s.verifyReport.summary;
    summary.exceptions.push({ group: 'standalone', suite: 'worker', name, status: 'DIFF' });
    summary.suites.worker.PASS--;
    summary.suites.worker.DIFF++;
    summary.totals.standalone.PASS--;
    summary.totals.standalone.DIFF++;
  }]),
  ['unregistered DIFF', s => {
    s.verifyReport.summary.exceptions.push({ group: 'standalone', suite: 'http', name: 'unexpected/case', status: 'DIFF' });
    s.verifyReport.summary.suites.http = { PASS: 34, DIFF: 1 };
    s.verifyReport.summary.totals.standalone.DIFF++;
  }],
  ['external string addon regresses to FAIL', s => {
    const summary = s.verifyReport.summary;
    summary.exceptions.push({
      group: 'official-addon', suite: 'addon-upstream', name: 'js-native-api/test_string/test.js', status: 'FAIL',
    });
    summary.suites['addon-upstream'] = { PASS: 46, FAIL: 1 };
    summary.totals['official-addon'] = { PASS: 46, FAIL: 1 };
  }],
  ['unregistered FAIL', s => {
    s.verifyReport.summary.exceptions.push({ group: 'official-addon', suite: 'addon-upstream', name: 'new/fail.js', status: 'FAIL' });
    s.verifyReport.summary.suites['addon-upstream'].FAIL = 1;
    s.verifyReport.summary.totals['official-addon'].FAIL = 1;
  }],
  ['unregistered SKIP', s => {
    s.verifyReport.summary.exceptions.push({ group: 'standalone', suite: 'fs', name: 'new/skip', status: 'SKIP' });
    s.verifyReport.summary.suites.fs = { PASS: 42, SKIP: 1 };
    s.verifyReport.summary.totals.standalone.SKIP = 2;
  }],
  ['hidden suite count mismatch', s => {
    s.verifyReport.summary.suites.apps.DIFF = 4;
  }],
  ['net candidate nonzero exit', s => {
    s.netReport.cases[0].native.exit = 1;
  }],
  ['net reference did not timeout', s => {
    s.netReport.cases[1].reference.timeout = false;
  }],
  ['missing netReport', s => {
    s.netReport = null;
  }],
  ['audit trace failure', s => {
    s.verifyReport.summary.audits.audit.trace = 'FAIL';
  }],
  ['audit node_api failure', s => {
    s.verifyReport.summary.audits['semver-audit'].node_api = false;
  }],
  ['same_binary false', s => {
    s.verifyReport.summary.same_binary = false;
  }],
  ['missing suite report', s => {
    s.verifyReport.missing = ['apps'];
  }],
  ['moon-js FAIL > 0', s => {
    s.verifyReport.summary.totals['moon-js'].FAIL = 1;
  }],
  ['program-name DIFF > 0', s => {
    s.verifyReport.summary.totals['program-name'].DIFF = 1;
  }],
  ['aborted missing official command', s => {
    s.verifyReport.commands = s.verifyReport.commands.filter(c => c.name !== 'official');
  }],
]) {
  test('known-diff gate (negative): ' + label + ' blocks adoption', () => {
    const scenario = makeKnownDiffVerifyReport();
    mutate(scenario);
    const input = makeBaseInput();
    input.verifyRc = 1;
    input.verifyReport = scenario.verifyReport;
    input.knownDifferences = scenario.knownDifferences;
    input.netReport = scenario.netReport;
    const res = evaluateNodeMbtEvidence(input);
    assert.equal(res.adoptionAllowed, false);
    assert.equal(res.classification, 'diagnostic-only');
    assert.equal(res.document.checks.find(c => c.id === 'node.verify').status, 'FAIL');
    const kd = evaluateKnownDifferences({
      ...scenario,
      expectedBinarySha256: NORMAL_SHA256,
      expectedBinaryBytes: NORMAL_BYTES,
    });
    assert.equal(kd.ok, false);
    const vr = evaluateVerifyReport({
      verifyRc: 1,
      verifyReport: scenario.verifyReport,
      knownDifferences: scenario.knownDifferences,
      netReport: scenario.netReport,
      expectedBinarySha256: NORMAL_SHA256,
      expectedBinaryBytes: NORMAL_BYTES,
    });
    assert.equal(vr.ok, false);
  });
}

// Round 2 A1: diagnostics are mandatory evidence, not optional decoration.
for (const [label, mutate] of [
  ['missing run1 diagnostics', x => { delete x.hostSummary.run1.diagnostics; }],
  ['missing run2 diagnostics', x => { delete x.hostSummary.run2.diagnostics; }],
  ['null run1 diagnostics', x => { x.hostSummary.run1.diagnostics = null; }],
  ['empty diagnostics object', x => { x.hostSummary.run1.diagnostics = {}; }],
  ['array diagnostics', x => { x.hostSummary.run2.diagnostics = []; }],
  ['string boolean flag', x => { x.hostSummary.run1.diagnostics.stderrHasUnhandledError = 'false'; }],
  ['missing required stdoutBytes', x => { delete x.hostSummary.run1.diagnostics.stdoutBytes; }],
  ['missing required stderrLines', x => { delete x.hostSummary.run2.diagnostics.stderrLines; }],
  ['invalid quickjsLeaks shape', x => { x.hostSummary.run1.diagnostics.quickjsLeaks = { observed: true, count: 0 }; }],
  ['quickjsLeaks count 0 with retained entries', x => {
    x.hostSummary.run1.diagnostics.quickjsLeaks = {
      observed: true, count: 0, truncated: false,
      entries: [{ kind: 'gc_type', gcType: 4, refCount: 2 }],
    };
  }],
  ['quickjsLeaks count 0 but truncated', x => {
    x.hostSummary.run1.diagnostics.quickjsLeaks = { observed: true, count: 0, truncated: true, entries: [] };
  }],
  ['quickjsLeaks count below retained entries', x => {
    x.hostSummary.run1.diagnostics.quickjsLeaks = {
      observed: true, count: 1, truncated: false,
      entries: [
        { kind: 'gc_type', gcType: 4, refCount: 2 },
        { kind: 'gc_type', gcType: 4, refCount: 2 },
      ],
    };
  }],
  ['quickjsLeaks invalid entry kind', x => {
    x.hostSummary.run1.diagnostics.quickjsLeaks = {
      observed: true, count: 1, truncated: false,
      entries: [{ kind: 'bogus', refCount: 1 }],
    };
  }],
  ['uvLoopClose observed with zero events', x => {
    x.hostSummary.run1.diagnostics.uvLoopClose = {
      observed: true, rc: 0, error: null, eventCount: 0, successCount: 0, failureCount: 0,
      failures: [], truncated: false, lastRc: 0, lastError: null,
    };
  }],
  ['uvLoopClose success with non-zero last event', x => {
    x.hostSummary.run1.diagnostics.uvLoopClose = {
      observed: true, rc: 0, error: null, eventCount: 1, successCount: 1, failureCount: 0,
      failures: [], truncated: false, lastRc: -16, lastError: 'busy',
    };
  }],
  ['uvLoopClose failure count with rc 0', x => {
    x.hostSummary.run1.diagnostics.uvLoopClose = {
      observed: true, rc: 0, error: 'busy', eventCount: 1, successCount: 0, failureCount: 1,
      failures: [{ rc: -16, error: 'busy' }], truncated: false, lastRc: -16, lastError: 'busy',
    };
  }],
  ['uvLoopClose truncated flag inconsistent with failure count', x => {
    x.hostSummary.run1.diagnostics.uvLoopClose = {
      observed: true, rc: -16, error: 'busy', eventCount: 1, successCount: 0, failureCount: 1,
      failures: [{ rc: -16, error: 'busy' }], truncated: true, lastRc: -16, lastError: 'busy',
    };
  }],
]) {
  test('A1 diagnostics: ' + label + ' blocks adoption', () => {
    const input = makeBaseInput();
    mutate(input);
    const res = evaluateNodeMbtEvidence(input);
    assert.equal(res.adoptionAllowed, false, label);
    assert.equal(res.classification, 'diagnostic-only', label);
  });
}

test('A1 diagnostics: valid normal-build and diagnostic-build diagnostics are accepted', () => {
  const normal = makeBaseInput();
  normal.hostSummary.run1.diagnostics = summarizeChildOutput('', '');
  normal.hostSummary.run2.diagnostics = summarizeChildOutput('', '');
  assert.equal(evaluateNodeMbtEvidence(normal).adoptionAllowed, true);

  const diagBuild = makeBaseInput();
  const diag = summarizeChildOutput(
    '',
    'nm-relink: mod_id=9 idx=40 old_id=682 old_origin=8 new_id=900 new_origin=3\n' +
      'node-mbt: uv_loop_close returned 0 (OK)\n',
  );
  diagBuild.hostSummary.run1.diagnostics = diag;
  diagBuild.hostSummary.run2.diagnostics = diag;
  assert.equal(evaluateNodeMbtEvidence(diagBuild).adoptionAllowed, true);
});

// Round 2 A2: any native teardown failure must survive later success events.
test('A2 uv_loop_close: failure followed by success still blocks adoption', () => {
  const input = makeBaseInput();
  input.hostSummary.run1.diagnostics = summarizeChildOutput(
    '',
    'node-mbt: uv_loop_close returned -16 (busy)\n' +
      'node-mbt: uv_loop_close returned 0 (OK)',
  );
  assert.equal(input.hostSummary.run1.diagnostics.uvLoopClose.rc, -16);
  assert.equal(input.hostSummary.run1.diagnostics.uvLoopClose.failureCount, 1);
  assert.equal(input.hostSummary.run1.diagnostics.uvLoopClose.successCount, 1);
  const res = evaluateNodeMbtEvidence(input);
  assert.equal(res.adoptionAllowed, false);
  assert.equal(res.document.checks.find(c => c.id === 'node.host.cleanExit').status, 'FAIL');
});

test('A2 uv_loop_close: success followed by failure, multiple failures, and run2-only failure are rejected', () => {
  const cases = [
    'node-mbt: uv_loop_close returned 0 (OK)\nnode-mbt: uv_loop_close returned -16 (busy)',
    'node-mbt: uv_loop_close returned -16 (busy)\nnode-mbt: uv_loop_close returned -16 (busy)',
  ];
  for (const stderr of cases) {
    const input = makeBaseInput();
    input.hostSummary.run2.diagnostics = summarizeChildOutput('', stderr);
    const res = evaluateNodeMbtEvidence(input);
    assert.equal(res.adoptionAllowed, false, stderr);
    assert.equal(res.classification, 'diagnostic-only');
  }
});

test('A2 uv_loop_close: multiple successes remain clean; failures beyond the sample limit stay fatal', () => {
  const clean = makeBaseInput();
  clean.hostSummary.run1.diagnostics = summarizeChildOutput(
    '',
    'node-mbt: uv_loop_close returned 0 (OK)\n'.repeat(25),
  );
  assert.equal(clean.hostSummary.run1.diagnostics.uvLoopClose.failureCount, 0);
  assert.equal(clean.hostSummary.run1.diagnostics.uvLoopClose.eventCount, 25);
  assert.equal(evaluateNodeMbtEvidence(clean).adoptionAllowed, true);

  const many = makeBaseInput();
  many.hostSummary.run2.diagnostics = summarizeChildOutput(
    '',
    'node-mbt: uv_loop_close returned -16 (busy)\n'.repeat(25),
  );
  const uv = many.hostSummary.run2.diagnostics.uvLoopClose;
  assert.equal(uv.failureCount, 25);
  assert.equal(uv.failures.length, 20);
  assert.equal(uv.truncated, true);
  assert.equal(uv.rc, -16);
  assert.equal(evaluateNodeMbtEvidence(many).adoptionAllowed, false);

  const late = makeBaseInput();
  late.hostSummary.run1.diagnostics = summarizeChildOutput(
    '',
    'node-mbt: uv_loop_close returned 0 (OK)\n'.repeat(25) +
      'node-mbt: uv_loop_close returned -16 (busy)\n',
  );
  assert.equal(late.hostSummary.run1.diagnostics.uvLoopClose.failureCount, 1);
  assert.equal(evaluateNodeMbtEvidence(late).adoptionAllowed, false);
});

test('A2 QuickJS leak totals aggregate across repeated summaries instead of taking the last value', () => {
  const diag = summarizeChildOutput(
    '',
    'nm-leak: summary total=2 truncated=0\nnm-leak: summary total=0 truncated=0\n',
  );
  assert.equal(diag.quickjsLeaks.count, 2);
  const input = makeBaseInput();
  input.hostSummary.run1.diagnostics = diag;
  assert.equal(evaluateNodeMbtEvidence(input).adoptionAllowed, false);
});

test('A2 malformed structured diagnostic lines are preserved as failures', () => {
  const diag = summarizeChildOutput('', 'nm-leak: this-is-not-a-valid-record\n');
  assert.equal(diag.malformedStructuredDiagnosticLines, 1);
  const input = makeBaseInput();
  input.hostSummary.run1.diagnostics = diag;
  assert.equal(evaluateNodeMbtEvidence(input).adoptionAllowed, false);

  const uv = summarizeChildOutput('', 'node-mbt: uv_loop_close returned nonsense\n');
  assert.equal(uv.malformedStructuredDiagnosticLines, 1);
  const uvInput = makeBaseInput();
  uvInput.hostSummary.run2.diagnostics = uv;
  assert.equal(evaluateNodeMbtEvidence(uvInput).adoptionAllowed, false);

  for (const line of [
    'nm-leak: this-is-not-a-valid-record cookie',
    'node-mbt: uv_loop_close returned nonsense https://example.test/x',
  ]) {
    const sensitive = summarizeChildOutput('', line + '\n');
    assert.equal(sensitive.malformedStructuredDiagnosticLines, 1, line);
    assert.equal(sensitive.stderrAssertionLines, undefined, 'sensitive raw line must not be retained');
    const sensitiveInput = makeBaseInput();
    sensitiveInput.hostSummary.run1.diagnostics = sensitive;
    assert.equal(evaluateNodeMbtEvidence(sensitiveInput).adoptionAllowed, false, line);
  }
});

// Round 2 A3: reject confirmed unhandled failures, preserve handled/benign logs.
for (const stderr of [
  'Uncaught Error: crash',
  'Uncaught TypeError: bad',
  'UnhandledPromiseRejection: Error: boom',
  'UnhandledPromiseRejectionWarning: Error: boom',
  'Unhandled rejection: Error: boom',
  'node:internal/process/promises:123',
  '(node:1234) UnhandledPromiseRejectionWarning: Error: boom',
  '(node:1234) [ERR_UNHANDLED_REJECTION] UnhandledPromiseRejection: Error: boom',
  "node:events:497\nthrow er; // Unhandled 'error' event",
]) {
  test('A3 unhandled diagnostics: ' + JSON.stringify(stderr) + ' blocks adoption', () => {
    const input = makeBaseInput();
    input.hostSummary.run1.diagnostics = summarizeChildOutput('', stderr);
    assert.equal(input.hostSummary.run1.diagnostics.stderrHasUnhandledError, true);
    const res = evaluateNodeMbtEvidence(input);
    assert.equal(res.adoptionAllowed, false);
    assert.equal(res.document.checks.find(c => c.id === 'node.host.cleanExit').status, 'FAIL');
    assert.match(res.document.checks.find(c => c.id === 'node.host.roundtrip').detail, /unhandled runtime failure/);
  });
}

for (const stderr of [
  'Error: handled failure\n    at app.js:1:1',
  'ERR_FAKE_BENIGN_VALUE',
  'console.error("ERR_FAKE_BENIGN")',
  '(node:1) Warning: application warning mentions ERR_FAKE',
  "Unhandled 'error' event recovered by application handler",
  "(node:1) Warning: application warning mentions Unhandled 'error' event handling",
  "(node:1) [DEP0123] DeprecationWarning: docs mention Unhandled 'error' event",
  '[WARN] Uncaught exception recovered by fallback',
  'node-mbt: uv_loop_close returned 0 (OK)',
  'nm-relink: mod_id=1 idx=2 old_id=3 old_origin=4 new_id=5 new_origin=6',
]) {
  test('A3 unhandled diagnostics: benign/handled output is preserved: ' + JSON.stringify(stderr), () => {
    const input = makeBaseInput();
    input.hostSummary.run1.diagnostics = summarizeChildOutput('', stderr);
    assert.equal(input.hostSummary.run1.diagnostics.stderrHasUnhandledError, false);
    assert.equal(evaluateNodeMbtEvidence(input).adoptionAllowed, true);
  });
}

// Per-phase executable identity: each phase must independently match the normal
// binary SHA-256 and size; no single field (e.g. summary.same_binary) is trusted.
for (const [label, mutate] of [
  ['build hash differs from normal binary', x => { x.binaryHashes.build = DIAG_SHA256; }],
  ['host executable hash differs from normal binary', x => { x.hostSummary.executable_sha256 = DIAG_SHA256; }],
  ['verifyBefore hash differs from normal binary', x => { x.binaryHashes.verifyBefore = DIAG_SHA256; }],
  ['verifyAfter hash differs from normal binary', x => { x.binaryHashes.verifyAfter = DIAG_SHA256; }],
  ['preUpload hash differs from normal binary', x => { x.binaryHashes.preUpload = DIAG_SHA256; }],
  ['postExtract hash differs from normal binary', x => { x.binaryHashes.postExtract = DIAG_SHA256; }],
  ['missing build phase hash', x => { delete x.binaryHashes.build; }],
  ['missing host phase hash', x => { delete x.binaryHashes.host; }],
  ['missing verifyBefore phase hash', x => { delete x.binaryHashes.verifyBefore; }],
  ['missing verifyAfter phase hash', x => { delete x.binaryHashes.verifyAfter; }],
  ['missing preUpload phase hash', x => { delete x.binaryHashes.preUpload; }],
  ['missing postExtract phase hash', x => { delete x.binaryHashes.postExtract; }],
  ['verify report hash changed after verification', x => { x.verifyReport.binary_sha256_after = DIAG_SHA256; }],
  ['verify report bytes changed after verification', x => { x.verifyReport.binary_bytes_after = NORMAL_BYTES + 1; }],
  ['verify phase bytes differ from build bytes', x => { x.verifyBytesAfter = NORMAL_BYTES + 1; }],
  ['verify phase bytes before differ from build bytes', x => { x.verifyBytesBefore = NORMAL_BYTES + 1; }],
  ['missing verifyBytesAfter', x => { delete x.verifyBytesAfter; }],
  ['host summary absent', x => { x.hostSummary = null; }],
  ['host summary sha absent', x => { delete x.hostSummary.executable_sha256; }],
  ['supplied artifact bytes differ from normal binary', x => {
    x.artifacts = [{ name: 'dist/node-mbt', sha256: NORMAL_SHA256, bytes: NORMAL_BYTES + 1 }];
  }],
]) {
  test('identity matrix: ' + label + ' is diagnostic-only', () => {
    const x = makeBaseInput();
    mutate(x);
    const res = evaluateNodeMbtEvidence(x);
    assert.equal(res.adoptionAllowed, false, label);
    assert.equal(res.classification, 'diagnostic-only', label);
  });
}

// Strict PASS (raw rc=0, status=PASS) uses the same precondition validator as
// the known-difference path, so the same malformed reports must be rejected.
for (const [label, mutate] of [
  ['abnormal standalone exit 137', x => {
    x.verifyReport.commands.find(c => c.name === 'standalone').exit = 137;
  }],
  ['missing official exit', x => {
    delete x.verifyReport.commands.find(c => c.name === 'official').exit;
  }],
  ['summary.same_binary true with another summary.binaries SHA-256', x => {
    for (const k of Object.keys(x.verifyReport.summary.binaries)) {
      x.verifyReport.summary.binaries[k] = OTHER_SHA256;
    }
  }],
  ['missing summary.suites', x => { delete x.verifyReport.summary.suites; }],
  ['missing summary.audits', x => { delete x.verifyReport.summary.audits; }],
  ['audit execs !== 1', x => { x.verifyReport.summary.audits.audit.execs = 2; }],
  ['audit trace FAIL', x => { x.verifyReport.summary.audits.audit.trace = 'FAIL'; }],
  ['duplicate command entry', x => {
    x.verifyReport.commands.push({ name: 'moon', exit: 0 });
  }],
  ['missing required browser command', x => {
    x.verifyReport.commands = x.verifyReport.commands.filter(c => c.name !== 'browser');
  }],
  ['negative signal exit on standalone', x => {
    x.verifyReport.commands.find(c => c.name === 'standalone').exit = -9;
  }],
  ['timeout exit 124 on official', x => {
    x.verifyReport.commands.find(c => c.name === 'official').exit = 124;
  }],
  ['truncated command flag', x => {
    x.verifyReport.commands.find(c => c.name === 'official').truncated = true;
  }],
  ['report signal field non-null', x => { x.verifyReport.signal = 'SIGTERM'; }],
  ['report timeout flag', x => { x.verifyReport.timeout = true; }],
  ['missing suite report entry', x => { x.verifyReport.missing = ['isolation']; }],
  ['summary.same_binary false', x => { x.verifyReport.summary.same_binary = false; }],
]) {
  test('strict PASS gate (negative): ' + label + ' blocks adoption', () => {
    const x = makeBaseInput();
    mutate(x);
    const res = evaluateNodeMbtEvidence(x);
    assert.equal(res.adoptionAllowed, false, label);
    assert.equal(res.classification, 'diagnostic-only', label);
    assert.equal(res.document.checks.find(c => c.id === 'node.verify').status, 'FAIL', label);
    const vr = evaluateVerifyReport({
      verifyRc: 0,
      verifyReport: x.verifyReport,
      knownDifferences: null,
      netReport: null,
      expectedBinarySha256: NORMAL_SHA256,
      expectedBinaryBytes: NORMAL_BYTES,
    });
    assert.equal(vr.ok, false, label);
  });
}

// Round 3 C: malformed failure samples must fail closed without throwing.
for (const [label, mutate] of [
  ['null first failure sample', d => { d.uvLoopClose.failures[0] = null; }],
  ['null middle failure sample', d => {
    d.uvLoopClose.failures = [
      { rc: -16, error: 'busy' },
      null,
      { rc: -16, error: 'busy' },
    ];
    d.uvLoopClose.failureCount = 3;
    d.uvLoopClose.eventCount = 3;
    d.uvLoopClose.rc = -16;
    d.uvLoopClose.error = 'busy';
    d.uvLoopClose.lastRc = -16;
    d.uvLoopClose.lastError = 'busy';
  }],
  ['null last failure sample', d => {
    d.uvLoopClose.failures = [
      { rc: -16, error: 'busy' },
      null,
    ];
    d.uvLoopClose.failureCount = 2;
    d.uvLoopClose.eventCount = 2;
    d.uvLoopClose.rc = -16;
    d.uvLoopClose.error = 'busy';
    d.uvLoopClose.lastRc = -16;
    d.uvLoopClose.lastError = 'busy';
  }],
  ['non-object failure sample', d => { d.uvLoopClose.failures[0] = 'busy'; }],
  ['sparse first failure sample', d => {
    d.uvLoopClose.failures.length = 2;
    delete d.uvLoopClose.failures[0];
  }],
]) {
  test('C uv_loop_close malformed sample: ' + label + ' fails closed without throwing', () => {
    const input = makeBaseInput();
    input.hostSummary.run1.diagnostics = summarizeChildOutput('', 'node-mbt: uv_loop_close returned -16 (busy)');
    mutate(input.hostSummary.run1.diagnostics);
    let res;
    assert.doesNotThrow(() => { res = evaluateNodeMbtEvidence(input); }, label);
    assert.equal(res.adoptionAllowed, false, label);
    assert.equal(res.classification, 'diagnostic-only', label);
    assert.equal(res.document.checks.find(c => c.id === 'node.host.cleanExit').status, 'FAIL', label);
  });
}

test('C uv_loop_close malformed sample in run2 and valid normal fixture remain safe', () => {
  const input = makeBaseInput();
  input.hostSummary.run2.diagnostics = summarizeChildOutput('', 'node-mbt: uv_loop_close returned -16 (busy)');
  input.hostSummary.run2.diagnostics.uvLoopClose.failures[0] = null;
  let res;
  assert.doesNotThrow(() => { res = evaluateNodeMbtEvidence(input); });
  assert.equal(res.adoptionAllowed, false);

  const normal = makeBaseInput();
  assert.doesNotThrow(() => { res = evaluateNodeMbtEvidence(normal); });
  assert.equal(res.adoptionAllowed, true);
});

// Round 3 C: aggregate logs and handled errors are not unhandled runtime output.
for (const stderr of [
  'Unhandled rejection count: 0',
  'Unhandled rejection count: 1',
  'Uncaught exceptions handled: 0',
  'Uncaught exception handled: 0',
  'Unhandled rejection counter reset',
  'Unhandled rejection: 0',
  'Uncaught exception: 0',
  'Uncaught exception: handled by caller',
]) {
  test('C benign aggregate log is preserved: ' + JSON.stringify(stderr), () => {
    const input = makeBaseInput();
    input.hostSummary.run1.diagnostics = summarizeChildOutput('', stderr);
    assert.equal(input.hostSummary.run1.diagnostics.stderrHasUnhandledError, false, stderr);
    assert.equal(evaluateNodeMbtEvidence(input).adoptionAllowed, true, stderr);
  });
}

for (const stderr of [
  'Uncaught Error: crash',
  'Uncaught TypeError: bad',
  'Uncaught (in promise) Error: boom',
  'Uncaught Error [ERR_TEST]: boom',
  'Uncaught JavaScript exception',
  '(node:1234) UnhandledPromiseRejectionWarning: Error: boom',
  '(node:1234) UnhandledPromiseRejection [ERR_UNHANDLED_REJECTION]: boom',
  'Unhandled rejection: Error: boom',
  "node:events:497\nthrow er; // Unhandled 'error' event",
  'node:internal/process/promises:123',
]) {
  test('C actual unhandled runtime output still blocks: ' + JSON.stringify(stderr), () => {
    const input = makeBaseInput();
    input.hostSummary.run1.diagnostics = summarizeChildOutput('', stderr);
    assert.equal(input.hostSummary.run1.diagnostics.stderrHasUnhandledError, true, stderr);
    assert.equal(evaluateNodeMbtEvidence(input).adoptionAllowed, false, stderr);
  });
}

test('R4: evaluateNodeMbtEvidence rejects missing run3 starting.runId and ready.url and reports all 3 runs in cleanExit', () => {
  for (const [type, field] of [['starting', 'runId'], ['ready', 'url']]) {
    const i = makeBaseInput();
    const e = i.hostSummary.run3.events.find(ev => ev.type === type);
    delete e[field];
    const res = evaluateNodeMbtEvidence(i);
    assert.equal(res.adoptionAllowed, false, `run3 missing ${type}.${field} must block adoption`);
  }

  const okRes = evaluateNodeMbtEvidence(makeBaseInput());
  assert.equal(okRes.adoptionAllowed, true);
  const okClean = okRes.document.checks.find(c => c.id === 'node.host.cleanExit');
  assert.equal(okClean.status, 'PASS');
  assert.match(okClean.detail, /run1.*run2.*run3/);

  const badRun3 = makeBaseInput();
  badRun3.hostSummary.run3.code = 1;
  const badRes = evaluateNodeMbtEvidence(badRun3);
  assert.equal(badRes.adoptionAllowed, false);
  const badClean = badRes.document.checks.find(c => c.id === 'node.host.cleanExit');
  assert.equal(badClean.status, 'FAIL');
  assert.match(badClean.detail, /run3 code=1\/signal=null/);
});

test('R6 N1: strict PASS vs known-diff mode and compatibilityTier are reported consistently', () => {
  const strictRes = evaluateNodeMbtEvidence(makeBaseInput());
  assert.equal(strictRes.adoptionAllowed, true);
  assert.equal(strictRes.classification, 'adoption-candidate');
  assert.equal(strictRes.compatibilityTier, 'full-compat');
  assert.equal(strictRes.verifyMode, 'strict');
  assert.equal(strictRes.document.schemaVersion, 1);
  assert.equal(strictRes.document.metrics.verifyMode, 'strict');
  assert.equal(strictRes.document.metrics.verifyRawRc, 0);
  assert.equal(strictRes.document.metrics.verifyExceptionCount, 0);
  assert.equal(strictRes.document.metrics.compatibilityTier, 'full-compat');

  const strictRequiredInput = makeBaseInput();
  strictRequiredInput.requireStrict = true;
  const strictRequiredRes = evaluateNodeMbtEvidence(strictRequiredInput);
  assert.equal(strictRequiredRes.adoptionAllowed, true);
  assert.equal(strictRequiredRes.compatibilityTier, 'full-compat');
  assert.equal(strictRequiredRes.document.metrics.strictModeRequired, true);

  const { verifyReport, knownDifferences, netReport } = makeKnownDiffVerifyReport();
  const kdInput = makeBaseInput();
  kdInput.verifyRc = 1;
  kdInput.verifyReport = verifyReport;
  kdInput.knownDifferences = knownDifferences;
  kdInput.netReport = netReport;
  const kdRes = evaluateNodeMbtEvidence(kdInput);
  assert.equal(kdRes.adoptionAllowed, true);
  assert.equal(kdRes.classification, 'adoption-candidate');
  assert.equal(kdRes.compatibilityTier, 'adoption-candidate-known-diff');
  assert.equal(kdRes.verifyMode, 'known-diff');
  assert.equal(kdRes.document.schemaVersion, 1);
  assert.equal(kdRes.document.metrics.verifyMode, 'known-diff');
  assert.equal(kdRes.document.metrics.verifyRawRc, 1);
  assert.equal(kdRes.document.metrics.verifyExceptionCount, 9);
  assert.equal(kdRes.document.metrics.compatibilityTier, 'adoption-candidate-known-diff');
});

test('R6 N1: requireStrict rejects rc=1 known-diff reports even when all 9 exceptions are pinned', () => {
  const { verifyReport, knownDifferences, netReport } = makeKnownDiffVerifyReport();
  const vr = evaluateVerifyReport({
    verifyRc: 1,
    verifyReport,
    knownDifferences,
    netReport,
    expectedBinarySha256: NORMAL_SHA256,
    expectedBinaryBytes: NORMAL_BYTES,
    requireStrict: true,
  });
  assert.equal(vr.ok, false);
  assert.equal(vr.mode, 'strict');
  assert.ok(vr.errors.some(e => e.includes('strict mode requires make verify rc=0')));

  const input = makeBaseInput();
  input.verifyRc = 1;
  input.verifyReport = verifyReport;
  input.knownDifferences = knownDifferences;
  input.netReport = netReport;
  input.requireStrict = true;
  const res = evaluateNodeMbtEvidence(input);
  assert.equal(res.adoptionAllowed, false);
  assert.equal(res.classification, 'diagnostic-only');
  assert.equal(res.compatibilityTier, 'diagnostic-only');
  assert.equal(res.document.metrics.compatibilityTier, 'diagnostic-only');
  assert.equal(res.document.metrics.verifyMode, 'strict');
  assert.equal(res.document.metrics.strictModeRequired, true);
  assert.equal(res.document.checks.find(c => c.id === 'node.verify').status, 'FAIL');
});
