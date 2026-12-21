import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateKnownDifferences,
  evaluateNodeMbtEvidence,
  loadKnownDifferences,
} from './integration_evidence.mjs';
import { summarizeChildOutput, validateDesktopHostEvent } from './dsh_host_roundtrip_lib.mjs';

const SHA1 = 'd5b3fbd15b1c382791acb154b2ad218257bb338a';
const NORMAL_SHA256 = '74194971b9574d6b91152a2cc112e36bfb3f4cb2b55ad2f5e1d175dc5ba7ec9b';
const DIAG_SHA256 = '0aa408369bc089efd34ef2d8920d00058a347f796d133a30cb0c104dad48f442';

function makeValidHostSummary() {
  const mkRun = n => ({
    events: [
      { type: 'starting', runId: `${n === 1 ? '11111111' : '22222222'}-1111-4111-8111-111111111111` },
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
  run1.conversation = {
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    promptAccepted: true,
    waitReason: 'idle',
    running: false,
    mockConversationRequests: 1,
    mockTitleRequests: 1,
    userMessagePresent: true,
    assistantHasPartial: true,
    assistantHasFinal: true,
  };
  run1.persistence = {
    dshHomeFiles: 5,
    sessionFilesCount: 2,
    zstdFilesCount: 1,
    zstdDecompressedCount: 1,
    zstdContainsPrompt: true,
    zstdContainsFinal: true,
  };
  run2.restore = {
    sessionListed: true,
    sessionId: 'sess-1',
    userMessagePresent: true,
    assistantHasPartial: true,
    assistantHasFinal: true,
    newMockConversationRequests: 0,
    newMockTotalRequests: 0,
  };
  return {
    run1,
    run2,
    mockBeforeRestart: { totalRequests: 2, conversationRequests: 1, titleRequests: 1 },
    mockSummary: { totalRequests: 2, conversationRequests: 1, titleRequests: 1 },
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
    binaryBytes: 50488152,
    verifyBytesBefore: 50488152,
    verifyBytesAfter: 50488152,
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
    verifyReport: { status: 'PASS', missing: [] },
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
  ['verify hash', x => { x.verifyReport.binary_sha256 = DIAG_SHA256; }],
  ['missing dirty', x => { delete x.dirty; }],
  ['missing bytes', x => { delete x.binaryBytes; }],
  ['missing extracted hash', x => { delete x.binaryHashes.postExtract; }],
  ['wrong supplied artifact', x => {
    x.artifacts = [{ name: 'dist/node-mbt', sha256: DIAG_SHA256, bytes: 177 }];
  }],
  ['missing measured', x => { delete x.measured; }],
  ['missing verify size', x => { delete x.verifyBytesBefore; }],
  ['whitespace evidence', x => { x.evidencePaths.verify = ' '; }],
]) test('R4 ' + label, () => {
  const x = makeBaseInput();
  change(x);
  assert.equal(evaluateNodeMbtEvidence(x).adoptionAllowed, false);
});

function makeKnownDiffVerifyReport() {
  const knownDifferences = loadKnownDifferences();
  const auditPass = {
    link: 'PASS',
    zlib: true,
    sqlite: true,
    node_api: true,
    amaro: true,
    wasmtime: true,
    trace: 'PASS',
    execs: 1,
  };
  return {
    knownDifferences,
    netReport: {
      cases: [
        { name: 'family-v4', reference: { timeout: true, exit: -9 }, native: { exit: 0, stderr: '' } },
        { name: 'family-v6', reference: { timeout: true, exit: -9 }, native: { exit: 0, stderr: '' } },
      ],
    },
    verifyReport: {
      commands: [
        { name: 'browser', exit: 0 },
        { name: 'moon', exit: 0 },
        { name: 'standalone', exit: 1, evidence: 'standalone' },
        { name: 'official', exit: 1, evidence: 'official' },
      ],
      binary_sha256: NORMAL_SHA256,
      binary_bytes: 50488152,
      binary_sha256_after: NORMAL_SHA256,
      binary_bytes_after: 50488152,
      missing: [],
      status: 'INCOMPLETE',
      summary: {
        same_binary: true,
        audits: { audit: { ...auditPass }, 'semver-audit': { ...auditPass } },
        suites: {
          'addon-upstream': { PASS: 46, FAIL: 1 },
          apps: { PASS: 161, DIFF: 3 },
          browser: { PASS: 21 },
          'dsh-compat': { PASS: 5, SKIP: 1 },
          net: { PASS: 63, REFERENCE_TIMEOUT: 2 },
          'program-name': { PASS: 5 },
          upstream: { PASS: 1330, NOT_RUN: 1, SKIP: 1, CANDIDATE_SKIP: 1, DIFF: 1 },
          worker: { PASS: 47, DIFF: 3 },
        },
        totals: {
          standalone: { PASS: 1049, DIFF: 6, SKIP: 1, REFERENCE_TIMEOUT: 2 },
          'official-addon': { PASS: 46, FAIL: 1 },
          browser: { PASS: 21 },
          'node-parent': { PASS: 3 },
          landlock: { PASS: 9 },
          'program-name': { PASS: 5 },
          repeated: { PASS: 9 },
          official: { PASS: 1330, NOT_RUN: 1, SKIP: 1, CANDIDATE_SKIP: 1, DIFF: 1 },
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

test('known-diff gate (positive): all 14 pinned exceptions, clean audits, and clean net candidates authorize adoption', () => {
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
  assert.equal(res.document.metrics.knownDifferences.matchedCount, 14);
  assert.equal(res.document.metrics.knownDifferences.unregisteredCount, 0);
  assert.equal(res.document.metrics.verifySummaryTotals['moon-js'].PASS, 262);
});

for (const [label, mutate] of [
  ['unregistered DIFF', s => {
    s.verifyReport.summary.exceptions.push({ group: 'standalone', suite: 'http', name: 'unexpected/case', status: 'DIFF' });
    s.verifyReport.summary.suites.http = { PASS: 34, DIFF: 1 };
  }],
  ['unregistered FAIL', s => {
    s.verifyReport.summary.exceptions.push({ group: 'official-addon', suite: 'addon-upstream', name: 'new/fail.js', status: 'FAIL' });
    s.verifyReport.summary.suites['addon-upstream'].FAIL = 2;
  }],
  ['unregistered SKIP', s => {
    s.verifyReport.summary.exceptions.push({ group: 'standalone', suite: 'fs', name: 'new/skip', status: 'SKIP' });
    s.verifyReport.summary.suites.fs = { PASS: 42, SKIP: 1 };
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
    const kd = evaluateKnownDifferences(scenario);
    assert.equal(kd.ok, false);
  });
}
