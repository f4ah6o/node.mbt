// R3/R4 Common Integration Evidence v1 generator and adoption gate evaluator for f4ah6o/node.mbt.
// Conforms to emoon #42 integration_evidence.mjs schemaVersion=1 contract:
// - repository: "f4ah6o/node.mbt"
// - checks[].id: "node.host.roundtrip", "node.host.cleanExit", "node.verify"
// - Enforces binary identity across build, Host, make verify, pre-upload, and post-extract,
//   including embedded executable_sha256 / binary_sha256 / supplied artifact entries.
// - Separates diagnostic build/run results (diagBuildRc, diagTestRc) from normal adoption binary.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { validateRoundtripSummary } from './dsh_host_roundtrip_lib.mjs';

const SHA256_RE = /^[0-9a-f]{64}$/;
const SHA1_RE = /^[0-9a-f]{40}$/;

export function normalizeArch(arch) {
  if (arch === 'amd64' || arch === 'x86_64') return 'x64';
  if (arch === 'aarch64') return 'arm64';
  return arch;
}

export function sha256File(filePath) {
  const buf = readFileSync(filePath);
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
  };
}

function isPositiveSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function loadKnownDifferences(registryPath = new URL('./known_differences.json', import.meta.url)) {
  return JSON.parse(readFileSync(registryPath, 'utf8'));
}

function exceptionKey(entry) {
  const status = entry.expectedStatus ?? entry.status;
  return `${entry.group}\u0000${entry.suite}\u0000${entry.name}\u0000${status}`;
}

/**
 * Strictly validate a raw make verify report against the case-pinned known-differences registry.
 * Never uses count thresholds (e.g. DIFF <= 6). Rejects any unregistered exception, any
 * suite/total count mismatch, any missing command or audit, any non-PASS in must-pass groups,
 * or any net REFERENCE_TIMEOUT where the node.mbt candidate did not exit 0 cleanly.
 */
export function evaluateKnownDifferences({ verifyReport, knownDifferences, netReport = null }) {
  const errors = [];
  const matched = [];
  const unregistered = [];

  if (!verifyReport || typeof verifyReport !== 'object') {
    return {
      ok: false,
      errors: ['missing verifyReport'],
      matched,
      unregistered,
    };
  }
  if (!knownDifferences || !Array.isArray(knownDifferences.entries)) {
    return {
      ok: false,
      errors: ['missing or invalid knownDifferences registry'],
      matched,
      unregistered,
    };
  }

  if (!Array.isArray(verifyReport.missing) || verifyReport.missing.length > 0) {
    errors.push(`verifyReport.missing is non-empty: ${JSON.stringify(verifyReport.missing)}`);
  }

  const summary = verifyReport.summary;
  if (!summary || typeof summary !== 'object') {
    errors.push('missing verifyReport.summary');
    return { ok: false, errors, matched, unregistered };
  }

  if (summary.same_binary !== true) {
    errors.push(`verifyReport.summary.same_binary must be true, got ${JSON.stringify(summary.same_binary)}`);
  }

  // Commands completeness & must-pass commands
  const commands = Array.isArray(verifyReport.commands) ? verifyReport.commands : [];
  const commandByName = new Map(commands.map(c => [c?.name, c]));
  const requiredCommands = knownDifferences.requiredCommands || ['browser', 'moon', 'standalone', 'official'];
  for (const cmdName of requiredCommands) {
    if (!commandByName.has(cmdName)) {
      errors.push(`missing required verify command: ${cmdName}`);
    }
  }
  const mustPassCommands = knownDifferences.mustPassCommands || ['browser', 'moon'];
  for (const cmdName of mustPassCommands) {
    const cmd = commandByName.get(cmdName);
    if (cmd && cmd.exit !== 0) {
      errors.push(`must-pass command ${cmdName} exited with ${cmd.exit}`);
    }
  }

  // Audits (trace, link, zlib, sqlite, wasmtime, node_api, amaro)
  const audits = summary.audits || {};
  const requiredAudits = knownDifferences.mustPassAudits || ['audit', 'semver-audit'];
  const boolAuditFields = ['zlib', 'sqlite', 'wasmtime', 'node_api', 'amaro'];
  for (const auditName of requiredAudits) {
    const audit = audits[auditName];
    if (!audit || typeof audit !== 'object') {
      errors.push(`missing required audit: ${auditName}`);
      continue;
    }
    if (audit.link !== 'PASS') {
      errors.push(`audit ${auditName}.link must be PASS, got ${JSON.stringify(audit.link)}`);
    }
    if (audit.trace !== 'PASS') {
      errors.push(`audit ${auditName}.trace must be PASS, got ${JSON.stringify(audit.trace)}`);
    }
    for (const field of boolAuditFields) {
      if (audit[field] !== true) {
        errors.push(`audit ${auditName}.${field} must be true, got ${JSON.stringify(audit[field])}`);
      }
    }
  }

  // Must-pass totals groups (0 non-PASS entries allowed)
  const totals = summary.totals || {};
  const mustPassTotalsGroups = knownDifferences.mustPassTotalsGroups || [
    'browser',
    'node-parent',
    'landlock',
    'program-name',
    'repeated',
    'webpack-cache',
    'zip-interop',
    'standalone-policy',
    'moon-js',
  ];
  for (const groupName of mustPassTotalsGroups) {
    const groupCounts = totals[groupName];
    if (!groupCounts || typeof groupCounts !== 'object') {
      errors.push(`missing required totals group: ${groupName}`);
      continue;
    }
    for (const [status, count] of Object.entries(groupCounts)) {
      if (status !== 'PASS' && Number(count) > 0) {
        errors.push(`must-pass group ${groupName} has non-PASS count ${status}=${count}`);
      }
    }
    if (!(Number(groupCounts.PASS) > 0)) {
      errors.push(`must-pass group ${groupName} has no PASS entries`);
    }
  }

  // Case-pinned exception matching
  const registryByKey = new Map();
  for (const entry of knownDifferences.entries) {
    registryByKey.set(exceptionKey(entry), entry);
  }

  const exceptions = Array.isArray(summary.exceptions) ? summary.exceptions : null;
  if (!exceptions) {
    errors.push('missing verifyReport.summary.exceptions array');
  } else {
    const exceptionCountsBySuiteStatus = new Map();
    const seenKeys = new Set();
    for (const ex of exceptions) {
      const key = exceptionKey(ex);
      if (seenKeys.has(key)) {
        errors.push(`duplicate exception entry: ${ex.group}/${ex.suite}/${ex.name} (${ex.status})`);
      }
      seenKeys.add(key);
      const suiteStatusKey = `${ex.suite}\u0000${ex.status}`;
      exceptionCountsBySuiteStatus.set(suiteStatusKey, (exceptionCountsBySuiteStatus.get(suiteStatusKey) || 0) + 1);

      const pinned = registryByKey.get(key);
      if (!pinned) {
        unregistered.push({
          group: ex.group,
          suite: ex.suite,
          name: ex.name,
          status: ex.status,
        });
        errors.push(`unregistered exception: ${ex.group}/${ex.suite}/${ex.name} (${ex.status})`);
      } else {
        matched.push({
          group: pinned.group,
          suite: pinned.suite,
          name: pinned.name,
          status: pinned.expectedStatus,
          docRef: pinned.docRef,
        });

        // Verify net REFERENCE_TIMEOUT entries directly against standalone/net.json
        if (ex.suite === 'net' && ex.status === 'REFERENCE_TIMEOUT') {
          if (!netReport || !Array.isArray(netReport.cases)) {
            errors.push(`missing netReport (evidence/standalone/net.json) to verify ${ex.name}`);
          } else {
            const netCase = netReport.cases.find(c => c?.name === ex.name);
            if (!netCase) {
              errors.push(`net case ${ex.name} not found in netReport`);
            } else {
              if (netCase.reference?.timeout !== true) {
                errors.push(`net case ${ex.name} reference.timeout must be true, got ${JSON.stringify(netCase.reference?.timeout)}`);
              }
              if (netCase.native?.exit !== 0) {
                errors.push(`net case ${ex.name} native.exit must be 0, got ${JSON.stringify(netCase.native?.exit)}`);
              }
            }
          }
        }
      }
    }

    // Cross-check summary.suites non-PASS counts against summary.exceptions
    // so an unregistered failure cannot be hidden by omitting it from exceptions.
    const suites = summary.suites || {};
    for (const [suiteName, suiteCounts] of Object.entries(suites)) {
      if (!suiteCounts || typeof suiteCounts !== 'object') continue;
      for (const [status, count] of Object.entries(suiteCounts)) {
        if (status === 'PASS') continue;
        const n = Number(count);
        if (n <= 0) continue;
        const recorded = exceptionCountsBySuiteStatus.get(`${suiteName}\u0000${status}`) || 0;
        if (recorded !== n) {
          errors.push(`suite count mismatch for ${suiteName}.${status}: suites reports ${n}, exceptions lists ${recorded}`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0 && unregistered.length === 0,
    errors,
    matched,
    unregistered,
  };
}

/**
 * Evaluate adoption eligibility and build a schemaVersion=1 integration-evidence.json
 * object for f4ah6o/node.mbt.
 */
export function evaluateNodeMbtEvidence(input) {
  const errors = [];
  const sourceSha = String(input.sourceSha || '').toLowerCase();
  if (!SHA1_RE.test(sourceSha)) {
    errors.push(`invalid sourceSha: ${sourceSha}`);
  }
  if (typeof input.dirty !== 'boolean') {
    errors.push(`dirty must be an explicit boolean, got ${typeof input.dirty}`);
  }
  const dirty = input.dirty === true;
  const diffDigest = dirty ? String(input.diffDigest || '').toLowerCase() : null;
  if (dirty && !SHA256_RE.test(diffDigest || '')) {
    errors.push('dirty=true requires a 64-hex lowercase diffDigest');
  }

  const osName = input.os === 'darwin' ? 'darwin' : 'linux';
  const archName = normalizeArch(input.arch || 'x64');
  const profile = String(input.profile || 'desktop-host-dsh-compat');
  if (typeof input.measured !== 'boolean') {
    errors.push(`measured must be an explicit boolean, got ${typeof input.measured}`);
  }
  const measured = input.measured === true;

  // 0. Upstream job results (when supplied by CI)
  if (input.upstreamJobResults && typeof input.upstreamJobResults === 'object') {
    for (const [job, result] of Object.entries(input.upstreamJobResults)) {
      if (result !== 'success') {
        errors.push(`upstream job ${job} did not succeed (result=${result})`);
      }
    }
  }

  // 1. Binary identity & size check across all stages
  const hashes = input.binaryHashes || {};
  const requiredHashKeys = ['build', 'host', 'verifyBefore', 'verifyAfter', 'preUpload', 'postExtract'];
  const observedHashes = new Map();
  for (const key of requiredHashKeys) {
    const val = hashes[key];
    if (val !== undefined && val !== null && val !== '') {
      const lower = String(val).toLowerCase();
      if (!SHA256_RE.test(lower)) {
        errors.push(`binaryHashes.${key} is not a valid 64-hex SHA-256: ${val}`);
      } else {
        observedHashes.set(key, lower);
      }
    } else {
      errors.push(`missing required binaryHashes.${key}`);
    }
  }

  const hostSummary = input.hostSummary || null;
  if (hostSummary?.executable_sha256 !== undefined && hostSummary.executable_sha256 !== null && hostSummary.executable_sha256 !== '') {
    const lower = String(hostSummary.executable_sha256).toLowerCase();
    if (!SHA256_RE.test(lower)) {
      errors.push(`hostSummary.executable_sha256 is not a valid 64-hex SHA-256: ${hostSummary.executable_sha256}`);
    } else {
      observedHashes.set('hostSummary.executable_sha256', lower);
    }
  }

  const vReportInput = input.verifyReport || null;
  if (vReportInput?.binary_sha256 !== undefined && vReportInput.binary_sha256 !== null && vReportInput.binary_sha256 !== '') {
    const lower = String(vReportInput.binary_sha256).toLowerCase();
    if (!SHA256_RE.test(lower)) {
      errors.push(`verifyReport.binary_sha256 is not a valid 64-hex SHA-256: ${vReportInput.binary_sha256}`);
    } else {
      observedHashes.set('verifyReport.binary_sha256', lower);
    }
  }
  if (vReportInput?.binary_sha256_after !== undefined && vReportInput.binary_sha256_after !== null && vReportInput.binary_sha256_after !== '') {
    const lower = String(vReportInput.binary_sha256_after).toLowerCase();
    if (!SHA256_RE.test(lower)) {
      errors.push(`verifyReport.binary_sha256_after is not a valid 64-hex SHA-256: ${vReportInput.binary_sha256_after}`);
    } else {
      observedHashes.set('verifyReport.binary_sha256_after', lower);
    }
  }

  const buildBytesOk = isPositiveSafeInt(input.binaryBytes);
  if (!buildBytesOk) {
    errors.push(`missing or invalid binaryBytes: ${JSON.stringify(input.binaryBytes)}`);
  }
  const verifyBytesBeforeOk = isPositiveSafeInt(input.verifyBytesBefore);
  if (!verifyBytesBeforeOk) {
    errors.push(`missing or invalid verifyBytesBefore: ${JSON.stringify(input.verifyBytesBefore)}`);
  }
  const verifyBytesAfterOk = isPositiveSafeInt(input.verifyBytesAfter);
  if (!verifyBytesAfterOk) {
    errors.push(`missing or invalid verifyBytesAfter: ${JSON.stringify(input.verifyBytesAfter)}`);
  }

  if (verifyBytesBeforeOk && verifyBytesAfterOk && input.verifyBytesBefore !== input.verifyBytesAfter) {
    errors.push(`binary size changed during verify (${input.verifyBytesBefore} -> ${input.verifyBytesAfter})`);
  }
  if (buildBytesOk && verifyBytesBeforeOk && input.binaryBytes !== input.verifyBytesBefore) {
    errors.push(`binary size mismatch between build (${input.binaryBytes}) and verify (${input.verifyBytesBefore})`);
  }

  const distinctHashes = new Set(observedHashes.values());
  if (distinctHashes.size > 1) {
    const pairs = [...observedHashes.entries()].map(([k, v]) => `${k}=${v.slice(0, 12)}`).join(', ');
    errors.push(`binary SHA-256 mismatch across stages (${pairs})`);
  }

  const canonicalSha256 = distinctHashes.size === 1 ? [...distinctHashes][0] : (observedHashes.get('build') || '');

  // Check any caller-supplied artifacts list for conflicting dist/node-mbt / node-mbt entries
  const suppliedArtifacts = Array.isArray(input.artifacts) ? [...input.artifacts] : [];
  for (const art of suppliedArtifacts) {
    if (art && (art.name === 'dist/node-mbt' || art.name === 'node-mbt')) {
      const artSha = String(art.sha256 || '').toLowerCase();
      if (!SHA256_RE.test(artSha) || (canonicalSha256 && artSha !== canonicalSha256)) {
        errors.push(`supplied artifact ${art.name} SHA-256 mismatch (${artSha.slice(0, 12)} !== ${canonicalSha256.slice(0, 12)})`);
      }
      if (!isPositiveSafeInt(art.bytes) || (buildBytesOk && art.bytes !== input.binaryBytes)) {
        errors.push(`supplied artifact ${art.name} bytes mismatch (${JSON.stringify(art.bytes)} !== ${JSON.stringify(input.binaryBytes)})`);
      }
    }
  }

  const binaryIdentityOk =
    requiredHashKeys.every(k => observedHashes.has(k)) &&
    distinctHashes.size === 1 &&
    buildBytesOk &&
    verifyBytesBeforeOk &&
    verifyBytesAfterOk &&
    input.binaryBytes === input.verifyBytesBefore &&
    input.verifyBytesBefore === input.verifyBytesAfter &&
    !errors.some(e => e.startsWith('supplied artifact '));

  // 2. Host round-trip & cleanExit checks
  const oracleRc = input.oracleRc;
  const nodeMbtRc = input.nodeMbtRc;
  const hostValidation = hostSummary ? validateRoundtripSummary(hostSummary) : { ok: false, errors: ['missing hostSummary'] };

  let roundtripStatus = 'NOT_RUN';
  let roundtripDetail = 'DSH Desktop Host round-trip was not executed';
  if (hostSummary !== null || oracleRc !== undefined || nodeMbtRc !== undefined) {
    const oracleOk = oracleRc === 0;
    const convOk = Boolean(hostSummary?.run1?.conversation?.promptAccepted && hostSummary?.run1?.persistence?.zstdDecompressedCount > 0);
    const restoreOk = Boolean(
      hostSummary?.run2?.restore?.sessionListed &&
      hostSummary?.run2?.restore?.newMockConversationRequests === 0 &&
      hostSummary?.run2?.restore?.newMockTotalRequests === 0,
    );
    if (!oracleOk) {
      roundtripStatus = 'FAIL';
      roundtripDetail = `oracle failed (oracle_rc=${oracleRc})`;
    } else if (nodeMbtRc === 0 && hostValidation.ok && binaryIdentityOk) {
      roundtripStatus = 'PASS';
      roundtripDetail = 'oracle and node-mbt passed full DSH Desktop Host round-trip (auth, conversation, Zstd persistence, restart restore with 0 replays)';
    } else if (convOk && restoreOk && !hostValidation.ok) {
      roundtripStatus = 'FAIL';
      roundtripDetail = `conversation/restore succeeded but full validation failed: ${hostValidation.errors.join('; ')}`;
    } else {
      roundtripStatus = 'FAIL';
      roundtripDetail = `round-trip failed (node_mbt_rc=${nodeMbtRc}, binaryIdentityOk=${binaryIdentityOk}): ${hostValidation.errors.join('; ')}`;
    }
  }

  let cleanExitStatus = 'NOT_RUN';
  let cleanExitDetail = 'DSH Desktop Host cleanExit was not executed';
  if (hostSummary !== null || nodeMbtRc !== undefined) {
    const r1 = hostSummary?.run1;
    const r2 = hostSummary?.run2;
    const r1Clean = r1?.code === 0 && r1?.signal === null && !r1?.diagnostics?.stderrHasAssertionFailure;
    const r2Clean = r2?.code === 0 && r2?.signal === null && !r2?.diagnostics?.stderrHasAssertionFailure;
    if (oracleRc === 0 && nodeMbtRc === 0 && r1Clean && r2Clean && hostValidation.ok && binaryIdentityOk) {
      cleanExitStatus = 'PASS';
      cleanExitDetail = 'both run1 and run2 exited cleanly after shutdown-complete (code=0, signal=null, no assertions)';
    } else {
      cleanExitStatus = 'FAIL';
      cleanExitDetail = `cleanExit failed (run1 code=${r1?.code}/signal=${r1?.signal}, run2 code=${r2?.code}/signal=${r2?.signal}, binaryIdentityOk=${binaryIdentityOk})`;
    }
  }

  // 3. Diagnostic build & run separation (auxiliary only, never authorizes adoption)
  const diag = {};
  if (input.diagBuildRc !== undefined && input.diagBuildRc !== null) {
    diag.buildRc = input.diagBuildRc;
    diag.testRc = input.diagBuildRc === 0 ? (input.diagTestRc ?? null) : null;
    if (input.diagBuildRc !== 0) {
      diag.note = 'diagnostic build failed; normal binary was NOT reused for diagnostic execution';
    }
    if (input.diagBinarySha256) {
      diag.binarySha256 = String(input.diagBinarySha256).toLowerCase();
      if (canonicalSha256 && diag.binarySha256 === canonicalSha256) {
        errors.push('diagnostic binary SHA-256 must differ from normal binary SHA-256');
      }
    }
  }

  // 4. make verify check (strict PASS, OR case-pinned known differences only)
  let verifyStatus = 'NOT_RUN';
  let verifyDetail = 'make verify was not executed';
  let knownDiffResult = null;
  if (vReportInput || input.verifyRc !== undefined) {
    const strictPass =
      input.verifyRc === 0 &&
      vReportInput?.status === 'PASS' &&
      Array.isArray(vReportInput?.missing) &&
      vReportInput.missing.length === 0 &&
      binaryIdentityOk;
    if (strictPass) {
      verifyStatus = 'PASS';
      verifyDetail = 'make verify passed with status=PASS, missing=[], and identical normal binary SHA-256';
    } else if (
      input.verifyRc === 1 &&
      vReportInput?.status === 'INCOMPLETE' &&
      input.knownDifferences
    ) {
      knownDiffResult = evaluateKnownDifferences({
        verifyReport: vReportInput,
        knownDifferences: input.knownDifferences,
        netReport: input.netReport ?? null,
      });
      if (knownDiffResult.ok && binaryIdentityOk) {
        verifyStatus = 'PASS';
        verifyDetail = `make verify completed (raw rc=1 preserved) with ${knownDiffResult.matched.length} pinned known differences, 0 unregistered exceptions, clean audits, and identical normal binary SHA-256`;
      } else {
        verifyStatus = 'FAIL';
        verifyDetail = `make verify failed known-difference gate (raw rc=${input.verifyRc}, matched=${knownDiffResult.matched.length}, unregistered=${knownDiffResult.unregistered.length}, binaryIdentityOk=${binaryIdentityOk}): ${knownDiffResult.errors.join('; ')}`;
        for (const err of knownDiffResult.errors) {
          errors.push(`known-diff gate: ${err}`);
        }
      }
    } else {
      verifyStatus = 'FAIL';
      verifyDetail = `make verify failed (rc=${input.verifyRc}, status=${vReportInput?.status || 'unknown'}, missing=${JSON.stringify(vReportInput?.missing || [])}, binaryIdentityOk=${binaryIdentityOk})`;
    }
  }

  const normalizeEvidence = value => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : null);
  const checks = [
    {
      id: 'node.host.roundtrip',
      status: roundtripStatus,
      detail: roundtripDetail,
      evidence: normalizeEvidence(input.evidencePaths?.roundtrip),
    },
    {
      id: 'node.host.cleanExit',
      status: cleanExitStatus,
      detail: cleanExitDetail,
      evidence: normalizeEvidence(input.evidencePaths?.cleanExit),
    },
    {
      id: 'node.verify',
      status: verifyStatus,
      detail: verifyDetail,
      evidence: normalizeEvidence(input.evidencePaths?.verify),
    },
  ];

  // Adoption PASS requires non-blank evidence path on every PASS check
  for (const c of checks) {
    if (c.status === 'PASS' && !c.evidence) {
      errors.push(`check ${c.id} is PASS without a concrete non-blank evidence reference`);
    }
  }

  const allChecksPass = checks.every(c => c.status === 'PASS');
  const adoptionAllowed =
    measured &&
    !dirty &&
    binaryIdentityOk &&
    allChecksPass &&
    errors.length === 0;

  if (canonicalSha256 && buildBytesOk) {
    const hasBinary = suppliedArtifacts.some(a => a && (a.name === 'dist/node-mbt' || a.name === 'node-mbt'));
    if (!hasBinary) {
      suppliedArtifacts.unshift({
        name: 'dist/node-mbt',
        sha256: canonicalSha256,
        bytes: input.binaryBytes,
      });
    }
  }

  const document = {
    schemaVersion: 1,
    repository: 'f4ah6o/node.mbt',
    sourceSha,
    dirty,
    ...(dirty ? { diffDigest } : {}),
    measured,
    os: osName,
    arch: archName,
    toolchain: input.toolchain || {},
    profile,
    dependencies: input.dependencies || {},
    metrics: {
      ...(input.metrics || {}),
      adoptionAllowed,
      classification: adoptionAllowed ? 'adoption-candidate' : 'diagnostic-only',
      binaryIdentityOk,
      ...(input.verifyRc !== undefined ? { verifyRawRc: input.verifyRc } : {}),
      ...(vReportInput?.summary?.totals ? { verifySummaryTotals: vReportInput.summary.totals } : {}),
      ...(knownDiffResult ? {
        knownDifferences: {
          registrySchemaVersion: input.knownDifferences?.schemaVersion ?? 1,
          matchedCount: knownDiffResult.matched.length,
          unregisteredCount: knownDiffResult.unregistered.length,
          matched: knownDiffResult.matched,
          unregistered: knownDiffResult.unregistered,
        },
      } : {}),
      ...(Object.keys(diag).length > 0 ? { diagnosticRun: diag } : {}),
    },
    artifacts: suppliedArtifacts,
    checks,
  };

  return {
    adoptionAllowed,
    classification: adoptionAllowed ? 'adoption-candidate' : 'diagnostic-only',
    errors,
    document,
  };
}

// CLI entrypoint for CI evaluation job
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const getArg = name => {
    const idx = args.indexOf(name);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
  };
  const inputPath = getArg('--input');
  const outPath = getArg('--out');
  if (!inputPath || !outPath) {
    console.error('Usage: node integration_evidence.mjs --input <spec.json> --out <integration-evidence.json>');
    process.exit(2);
  }
  const spec = JSON.parse(readFileSync(resolve(inputPath), 'utf8'));
  if (spec.hostSummaryPath) {
    spec.hostSummary = JSON.parse(readFileSync(resolve(spec.hostSummaryPath), 'utf8'));
  }
  if (spec.verifyReportPath) {
    spec.verifyReport = JSON.parse(readFileSync(resolve(spec.verifyReportPath), 'utf8'));
  }
  if (spec.netReportPath) {
    spec.netReport = JSON.parse(readFileSync(resolve(spec.netReportPath), 'utf8'));
  }
  if (spec.knownDifferencesPath) {
    spec.knownDifferences = loadKnownDifferences(resolve(spec.knownDifferencesPath));
  }
  if (spec.binaryPath) {
    const info = sha256File(resolve(spec.binaryPath));
    spec.binaryBytes = spec.binaryBytes ?? info.bytes;
    spec.binaryHashes = { ...(spec.binaryHashes || {}), postExtract: info.sha256 };
  }
  const result = evaluateNodeMbtEvidence(spec);
  writeFileSync(resolve(outPath), `${JSON.stringify(result.document, null, 2)}\n`);
  console.log(JSON.stringify({
    adoptionAllowed: result.adoptionAllowed,
    classification: result.classification,
    errors: result.errors,
    out: basename(outPath),
  }, null, 2));
}
