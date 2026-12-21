// R3 Common Integration Evidence v1 generator and adoption gate evaluator for f4ah6o/node.mbt.
// Conforms to emoon #42 integration_evidence.mjs schemaVersion=1 contract:
// - repository: "f4ah6o/node.mbt"
// - checks[].id: "node.host.roundtrip", "node.host.cleanExit", "node.verify"
// - Enforces binary identity across build, Host, make verify, pre-upload, and post-extract.
// - Separates diagnostic build/run results (diagBuildRc, diagTestRc) from normal adoption binary.
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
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

/**
 * Evaluate adoption eligibility and build a schemaVersion=1 integration-evidence.json
 * object for f4ah6o/node.mbt.
 *
 * Covers the 4 gating paths:
 * 1. success: oracle+node-mbt roundtrip PASS, cleanExit PASS, make verify PASS,
 *    all binary SHA-256 measurements match, dirty=false -> adoptionAllowed=true.
 * 2. failure: roundtrip, cleanExit, or verify FAIL -> adoptionAllowed=false (measured=true).
 * 3. diag-build-failure: diagBuildRc !== 0 recorded distinctly without reusing normal binary.
 * 4. hash-mismatch: any discrepancy among build/host/verifyBefore/verifyAfter/upload/extracted
 *    SHA-256 or byte size -> adoptionAllowed=false with explicit error.
 */
export function evaluateNodeMbtEvidence(input) {
  const errors = [];
  const sourceSha = String(input.sourceSha || '').toLowerCase();
  if (!SHA1_RE.test(sourceSha)) {
    errors.push(`invalid sourceSha: ${sourceSha}`);
  }
  const dirty = Boolean(input.dirty);
  const diffDigest = dirty ? String(input.diffDigest || '').toLowerCase() : null;
  if (dirty && !SHA256_RE.test(diffDigest || '')) {
    errors.push('dirty=true requires a 64-hex lowercase diffDigest');
  }

  const osName = input.os === 'darwin' ? 'darwin' : 'linux';
  const archName = normalizeArch(input.arch || 'x64');
  const profile = String(input.profile || 'desktop-host-dsh-compat');
  const measured = input.measured === true;

  // 1. Binary identity check across all stages
  const hashes = input.binaryHashes || {};
  const requiredHashKeys = ['build', 'host', 'verifyBefore', 'verifyAfter', 'preUpload'];
  const observedHashes = new Map();
  for (const key of [...requiredHashKeys, 'postExtract']) {
    const val = hashes[key];
    if (val !== undefined && val !== null && val !== '') {
      const lower = String(val).toLowerCase();
      if (!SHA256_RE.test(lower)) {
        errors.push(`binaryHashes.${key} is not a valid 64-hex SHA-256: ${val}`);
      } else {
        observedHashes.set(key, lower);
      }
    } else if (requiredHashKeys.includes(key)) {
      errors.push(`missing required binaryHashes.${key}`);
    }
  }
  const distinctHashes = new Set(observedHashes.values());
  const binaryIdentityOk =
    requiredHashKeys.every(k => observedHashes.has(k)) &&
    distinctHashes.size === 1 &&
    (input.binaryBytes === undefined || (Number.isSafeInteger(input.binaryBytes) && input.binaryBytes > 0));
  if (distinctHashes.size > 1) {
    const pairs = [...observedHashes.entries()].map(([k, v]) => `${k}=${v.slice(0, 12)}`).join(', ');
    errors.push(`binary SHA-256 mismatch across stages (${pairs})`);
  }
  if (
    input.verifyBytesBefore !== undefined &&
    input.verifyBytesAfter !== undefined &&
    input.verifyBytesBefore !== input.verifyBytesAfter
  ) {
    errors.push(`binary size changed during verify (${input.verifyBytesBefore} -> ${input.verifyBytesAfter})`);
  }
  if (
    input.binaryBytes !== undefined &&
    input.verifyBytesBefore !== undefined &&
    input.binaryBytes !== input.verifyBytesBefore
  ) {
    errors.push(`binary size mismatch between build (${input.binaryBytes}) and verify (${input.verifyBytesBefore})`);
  }

  const canonicalSha256 = distinctHashes.size === 1 ? [...distinctHashes][0] : (observedHashes.get('build') || '');

  // 2. Host round-trip & cleanExit checks
  const oracleRc = input.oracleRc;
  const nodeMbtRc = input.nodeMbtRc;
  const hostSummary = input.hostSummary || null;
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
      roundtripDetail = `round-trip failed (node_mbt_rc=${nodeMbtRc}): ${hostValidation.errors.join('; ')}`;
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
      cleanExitDetail = `cleanExit failed (run1 code=${r1?.code}/signal=${r1?.signal}, run2 code=${r2?.code}/signal=${r2?.signal})`;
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

  // 4. make verify check
  let verifyStatus = 'NOT_RUN';
  let verifyDetail = 'make verify was not executed';
  if (input.verifyReport || input.verifyRc !== undefined) {
    const vReport = input.verifyReport;
    const vOk =
      input.verifyRc === 0 &&
      vReport?.status === 'PASS' &&
      Array.isArray(vReport?.missing) &&
      vReport.missing.length === 0 &&
      binaryIdentityOk;
    if (vOk) {
      verifyStatus = 'PASS';
      verifyDetail = 'make verify passed with status=PASS, missing=[], and identical normal binary SHA-256';
    } else {
      verifyStatus = 'FAIL';
      verifyDetail = `make verify failed (rc=${input.verifyRc}, status=${vReport?.status || 'unknown'}, missing=${JSON.stringify(vReport?.missing || [])})`;
    }
  }

  const checks = [
    {
      id: 'node.host.roundtrip',
      status: roundtripStatus,
      detail: roundtripDetail,
      evidence: input.evidencePaths?.roundtrip || null,
    },
    {
      id: 'node.host.cleanExit',
      status: cleanExitStatus,
      detail: cleanExitDetail,
      evidence: input.evidencePaths?.cleanExit || null,
    },
    {
      id: 'node.verify',
      status: verifyStatus,
      detail: verifyDetail,
      evidence: input.evidencePaths?.verify || null,
    },
  ];

  // Adoption PASS requires non-null evidence path on every PASS check
  for (const c of checks) {
    if (c.status === 'PASS' && (!c.evidence || typeof c.evidence !== 'string')) {
      errors.push(`check ${c.id} is PASS without a concrete evidence reference`);
    }
  }

  const allChecksPass = checks.every(c => c.status === 'PASS');
  const adoptionAllowed =
    measured &&
    !dirty &&
    binaryIdentityOk &&
    allChecksPass &&
    errors.length === 0;

  const artifacts = Array.isArray(input.artifacts) ? input.artifacts : [];
  if (canonicalSha256 && Number.isSafeInteger(input.binaryBytes) && input.binaryBytes > 0) {
    const hasBinary = artifacts.some(a => a.name === 'dist/node-mbt' || a.name === 'node-mbt');
    if (!hasBinary) {
      artifacts.unshift({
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
      ...(Object.keys(diag).length > 0 ? { diagnosticRun: diag } : {}),
    },
    artifacts,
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
  if (spec.binaryPath) {
    const info = sha256File(resolve(spec.binaryPath));
    spec.binaryBytes = spec.binaryBytes ?? info.bytes;
    spec.binaryHashes = { ...(spec.binaryHashes || {}), preUpload: info.sha256 };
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
