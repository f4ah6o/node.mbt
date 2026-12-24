// R3/R4 Common Integration Evidence v1 generator and adoption gate evaluator for f4ah6o/node.mbt.
// Conforms to emoon #42 integration_evidence.mjs schemaVersion=1 contract:
// - repository: "f4ah6o/node.mbt"
// - checks[].id: "node.host.roundtrip", "node.host.cleanExit", "node.verify"
// - Enforces binary identity across build, Host, make verify (including summary.binaries),
//   pre-upload, and post-extract, including embedded executable_sha256 / binary_sha256 /
//   binary_bytes / supplied artifact entries.
// - Shares strict precondition checks across strict PASS and case-pinned known-diff modes.
// - Separates diagnostic build/run results (diagBuildRc, diagTestRc) from normal adoption binary.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { validateRoundtripSummary } from './dsh_host_roundtrip_lib.mjs';

const SHA256_RE = /^[0-9a-f]{64}$/;
const SHA1_RE = /^[0-9a-f]{40}$/;
const REQUIRED_PROFILE = 'desktop-host-dsh-compat';
const DEFAULT_REQUIRED_AUDITS = ['audit', 'semver-audit'];
const DEFAULT_REQUIRED_SUITES = [
  'addon', 'addon-upstream', 'apps', 'browser', 'buffer', 'cli', 'compare',
  'diagnostics', 'dsh-compat', 'engine', 'fs', 'fs-apps', 'grpc', 'http',
  'http-cache', 'http-clients', 'http2', 'https', 'interactive', 'interop',
  'isolation', 'net', 'npm', 'path', 'program-name', 'semver', 'serialization',
  'stream', 'stream-apps', 'tls', 'tls-apps', 'upstream', 'utilities', 'wasm',
  'web', 'webpack-cache', 'worker', 'worker-apps', 'zip-interop', 'zlib',
];
const DEFAULT_MUST_PASS_COMMANDS = ['browser', 'moon'];
const DEFAULT_MUST_PASS_TOTALS_GROUPS = [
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
const DEFAULT_REQUIRED_TOTALS_GROUPS = [
  'browser',
  'landlock',
  'moon-js',
  'node-parent',
  'official',
  'official-addon',
  'program-name',
  'repeated',
  'standalone',
  'standalone-policy',
  'webpack-cache',
  'zip-interop',
];
// Each suite maps to one aggregate totals group, except zip-interop (one
// synthetic zip-policy case belongs to standalone-policy) and semver (all
// duplicate cases belong to repeated). The aggregate check below accounts for
// both exceptions without needing the raw per-case receipts.
const DIRECT_SUITE_TOTALS_GROUPS = {
  'addon-upstream': 'official-addon',
  browser: 'browser',
  interop: 'node-parent',
  isolation: 'landlock',
  'program-name': 'program-name',
  'webpack-cache': 'webpack-cache',
  upstream: 'official',
};
const BOOL_AUDIT_FIELDS = ['zlib', 'sqlite', 'wasmtime', 'node_api', 'amaro'];
const BASH_EVIDENCE_COMMANDS = new Set(['standalone', 'official']);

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

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidSha256(value) {
  return typeof value === 'string' && SHA256_RE.test(value.toLowerCase());
}

function countMap(counts) {
  const out = new Map();
  if (counts instanceof Map) {
    for (const [status, count] of counts.entries()) {
      if (isNonNegativeSafeInt(count) && count !== 0) out.set(status, count);
    }
    return out;
  }
  if (!isPlainObject(counts)) return out;
  for (const [status, count] of Object.entries(counts)) {
    if (isNonNegativeSafeInt(count) && count !== 0) out.set(status, count);
  }
  return out;
}

function addCounts(target, counts) {
  for (const [status, count] of countMap(counts)) {
    target.set(status, (target.get(status) || 0) + count);
  }
}

function countsDiffer(left, right) {
  const a = countMap(left);
  const b = countMap(right);
  const keys = new Set([...a.keys(), ...b.keys()]);
  for (const key of keys) {
    if ((a.get(key) || 0) !== (b.get(key) || 0)) return true;
  }
  return false;
}

function formatCounts(counts) {
  return JSON.stringify(Object.fromEntries([...countMap(counts).entries()].sort()));
}

function hasAbnormalRunFlag(obj, label, errors) {
  if (obj.signal !== undefined && obj.signal !== null) {
    errors.push(`${label}.signal must be null/absent, got ${JSON.stringify(obj.signal)}`);
  }
  if (obj.timedOut === true || obj.timed_out === true || obj.timeout === true) {
    errors.push(`${label} indicates timeout`);
  }
  if (obj.truncated === true) {
    errors.push(`${label} indicates truncated run`);
  }
}

export function loadKnownDifferences(registryPath = new URL('./known_differences.json', import.meta.url)) {
  return JSON.parse(readFileSync(registryPath, 'utf8'));
}

function exceptionKey(entry) {
  const status = entry.expectedStatus ?? entry.status;
  return `${entry.group}\u0000${entry.suite}\u0000${entry.name}\u0000${status}`;
}

function getRequiredCommands(verifyReport, knownDifferences) {
  if (verifyReport?.prebuilt === false) {
    return ['build', 'moon', 'standalone', 'official'];
  }
  if (Array.isArray(knownDifferences?.requiredCommands) && knownDifferences.requiredCommands.length > 0) {
    return knownDifferences.requiredCommands;
  }
  return ['browser', 'moon', 'standalone', 'official'];
}

function getMustPassCommands(verifyReport, knownDifferences) {
  const base = Array.isArray(knownDifferences?.mustPassCommands) && knownDifferences.mustPassCommands.length > 0
    ? knownDifferences.mustPassCommands
    : DEFAULT_MUST_PASS_COMMANDS;
  if (verifyReport?.prebuilt === false) {
    return base.map(name => (name === 'browser' ? 'build' : name));
  }
  return base;
}

/**
 * Shared precondition validator executed identically for both strict PASS (raw rc=0)
 * and case-pinned known-difference acceptance (raw rc=1).
 */
export function validateVerifyPreconditions({
  verifyReport,
  knownDifferences = null,
  expectedBinarySha256 = null,
  expectedBinaryBytes = null,
  mode = 'known-diff',
}) {
  const errors = [];
  const commandByName = new Map();

  if (!isPlainObject(verifyReport)) {
    return {
      ok: false,
      errors: ['missing or invalid verifyReport'],
      commandByName,
      canonicalVerifySha256: null,
    };
  }

  hasAbnormalRunFlag(verifyReport, 'verifyReport', errors);

  if (!Array.isArray(verifyReport.missing) || verifyReport.missing.length > 0) {
    errors.push(`verifyReport.missing must be an empty array, got ${JSON.stringify(verifyReport.missing)}`);
  }

  // Binary SHA-256 and byte-size binding on verifyReport itself
  let canonicalVerifySha256 = null;
  const shaBefore = isValidSha256(verifyReport.binary_sha256)
    ? verifyReport.binary_sha256.toLowerCase()
    : null;
  const shaAfter = isValidSha256(verifyReport.binary_sha256_after)
    ? verifyReport.binary_sha256_after.toLowerCase()
    : null;
  if (!shaBefore) {
    errors.push(`missing or invalid verifyReport.binary_sha256: ${JSON.stringify(verifyReport.binary_sha256)}`);
  }
  if (!shaAfter) {
    errors.push(`missing or invalid verifyReport.binary_sha256_after: ${JSON.stringify(verifyReport.binary_sha256_after)}`);
  }
  if (shaBefore && shaAfter && shaBefore !== shaAfter) {
    errors.push(`verifyReport binary SHA-256 changed during verify (${shaBefore} -> ${shaAfter})`);
  }
  if (expectedBinarySha256 !== null && expectedBinarySha256 !== undefined && expectedBinarySha256 !== '') {
    const expSha = isValidSha256(expectedBinarySha256) ? expectedBinarySha256.toLowerCase() : null;
    if (!expSha) {
      errors.push(`invalid expectedBinarySha256: ${JSON.stringify(expectedBinarySha256)}`);
    } else {
      if (shaBefore && shaBefore !== expSha) {
        errors.push(`verifyReport.binary_sha256 (${shaBefore}) does not match expected binary SHA-256 (${expSha})`);
      }
      if (shaAfter && shaAfter !== expSha) {
        errors.push(`verifyReport.binary_sha256_after (${shaAfter}) does not match expected binary SHA-256 (${expSha})`);
      }
      canonicalVerifySha256 = expSha;
    }
  }
  if (!canonicalVerifySha256 && shaBefore && shaAfter && shaBefore === shaAfter) {
    canonicalVerifySha256 = shaBefore;
  }

  const bytesBeforeOk = isPositiveSafeInt(verifyReport.binary_bytes);
  const bytesAfterOk = isPositiveSafeInt(verifyReport.binary_bytes_after);
  if (!bytesBeforeOk) {
    errors.push(`missing or invalid verifyReport.binary_bytes: ${JSON.stringify(verifyReport.binary_bytes)}`);
  }
  if (!bytesAfterOk) {
    errors.push(`missing or invalid verifyReport.binary_bytes_after: ${JSON.stringify(verifyReport.binary_bytes_after)}`);
  }
  if (bytesBeforeOk && bytesAfterOk && verifyReport.binary_bytes !== verifyReport.binary_bytes_after) {
    errors.push(`verifyReport binary size changed during verify (${verifyReport.binary_bytes} -> ${verifyReport.binary_bytes_after})`);
  }
  if (expectedBinaryBytes !== null && expectedBinaryBytes !== undefined) {
    if (!isPositiveSafeInt(expectedBinaryBytes)) {
      errors.push(`invalid expectedBinaryBytes: ${JSON.stringify(expectedBinaryBytes)}`);
    } else {
      if (bytesBeforeOk && verifyReport.binary_bytes !== expectedBinaryBytes) {
        errors.push(`verifyReport.binary_bytes (${verifyReport.binary_bytes}) does not match expected binary bytes (${expectedBinaryBytes})`);
      }
      if (bytesAfterOk && verifyReport.binary_bytes_after !== expectedBinaryBytes) {
        errors.push(`verifyReport.binary_bytes_after (${verifyReport.binary_bytes_after}) does not match expected binary bytes (${expectedBinaryBytes})`);
      }
    }
  }

  // Commands completeness, uniqueness, integer exit codes, receipts, and no signal/timeout exits
  if (!Array.isArray(verifyReport.commands) || verifyReport.commands.length === 0) {
    errors.push('missing or empty verifyReport.commands array');
  } else {
    for (let i = 0; i < verifyReport.commands.length; i++) {
      const cmd = verifyReport.commands[i];
      if (!isPlainObject(cmd) || !isNonEmptyString(cmd.name)) {
        errors.push(`verifyReport.commands[${i}] must be an object with non-empty string name`);
        continue;
      }
      if (commandByName.has(cmd.name)) {
        errors.push(`duplicate verify command entry: ${cmd.name}`);
        continue;
      }
      commandByName.set(cmd.name, cmd);
      hasAbnormalRunFlag(cmd, `command ${cmd.name}`, errors);
      if (typeof cmd.exit !== 'number' || !Number.isSafeInteger(cmd.exit)) {
        errors.push(`command ${cmd.name} missing integer exit code (got ${JSON.stringify(cmd.exit)})`);
        continue;
      }
      // Negative exits come from Python subprocess signals (-SIG); >=124 indicate timeout(124), not-found(127), or 128+SIG.
      if (cmd.exit < 0 || cmd.exit >= 124) {
        errors.push(`command ${cmd.name} terminated abnormally (exit=${cmd.exit})`);
      }
      if (BASH_EVIDENCE_COMMANDS.has(cmd.name)) {
        if (!isNonEmptyString(cmd.evidence) || cmd.evidence.trim() !== cmd.name) {
          errors.push(`command ${cmd.name} missing valid receipt evidence field (expected '${cmd.name}', got ${JSON.stringify(cmd.evidence)})`);
        }
      }
    }
  }

  const requiredCommands = getRequiredCommands(verifyReport, knownDifferences);
  for (const cmdName of requiredCommands) {
    if (!commandByName.has(cmdName)) {
      errors.push(`missing required verify command: ${cmdName}`);
    }
  }

  if (mode === 'strict') {
    for (const [cmdName, cmd] of commandByName.entries()) {
      if (typeof cmd.exit === 'number' && Number.isSafeInteger(cmd.exit) && cmd.exit !== 0) {
        errors.push(`strict mode command ${cmdName} must exit 0, got ${cmd.exit}`);
      }
    }
  } else {
    const mustPassCommands = getMustPassCommands(verifyReport, knownDifferences);
    for (const cmdName of mustPassCommands) {
      const cmd = commandByName.get(cmdName);
      if (cmd && typeof cmd.exit === 'number' && Number.isSafeInteger(cmd.exit) && cmd.exit !== 0) {
        errors.push(`must-pass command ${cmdName} exited with ${cmd.exit}`);
      }
    }
    for (const [cmdName, cmd] of commandByName.entries()) {
      if (typeof cmd.exit !== 'number' || !Number.isSafeInteger(cmd.exit)) continue;
      if (BASH_EVIDENCE_COMMANDS.has(cmdName) && cmd.exit !== 0 && cmd.exit !== 1) {
        errors.push(`command ${cmdName} exited with disallowed status ${cmd.exit} (only 0 or explained 1 allowed)`);
      } else if (!BASH_EVIDENCE_COMMANDS.has(cmdName) && !mustPassCommands.includes(cmdName) && cmd.exit !== 0) {
        errors.push(`unexpected command ${cmdName} exited with ${cmd.exit}`);
      }
    }
  }

  // Summary structure & summary.binaries binding
  const summary = verifyReport.summary;
  if (!isPlainObject(summary)) {
    errors.push('missing verifyReport.summary object');
    return { ok: false, errors, commandByName, canonicalVerifySha256 };
  }

  if (summary.same_binary !== true) {
    errors.push(`verifyReport.summary.same_binary must be true, got ${JSON.stringify(summary.same_binary)}`);
  }

  const requiredAudits = Array.isArray(knownDifferences?.mustPassAudits) && knownDifferences.mustPassAudits.length > 0
    ? knownDifferences.mustPassAudits
    : DEFAULT_REQUIRED_AUDITS;

  if (!isPlainObject(summary.binaries) || Object.keys(summary.binaries).length === 0) {
    errors.push('missing or empty verifyReport.summary.binaries object');
  } else {
    for (const auditName of requiredAudits) {
      if (!Object.prototype.hasOwnProperty.call(summary.binaries, auditName)) {
        errors.push(`verifyReport.summary.binaries missing required entry: ${auditName}`);
      }
    }
    for (const [binKey, binHash] of Object.entries(summary.binaries)) {
      if (!isValidSha256(binHash)) {
        errors.push(`verifyReport.summary.binaries.${binKey} is not a valid 64-hex SHA-256: ${JSON.stringify(binHash)}`);
      } else if (canonicalVerifySha256 && binHash.toLowerCase() !== canonicalVerifySha256) {
        errors.push(`verifyReport.summary.binaries.${binKey} (${binHash.toLowerCase()}) does not match verified binary SHA-256 (${canonicalVerifySha256})`);
      }
    }
  }

  // Audits (trace, link, execs=1, zlib, sqlite, wasmtime, node_api, amaro)
  if (!isPlainObject(summary.audits)) {
    errors.push('missing verifyReport.summary.audits object');
  } else {
    for (const auditName of requiredAudits) {
      const audit = summary.audits[auditName];
      if (!isPlainObject(audit)) {
        errors.push(`missing required audit: ${auditName}`);
        continue;
      }
      if (audit.link !== 'PASS') {
        errors.push(`audit ${auditName}.link must be PASS, got ${JSON.stringify(audit.link)}`);
      }
      if (audit.trace !== 'PASS') {
        errors.push(`audit ${auditName}.trace must be PASS, got ${JSON.stringify(audit.trace)}`);
      }
      if (audit.execs !== 1) {
        errors.push(`audit ${auditName}.execs must be 1, got ${JSON.stringify(audit.execs)}`);
      }
      for (const field of BOOL_AUDIT_FIELDS) {
        if (audit[field] !== true) {
          errors.push(`audit ${auditName}.${field} must be true, got ${JSON.stringify(audit[field])}`);
        }
      }
    }
  }

  // Required suites & integer counts
  const requiredSuites = Array.isArray(knownDifferences?.requiredSuites) && knownDifferences.requiredSuites.length > 0
    ? knownDifferences.requiredSuites
    : DEFAULT_REQUIRED_SUITES;
  if (!isPlainObject(summary.suites) || Object.keys(summary.suites).length === 0) {
    errors.push('missing or empty verifyReport.summary.suites object');
  } else {
    for (const suiteName of requiredSuites) {
      if (!Object.prototype.hasOwnProperty.call(summary.suites, suiteName)) {
        errors.push(`missing required summary.suites entry: ${suiteName}`);
      }
    }
    for (const [suiteName, suiteCounts] of Object.entries(summary.suites)) {
      if (!isPlainObject(suiteCounts)) {
        errors.push(`summary.suites.${suiteName} must be an object`);
        continue;
      }
      let suiteTotal = 0;
      for (const [status, count] of Object.entries(suiteCounts)) {
        if (!isNonNegativeSafeInt(count)) {
          errors.push(`summary.suites.${suiteName}.${status} must be a non-negative integer, got ${JSON.stringify(count)}`);
          continue;
        }
        suiteTotal += count;
      }
      if (suiteTotal === 0) {
        errors.push(`summary.suites.${suiteName} has zero recorded cases`);
      }
      if (requiredSuites.includes(suiteName) && !isPositiveSafeInt(suiteCounts.PASS)) {
        errors.push(`required summary.suites.${suiteName} has no PASS entries`);
      }
    }
  }

  // Totals groups & integer counts
  const mustPassTotalsGroups = Array.isArray(knownDifferences?.mustPassTotalsGroups) && knownDifferences.mustPassTotalsGroups.length > 0
    ? knownDifferences.mustPassTotalsGroups
    : DEFAULT_MUST_PASS_TOTALS_GROUPS;
  const requiredTotalsGroups = Array.isArray(knownDifferences?.requiredTotalsGroups) && knownDifferences.requiredTotalsGroups.length > 0
    ? knownDifferences.requiredTotalsGroups
    : DEFAULT_REQUIRED_TOTALS_GROUPS;
  if (!isPlainObject(summary.totals) || Object.keys(summary.totals).length === 0) {
    errors.push('missing or empty verifyReport.summary.totals object');
  } else {
    for (const [groupName, groupCounts] of Object.entries(summary.totals)) {
      if (!isPlainObject(groupCounts)) {
        errors.push(`summary.totals.${groupName} must be an object`);
        continue;
      }
      for (const [status, count] of Object.entries(groupCounts)) {
        if (!isNonNegativeSafeInt(count)) {
          errors.push(`summary.totals.${groupName}.${status} must be a non-negative integer, got ${JSON.stringify(count)}`);
        }
      }
    }
    for (const groupName of requiredTotalsGroups) {
      const groupCounts = summary.totals[groupName];
      if (!isPlainObject(groupCounts)) {
        errors.push(`missing required totals group: ${groupName}`);
      } else if (!isPositiveSafeInt(groupCounts.PASS)) {
        errors.push(`required totals group ${groupName} has no PASS entries`);
      }
    }
    if (isPlainObject(knownDifferences?.minimumTotalsPass)) {
      for (const [groupName, minimum] of Object.entries(knownDifferences.minimumTotalsPass)) {
        const groupCounts = summary.totals[groupName];
        if (!isPositiveSafeInt(minimum)) {
          errors.push(`invalid minimumTotalsPass floor for ${groupName}: ${JSON.stringify(minimum)}`);
        } else if (!isPlainObject(groupCounts) || !isPositiveSafeInt(groupCounts.PASS)) {
          errors.push(`minimumTotalsPass group ${groupName} has no PASS entries`);
        } else if (groupCounts.PASS < minimum) {
          errors.push(`totals group ${groupName} PASS count ${groupCounts.PASS} is below pinned minimum ${minimum}`);
        }
      }
    }
    for (const groupName of mustPassTotalsGroups) {
      const groupCounts = summary.totals[groupName];
      if (!isPlainObject(groupCounts)) {
        errors.push(`missing required totals group: ${groupName}`);
        continue;
      }
      for (const [status, count] of Object.entries(groupCounts)) {
        if (status !== 'PASS' && isNonNegativeSafeInt(count) && count > 0) {
          errors.push(`must-pass group ${groupName} has non-PASS count ${status}=${count}`);
        }
      }
      if (!isPositiveSafeInt(groupCounts.PASS)) {
        errors.push(`must-pass group ${groupName} has no PASS entries`);
      }
    }
  }

  // Reconcile the complete suite set with aggregate totals so dropping a whole
  // suite (or shrinking its PASS count) cannot hide inside an unrelated known
  // difference. Direct groups must match exactly; zip-interop splits one
  // synthetic case into standalone-policy; every other suite (including
  // semver, whose duplicates land in repeated) feeds standalone/repeated.
  if (isPlainObject(summary.suites) && isPlainObject(summary.totals)) {
    for (const [suiteName, groupName] of Object.entries(DIRECT_SUITE_TOTALS_GROUPS)) {
      if (isPlainObject(summary.suites[suiteName]) && isPlainObject(summary.totals[groupName]) &&
          countsDiffer(summary.suites[suiteName], summary.totals[groupName])) {
        errors.push(`suite/totals mismatch: summary.suites.${suiteName}=${formatCounts(summary.suites[suiteName])} but summary.totals.${groupName}=${formatCounts(summary.totals[groupName])}`);
      }
    }
    if (isPlainObject(summary.suites['zip-interop']) &&
        isPlainObject(summary.totals['zip-interop']) &&
        isPlainObject(summary.totals['standalone-policy'])) {
      const split = new Map();
      addCounts(split, summary.totals['zip-interop']);
      addCounts(split, summary.totals['standalone-policy']);
      if (countsDiffer(summary.suites['zip-interop'], split)) {
        errors.push(`suite/totals mismatch: summary.suites.zip-interop=${formatCounts(summary.suites['zip-interop'])} but zip-interop + standalone-policy=${formatCounts(split)}`);
      }
    }
    const excluded = new Set([...Object.keys(DIRECT_SUITE_TOTALS_GROUPS), 'zip-interop']);
    const remainingSuites = new Map();
    for (const [suiteName, suiteCounts] of Object.entries(summary.suites)) {
      if (!excluded.has(suiteName)) addCounts(remainingSuites, suiteCounts);
    }
    if (isPlainObject(summary.totals.standalone) && isPlainObject(summary.totals.repeated)) {
      const expected = new Map();
      addCounts(expected, summary.totals.standalone);
      addCounts(expected, summary.totals.repeated);
      if (isPlainObject(summary.totals.supplemental)) addCounts(expected, summary.totals.supplemental);
      if (countsDiffer(remainingSuites, expected)) {
        errors.push(`suite/totals mismatch: remaining suites=${formatCounts(remainingSuites)} but standalone + repeated + supplemental=${formatCounts(expected)}`);
      }
    }
    if (isPlainObject(summary.totals.repeated) && isPlainObject(summary.suites.semver)) {
      for (const [status, count] of countMap(summary.totals.repeated)) {
        const semverCount = countMap(summary.suites.semver).get(status) || 0;
        if (count > semverCount) {
          errors.push(`totals.repeated.${status}=${count} exceeds semver suite count ${semverCount}`);
        }
      }
    }
  }

  if (!Array.isArray(summary.exceptions)) {
    errors.push('missing verifyReport.summary.exceptions array');
  }

  return {
    ok: errors.length === 0,
    errors,
    commandByName,
    canonicalVerifySha256,
  };
}

/**
 * Strictly validate a raw make verify report against the case-pinned known-differences registry.
 * Never uses count thresholds (e.g. DIFF <= 6). Rejects any unregistered exception, any
 * suite/total/exception count mismatch in either direction, any abnormal exit/signal/timeout,
 * any missing command/suite/audit/receipt, any binary SHA-256/bytes mismatch across summary.binaries
 * and verifyReport, any non-PASS in must-pass groups, or any unexplained rc=1 exit.
 */
export function evaluateKnownDifferences({
  verifyReport,
  knownDifferences,
  netReport = null,
  expectedBinarySha256 = null,
  expectedBinaryBytes = null,
}) {
  const errors = [];
  const matched = [];
  const unregistered = [];

  if (!knownDifferences || !Array.isArray(knownDifferences.entries)) {
    return {
      ok: false,
      errors: ['missing or invalid knownDifferences registry'],
      matched,
      unregistered,
    };
  }

  const pre = validateVerifyPreconditions({
    verifyReport,
    knownDifferences,
    expectedBinarySha256,
    expectedBinaryBytes,
    mode: 'known-diff',
  });
  errors.push(...pre.errors);

  const summary = isPlainObject(verifyReport?.summary) ? verifyReport.summary : null;
  const exceptions = Array.isArray(summary?.exceptions) ? summary.exceptions : null;
  if (!summary || !exceptions) {
    return { ok: false, errors, matched, unregistered };
  }

  const registryByKey = new Map();
  for (const entry of knownDifferences.entries) {
    registryByKey.set(exceptionKey(entry), entry);
  }

  const exceptionCountsBySuiteStatus = new Map();
  const exceptionCountsByGroupStatus = new Map();
  const seenKeys = new Set();
  let standaloneNonSkipExceptions = 0;
  let officialNonPassExceptions = 0;
  let officialNonSkipExceptions = 0;

  for (let i = 0; i < exceptions.length; i++) {
    const ex = exceptions[i];
    if (
      !isPlainObject(ex) ||
      !isNonEmptyString(ex.group) ||
      !isNonEmptyString(ex.suite) ||
      !isNonEmptyString(ex.name) ||
      !isNonEmptyString(ex.status)
    ) {
      errors.push(`invalid exception entry at index ${i}: ${JSON.stringify(ex)}`);
      continue;
    }
    if (ex.status === 'PASS') {
      errors.push(`invalid PASS entry inside summary.exceptions: ${ex.group}/${ex.suite}/${ex.name}`);
      continue;
    }

    const key = exceptionKey(ex);
    if (seenKeys.has(key)) {
      errors.push(`duplicate exception entry: ${ex.group}/${ex.suite}/${ex.name} (${ex.status})`);
    }
    seenKeys.add(key);

    const suiteStatusKey = `${ex.suite}\u0000${ex.status}`;
    exceptionCountsBySuiteStatus.set(suiteStatusKey, (exceptionCountsBySuiteStatus.get(suiteStatusKey) || 0) + 1);
    const groupStatusKey = `${ex.group}\u0000${ex.status}`;
    exceptionCountsByGroupStatus.set(groupStatusKey, (exceptionCountsByGroupStatus.get(groupStatusKey) || 0) + 1);

    if (ex.group === 'official') {
      officialNonPassExceptions++;
      if (ex.status !== 'SKIP') officialNonSkipExceptions++;
    } else {
      if (ex.status !== 'SKIP') standaloneNonSkipExceptions++;
    }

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
          const netMatches = netReport.cases.filter(c => c?.name === ex.name);
          if (netMatches.length !== 1) {
            errors.push(`net case ${ex.name} expected exactly 1 entry in netReport, got ${netMatches.length}`);
          } else {
            const netCase = netMatches[0];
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

  // Bidirectional cross-check: summary.suites <-> summary.exceptions
  if (isPlainObject(summary.suites)) {
    const suiteKeysSeen = new Set();
    for (const [suiteName, suiteCounts] of Object.entries(summary.suites)) {
      if (!isPlainObject(suiteCounts)) continue;
      for (const [status, count] of Object.entries(suiteCounts)) {
        if (status === 'PASS' || !isNonNegativeSafeInt(count)) continue;
        if (count === 0) continue;
        const suiteStatusKey = `${suiteName}\u0000${status}`;
        suiteKeysSeen.add(suiteStatusKey);
        const recorded = exceptionCountsBySuiteStatus.get(suiteStatusKey) || 0;
        if (recorded !== count) {
          errors.push(`suite count mismatch for ${suiteName}.${status}: suites reports ${count}, exceptions lists ${recorded}`);
        }
      }
    }
    for (const [suiteStatusKey, recorded] of exceptionCountsBySuiteStatus.entries()) {
      if (!suiteKeysSeen.has(suiteStatusKey)) {
        const [suiteName, status] = suiteStatusKey.split('\u0000');
        const actual = isPlainObject(summary.suites[suiteName]) ? (summary.suites[suiteName][status] ?? 0) : 'missing suite';
        errors.push(`exception count mismatch for ${suiteName}.${status}: exceptions lists ${recorded}, suites reports ${JSON.stringify(actual)}`);
      }
    }
  }

  // Bidirectional cross-check: summary.totals <-> summary.exceptions
  if (isPlainObject(summary.totals)) {
    const groupKeysSeen = new Set();
    for (const [groupName, groupCounts] of Object.entries(summary.totals)) {
      if (!isPlainObject(groupCounts)) continue;
      for (const [status, count] of Object.entries(groupCounts)) {
        if (status === 'PASS' || !isNonNegativeSafeInt(count)) continue;
        if (count === 0) continue;
        const groupStatusKey = `${groupName}\u0000${status}`;
        groupKeysSeen.add(groupStatusKey);
        const recorded = exceptionCountsByGroupStatus.get(groupStatusKey) || 0;
        if (recorded !== count) {
          errors.push(`totals count mismatch for ${groupName}.${status}: totals reports ${count}, exceptions lists ${recorded}`);
        }
      }
    }
    for (const [groupStatusKey, recorded] of exceptionCountsByGroupStatus.entries()) {
      if (!groupKeysSeen.has(groupStatusKey)) {
        const [groupName, status] = groupStatusKey.split('\u0000');
        const actual = isPlainObject(summary.totals[groupName]) ? (summary.totals[groupName][status] ?? 0) : 'missing group';
        errors.push(`exception count mismatch for group ${groupName}.${status}: exceptions lists ${recorded}, totals reports ${JSON.stringify(actual)}`);
      }
    }
  }

  // Reconcile per-command rc=1 against explained exceptions (no unexplained failures).
  const standaloneCmd = pre.commandByName.get('standalone');
  const officialCmd = pre.commandByName.get('official');
  if (matched.length === 0) {
    errors.push('known-diff mode cannot accept raw rc=1 with zero matched known differences');
  }
  if (standaloneCmd && standaloneCmd.exit === 1 && standaloneNonSkipExceptions === 0) {
    errors.push('standalone exited 1 without any matching non-SKIP standalone/addon known-difference exceptions');
  }
  if (standaloneCmd && standaloneCmd.exit === 0 && standaloneNonSkipExceptions > 0) {
    errors.push(`standalone exited 0 but exceptions lists ${standaloneNonSkipExceptions} non-SKIP standalone/addon entries`);
  }
  // tests/upstream/run.py returns 1 iff any entry status is not in ('PASS', 'SKIP').
  if (officialCmd && officialCmd.exit === 1 && officialNonSkipExceptions === 0) {
    errors.push('official exited 1 without any matching non-SKIP official known-difference exceptions');
  }
  if (officialCmd && officialCmd.exit === 0 && officialNonSkipExceptions > 0) {
    errors.push(`official exited 0 but exceptions lists ${officialNonSkipExceptions} non-SKIP official entries`);
  }
  // Both commands may legitimately exit 0 while verify.py still returns rc=1:
  // summary.exceptions is non-empty for pinned SKIP-only differences.

  return {
    ok: errors.length === 0 && unregistered.length === 0,
    errors,
    matched,
    unregistered,
  };
}

/**
 * Unified verifyReport evaluator shared by verify-full-suite CI validation and evaluateNodeMbtEvidence.
 */
export function evaluateVerifyReport({
  verifyRc,
  verifyReport,
  knownDifferences = null,
  netReport = null,
  expectedBinarySha256 = null,
  expectedBinaryBytes = null,
  requireStrict = false,
}) {
  if (verifyRc === 0 && verifyReport?.status === 'PASS') {
    const pre = validateVerifyPreconditions({
      verifyReport,
      knownDifferences,
      expectedBinarySha256,
      expectedBinaryBytes,
      mode: 'strict',
    });
    const errors = [...pre.errors];
    const summary = isPlainObject(verifyReport?.summary) ? verifyReport.summary : null;
    if (summary) {
      if (Array.isArray(summary.exceptions) && summary.exceptions.length > 0) {
        errors.push(`strict PASS report must have empty summary.exceptions, got ${summary.exceptions.length}`);
      }
      if (isPlainObject(summary.suites)) {
        for (const [suiteName, counts] of Object.entries(summary.suites)) {
          if (!isPlainObject(counts)) continue;
          for (const [status, count] of Object.entries(counts)) {
            if (status !== 'PASS' && isNonNegativeSafeInt(count) && count > 0) {
              errors.push(`strict PASS report has non-PASS suite count ${suiteName}.${status}=${count}`);
            }
          }
        }
      }
      if (isPlainObject(summary.totals)) {
        for (const [groupName, counts] of Object.entries(summary.totals)) {
          if (!isPlainObject(counts)) continue;
          for (const [status, count] of Object.entries(counts)) {
            if (status !== 'PASS' && isNonNegativeSafeInt(count) && count > 0) {
              errors.push(`strict PASS report has non-PASS totals count ${groupName}.${status}=${count}`);
            }
          }
        }
      }
    }
    return {
      ok: errors.length === 0,
      mode: 'strict',
      errors,
      knownDiffResult: null,
    };
  }

  if (verifyRc === 1 && verifyReport?.status === 'INCOMPLETE' && knownDifferences) {
    if (requireStrict) {
      return {
        ok: false,
        mode: 'strict',
        errors: [`strict mode requires make verify rc=0 and status=PASS (got rc=${JSON.stringify(verifyRc)}, status=${JSON.stringify(verifyReport?.status)})`],
        knownDiffResult: null,
      };
    }
    const knownDiffResult = evaluateKnownDifferences({
      verifyReport,
      knownDifferences,
      netReport,
      expectedBinarySha256,
      expectedBinaryBytes,
    });
    return {
      ok: knownDiffResult.ok,
      mode: 'known-diff',
      errors: knownDiffResult.errors,
      knownDiffResult,
    };
  }

  return {
    ok: false,
    mode: 'invalid',
    errors: [`unexpected make verify result (rc=${JSON.stringify(verifyRc)}, status=${JSON.stringify(verifyReport?.status)})`],
    knownDiffResult: null,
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
  const profile = input.profile === undefined ? REQUIRED_PROFILE : String(input.profile);
  if (profile !== REQUIRED_PROFILE) {
    errors.push(`unsupported profile: expected '${REQUIRED_PROFILE}', got '${profile}'`);
  }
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
  if (hostSummary !== null) {
    if (hostSummary.executable_sha256 === undefined || hostSummary.executable_sha256 === null || hostSummary.executable_sha256 === '') {
      errors.push('missing required hostSummary.executable_sha256');
    } else {
      const lower = String(hostSummary.executable_sha256).toLowerCase();
      if (!SHA256_RE.test(lower)) {
        errors.push(`hostSummary.executable_sha256 is not a valid 64-hex SHA-256: ${hostSummary.executable_sha256}`);
      } else {
        observedHashes.set('hostSummary.executable_sha256', lower);
      }
    }
  }

  const vReportInput = input.verifyReport || null;
  if (vReportInput !== null) {
    if (vReportInput.binary_sha256 === undefined || vReportInput.binary_sha256 === null || vReportInput.binary_sha256 === '') {
      errors.push('missing required verifyReport.binary_sha256');
    } else {
      const lower = String(vReportInput.binary_sha256).toLowerCase();
      if (!SHA256_RE.test(lower)) {
        errors.push(`verifyReport.binary_sha256 is not a valid 64-hex SHA-256: ${vReportInput.binary_sha256}`);
      } else {
        observedHashes.set('verifyReport.binary_sha256', lower);
      }
    }
    if (vReportInput.binary_sha256_after === undefined || vReportInput.binary_sha256_after === null || vReportInput.binary_sha256_after === '') {
      errors.push('missing required verifyReport.binary_sha256_after');
    } else {
      const lower = String(vReportInput.binary_sha256_after).toLowerCase();
      if (!SHA256_RE.test(lower)) {
        errors.push(`verifyReport.binary_sha256_after is not a valid 64-hex SHA-256: ${vReportInput.binary_sha256_after}`);
      } else {
        observedHashes.set('verifyReport.binary_sha256_after', lower);
      }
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
  if (input.postExtractBytes !== undefined) {
    if (!isPositiveSafeInt(input.postExtractBytes) || (buildBytesOk && input.postExtractBytes !== input.binaryBytes)) {
      errors.push(`postExtractBytes mismatch (${JSON.stringify(input.postExtractBytes)} !== ${JSON.stringify(input.binaryBytes)})`);
    }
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

  const hostHashPresent = hostSummary === null || observedHashes.has('hostSummary.executable_sha256');
  const verifyHashesPresent = vReportInput === null || (
    observedHashes.has('verifyReport.binary_sha256') &&
    observedHashes.has('verifyReport.binary_sha256_after')
  );
  const summaryBinariesMismatch =
    isPlainObject(vReportInput?.summary?.binaries) &&
    canonicalSha256 &&
    Object.values(vReportInput.summary.binaries).some(
      h => !isValidSha256(h) || h.toLowerCase() !== canonicalSha256,
    );
  const binaryIdentityOk =
    requiredHashKeys.every(k => observedHashes.has(k)) &&
    hostHashPresent &&
    verifyHashesPresent &&
    distinctHashes.size === 1 &&
    !summaryBinariesMismatch &&
    buildBytesOk &&
    verifyBytesBeforeOk &&
    verifyBytesAfterOk &&
    input.binaryBytes === input.verifyBytesBefore &&
    input.verifyBytesBefore === input.verifyBytesAfter &&
    !errors.some(e => e.startsWith('supplied artifact ') || e.startsWith('postExtractBytes '));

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
      roundtripDetail = 'oracle and node-mbt passed full DSH Desktop Host round-trip (auth, two turns in one session, Zstd persistence, restart restore with ordered history and 0 replays, additional post-restore turn, streaming cancellation, same-session reuse, final restore with 0 replays)';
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
    const r3 = hostSummary?.run3;
    const isRunClean = r =>
      r?.code === 0 && r?.signal === null &&
      r?.diagnostics?.stderrHasAssertionFailure === false &&
      r?.diagnostics?.stderrHasUnhandledError === false;
    const r1Clean = isRunClean(r1);
    const r2Clean = isRunClean(r2);
    const r3Clean = isRunClean(r3);
    if (oracleRc === 0 && nodeMbtRc === 0 && r1Clean && r2Clean && r3Clean && hostValidation.ok && binaryIdentityOk) {
      cleanExitStatus = 'PASS';
      cleanExitDetail = 'all three runs (run1, run2, run3) exited cleanly after shutdown-complete (code=0, signal=null, no assertions)';
    } else {
      cleanExitStatus = 'FAIL';
      cleanExitDetail = `cleanExit failed (run1 code=${r1?.code}/signal=${r1?.signal}, run2 code=${r2?.code}/signal=${r2?.signal}, run3 code=${r3?.code}/signal=${r3?.signal}, binaryIdentityOk=${binaryIdentityOk})`;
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

  // 4. make verify check (shared preconditions across strict PASS and case-pinned known differences)
  let verifyStatus = 'NOT_RUN';
  let verifyDetail = 'make verify was not executed';
  let verifyMode = null;
  let knownDiffResult = null;
  const requireStrict = input.requireStrict === true;
  const verifyExceptionCount = Array.isArray(vReportInput?.summary?.exceptions)
    ? vReportInput.summary.exceptions.length
    : null;
  if (vReportInput || input.verifyRc !== undefined) {
    const verifyEval = evaluateVerifyReport({
      verifyRc: input.verifyRc,
      verifyReport: vReportInput,
      knownDifferences: input.knownDifferences ?? null,
      netReport: input.netReport ?? null,
      expectedBinarySha256: canonicalSha256 || null,
      expectedBinaryBytes: buildBytesOk ? input.binaryBytes : null,
      requireStrict,
    });
    verifyMode = verifyEval.mode;
    knownDiffResult = verifyEval.knownDiffResult;
    if (verifyEval.ok && binaryIdentityOk) {
      verifyStatus = 'PASS';
      if (verifyEval.mode === 'strict') {
        verifyDetail = 'make verify passed with status=PASS, missing=[], clean audits/commands/suites, and identical normal binary SHA-256 and bytes';
      } else {
        verifyDetail = `make verify completed (raw rc=1 preserved) with ${knownDiffResult.matched.length} pinned known differences, 0 unregistered exceptions, clean audits, and identical normal binary SHA-256 and bytes`;
      }
    } else {
      verifyStatus = 'FAIL';
      const prefix = verifyEval.mode === 'known-diff' ? 'known-diff gate' : 'verify gate';
      verifyDetail = `make verify failed ${prefix} (raw rc=${input.verifyRc}, mode=${verifyEval.mode}, binaryIdentityOk=${binaryIdentityOk}): ${verifyEval.errors.join('; ')}`;
      for (const err of verifyEval.errors) {
        errors.push(`${prefix}: ${err}`);
      }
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

  const compatibilityTier = !adoptionAllowed
    ? 'diagnostic-only'
    : (verifyMode === 'strict' && input.verifyRc === 0 ? 'full-compat' : 'adoption-candidate-known-diff');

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
      compatibilityTier,
      binaryIdentityOk,
      ...(verifyMode ? { verifyMode } : {}),
      ...(requireStrict ? { strictModeRequired: true } : {}),
      ...(input.verifyRc !== undefined ? { verifyRawRc: input.verifyRc } : {}),
      ...(verifyExceptionCount !== null ? { verifyExceptionCount } : {}),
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
    compatibilityTier,
    verifyMode,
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
  const strictFlag = args.includes('--strict');
  if (!inputPath || !outPath) {
    console.error('Usage: node integration_evidence.mjs --input <spec.json> --out <integration-evidence.json> [--strict]');
    process.exit(2);
  }
  const spec = JSON.parse(readFileSync(resolve(inputPath), 'utf8'));
  if (strictFlag) {
    spec.requireStrict = true;
  }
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
    spec.postExtractBytes = info.bytes;
    spec.binaryHashes = { ...(spec.binaryHashes || {}), postExtract: info.sha256 };
  }
  const result = evaluateNodeMbtEvidence(spec);
  writeFileSync(resolve(outPath), `${JSON.stringify(result.document, null, 2)}\n`);
  console.log(JSON.stringify({
    adoptionAllowed: result.adoptionAllowed,
    classification: result.classification,
    compatibilityTier: result.compatibilityTier,
    verifyMode: result.verifyMode,
    errors: result.errors,
    out: basename(outPath),
  }, null, 2));
}
