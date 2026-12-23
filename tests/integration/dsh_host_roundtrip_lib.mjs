// Pure validation, redaction, and safe output-summarization helpers for DSH Desktop Host round-trip tests.
// Matches pinned DeepSeek Harness 5cbf6b8d:
// - apps/desktop/src/host-process.ts#L88-L140 (isOwnedHostUrl, isDesktopHostEvent)
// - apps/desktop/src/parent-authentication.ts#L15-L38 (dsh-desktop-session cookie)

export const DESKTOP_AUTH_COOKIE = 'dsh-desktop-session';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'authorization',
  'x-dsh-auth-token',
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'content-type',
]);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isLoopbackHttpUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname === '127.0.0.1' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.pathname === '/' &&
      parsed.search === '' &&
      parsed.hash === '' &&
      Number(parsed.port) > 0
    );
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Matches apps/desktop/src/host-process.ts#L108-L126 (5cbf6b8d):
 * - session === null is valid
 * - origin: non-empty string, valid URL with url.origin === origin, no user/pass,
 *   https: or loopback http: (localhost, 127.0.0.1, [::1])
 * - token: non-empty string
 * - userId: must be present, either null or non-empty string
 * - embeddedPageDist (optional): string
 * - requestHeaders (optional): plain object of lowercase header names -> CRLF-free strings,
 *   excluding forbidden transport/auth headers
 */
export function validatePlatformSessionPayload(session) {
  if (session === null) return true;
  if (!isPlainObject(session)) return false;
  if (!('origin' in session) || !('token' in session)) return false;
  if (typeof session.origin !== 'string' || typeof session.token !== 'string' || session.token.length === 0) {
    return false;
  }
  if (
    !('userId' in session) ||
    (session.userId !== null && (typeof session.userId !== 'string' || session.userId.length === 0))
  ) {
    return false;
  }
  if ('embeddedPageDist' in session && typeof session.embeddedPageDist !== 'string') {
    return false;
  }
  if ('requestHeaders' in session) {
    if (!isPlainObject(session.requestHeaders)) return false;
    for (const [name, value] of Object.entries(session.requestHeaders)) {
      if (
        typeof value !== 'string' ||
        name !== name.toLowerCase() ||
        /[\r\n]/.test(value) ||
        FORBIDDEN_REQUEST_HEADERS.has(name)
      ) {
        return false;
      }
    }
  }
  try {
    const url = new URL(session.origin);
    return (
      url.origin === session.origin &&
      !url.username &&
      !url.password &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)))
    );
  } catch {
    return false;
  }
}

/**
 * Validate a single IPC message from the DSH Desktop Host against
 * apps/desktop/src/host-process.ts#L98-L140 (isDesktopHostEvent).
 * Returns a sanitized summary object (never carrying raw tokens or secrets).
 */
export function validateDesktopHostEvent(msg) {
  if (!isPlainObject(msg) || typeof msg.type !== 'string') {
    return { ok: false, type: 'invalid', reason: 'message must be an object with string type' };
  }
  switch (msg.type) {
    case 'starting':
      if (!isUuid(msg.runId)) {
        return { ok: false, type: 'starting', reason: 'starting.runId must be a UUID' };
      }
      return { ok: true, type: 'starting', lifecycle: true, runId: msg.runId };
    case 'ready':
      if (!isLoopbackHttpUrl(msg.url)) {
        return { ok: false, type: 'ready', reason: 'ready.url must be a loopback http://127.0.0.1:<port>/ URL' };
      }
      return { ok: true, type: 'ready', lifecycle: true, url: msg.url };
    case 'shutdown-complete':
      return { ok: true, type: 'shutdown-complete', lifecycle: true };
    case 'platform-session':
      if (!validatePlatformSessionPayload(msg.session)) {
        return { ok: false, type: 'platform-session', reason: 'invalid platform-session payload' };
      }
      return {
        ok: true,
        type: 'platform-session',
        lifecycle: false,
        hasSession: msg.session !== null,
      };
    case 'fatal':
      if (typeof msg.message !== 'string' || msg.message.length === 0) {
        return { ok: false, type: 'fatal', reason: 'fatal.message must be a non-empty string' };
      }
      return { ok: true, type: 'fatal', lifecycle: true, message: redactSecrets(msg.message, []) };
    case 'update-tasks':
    case 'file-drag-resource':
    case 'quit-inspection':
      return { ok: true, type: msg.type, lifecycle: false };
    default:
      return { ok: false, type: msg.type, reason: `unknown DesktopHostEvent type: ${msg.type}` };
  }
}

const SENSITIVE_LINE_RE = /https?:\/\/|token=|secret=|cookie|dsh-desktop-session|bearer\s+/i;
const NM_LEAK_GC_RE = /^(?:nm-leak:|\[nm-leak\])\s+gc_type=(\d+)\s+ref=(-?\d+)/;
const NM_LEAK_OBJ_RE = /^(?:nm-leak:|\[nm-leak\])\s+obj\s+class=(\d+)\s+\(([^)]+)\)\s+ref=(-?\d+)/;
const NM_LEAK_SUMMARY_RE = /^(?:nm-leak:|\[nm-leak\])\s+summary\s+total=(\d+)\s+truncated=(\d+)/;
const NM_RELINK_RE = /^nm-relink:\s+mod_id=(\d+)\s+idx=(-?\d+)\s+old_id=(\d+)\s+old_origin=(\d+)\s+new_id=(\d+)\s+new_origin=(\d+)$/;
const UV_LOOP_CLOSE_RE = /^node-mbt:\s+uv_loop_close\s+returned\s+(-?\d+)(?:\s+\(([^)]+)\))?/;
const MAX_DIAGNOSTIC_SAMPLES = 20;

// Only confirmed unhandled-failure markers are fatal here. A bare `ERR_*`
// token or an application-logged `Error:` with a stack is ambiguous and can
// be legitimate output, so it is not treated as proof of an unhandled error.
const CONFIRMED_UNHANDLED_LINE_RE = new RegExp([
  // Typed uncaught errors; case-sensitive so aggregate logs such as
  // "Uncaught exception: 0" are not mistaken for runtime failures. A
  // formatted coded error can carry an [ERR_*] tag before the colon.
  '^Uncaught\\s+(?:\\(in promise\\)\\s+)?(?:[A-Z][A-Za-z0-9_$]*)?(?:Error|Exception)\\b(?:\\s+\\[[A-Z0-9_]+\\])?\\s*:',
  // Exact native fallback in native/host.c when the thrown value cannot be stringified.
  '^Uncaught JavaScript exception$',
  // Runtime warning/error names, optionally carrying a code tag.
  '^Unhandled(?:PromiseRejection(?:Warning)?|Rejection|Error)\\b(?:\\s+\\[[A-Z0-9_]+\\])?\\s*:',
  // Generic "Unhandled rejection:" is only confirmed when its payload is
  // error-shaped; aggregate counters such as "Unhandled rejection: 0" remain benign.
  '^Unhandled\\s+rejection\\s*:\\s*(?:[A-Za-z_$][\\w$]*)?(?:Error|Exception)\\b',
].join('|'));
const CONFIRMED_UNHANDLED_INTERNAL_RE =
  /^(?:node:internal\/process\/promises:\d+|triggerUncaughtException\b)/;
const CONFIRMED_UNHANDLED_ERROR_EVENT_RE = /^throw er;\s*\/\/\s*Unhandled ['"]error['"] event$/;
const STRUCTURED_DIAGNOSTIC_RE = /^(?:nm-leak:|\[nm-leak\]|nm-relink:|node-mbt:\s+uv_loop_close\b)/;

export function classifyUnhandledRuntimeFailure(stderrText) {
  const text = typeof stderrText === 'string' ? stderrText : '';
  return text.split(/\r?\n/).some(rawLine => {
    const trimmed = rawLine.trim();
    if (!trimmed) return false;
    // node.mbt's emitWarning prefixes warnings with `(node:<pid>) `, and
    // Node may add a `[CODE] ` tag. Match the semantic marker after those
    // runtime prefixes so actual warning output is classified too.
    const line = trimmed
      .replace(/^\(node:\d+\)\s+/, '')
      .replace(/^\[(?:ERR_[A-Z0-9_]+|DEP\d+)\]\s+/, '');
    if (!line) return false;
    return CONFIRMED_UNHANDLED_LINE_RE.test(line) ||
      CONFIRMED_UNHANDLED_INTERNAL_RE.test(line) ||
      CONFIRMED_UNHANDLED_ERROR_EVENT_RE.test(line);
  });
}

/**
 * Summarize child stdout/stderr into safe structured diagnostic fields only.
 * Never embeds raw child stdout/stderr text, heap addresses, or arbitrary strings
 * so self-generated Host tokens (such as ephemeral Web URL query tokens) cannot leak
 * into CI logs or artifacts.
 */
export function summarizeChildOutput(stdoutText, stderrText) {
  const out = typeof stdoutText === 'string' ? stdoutText : '';
  const err = typeof stderrText === 'string' ? stderrText : '';
  const countLines = text => (text.length === 0 ? 0 : text.split(/\r?\n/).filter(Boolean).length);
  const allLines = `${out}\n${err}`.split(/\r?\n/);

  const quickjsLeaks = [];
  let quickjsLeakTotal = 0;
  let quickjsLeakSummaryCount = 0;
  let quickjsLeakTruncated = false;
  const quickjsRelinks = [];
  let quickjsRelinkCount = 0;
  let quickjsRelinkTruncated = false;
  let uvLoopCloseObserved = false;
  let uvLoopCloseEventCount = 0;
  let uvLoopCloseSuccessCount = 0;
  let uvLoopCloseFailureCount = 0;
  let uvLoopCloseFailureTruncated = false;
  const uvLoopCloseFailures = [];
  let uvLoopCloseLast = null;
  const stderrAssertionLines = [];
  let assertionLinesTruncated = false;
  let malformedStructuredDiagnosticLines = 0;

  for (const rawLine of allLines) {
    const line = rawLine.trim();
    if (!line) continue;

    const gcMatch = NM_LEAK_GC_RE.exec(line);
    if (gcMatch) {
      if (quickjsLeaks.length < 40) {
        quickjsLeaks.push({
          kind: 'gc_type',
          gcType: Number(gcMatch[1]),
          refCount: Number(gcMatch[2]),
        });
      } else {
        quickjsLeakTruncated = true;
      }
      if (stderrAssertionLines.length < 40) stderrAssertionLines.push(line.slice(0, 200));
      else assertionLinesTruncated = true;
      continue;
    }

    const objMatch = NM_LEAK_OBJ_RE.exec(line);
    if (objMatch) {
      if (quickjsLeaks.length < 40) {
        quickjsLeaks.push({
          kind: 'object',
          classId: Number(objMatch[1]),
          className: objMatch[2].slice(0, 64),
          refCount: Number(objMatch[3]),
        });
      } else {
        quickjsLeakTruncated = true;
      }
      if (stderrAssertionLines.length < 40) stderrAssertionLines.push(line.slice(0, 200));
      else assertionLinesTruncated = true;
      continue;
    }

    const sumMatch = NM_LEAK_SUMMARY_RE.exec(line);
    if (sumMatch) {
      quickjsLeakSummaryCount += 1;
      quickjsLeakTotal += Number(sumMatch[1]);
      if (Number(sumMatch[2]) !== 0) quickjsLeakTruncated = true;
      if (stderrAssertionLines.length < 40) stderrAssertionLines.push(line.slice(0, 200));
      else assertionLinesTruncated = true;
      continue;
    }

    const relinkMatch = NM_RELINK_RE.exec(line);
    if (relinkMatch) {
      quickjsRelinkCount += 1;
      if (quickjsRelinks.length < 40) {
        quickjsRelinks.push({
          modId: Number(relinkMatch[1]),
          idx: Number(relinkMatch[2]),
          oldId: Number(relinkMatch[3]),
          oldOrigin: Number(relinkMatch[4]),
          newId: Number(relinkMatch[5]),
          newOrigin: Number(relinkMatch[6]),
        });
      } else {
        quickjsRelinkTruncated = true;
      }
      continue;
    }

    const uvMatch = UV_LOOP_CLOSE_RE.exec(line);
    if (uvMatch) {
      const rc = Number(uvMatch[1]);
      uvLoopCloseObserved = true;
      uvLoopCloseEventCount += 1;
      const event = {
        rc,
        error: rc === 0 ? null : (uvMatch[2] || 'unknown').slice(0, 80),
      };
      uvLoopCloseLast = event;
      if (rc === 0) {
        uvLoopCloseSuccessCount += 1;
      } else {
        uvLoopCloseFailureCount += 1;
        if (uvLoopCloseFailures.length < MAX_DIAGNOSTIC_SAMPLES) uvLoopCloseFailures.push(event);
        else uvLoopCloseFailureTruncated = true;
      }
      if (stderrAssertionLines.length < 40) stderrAssertionLines.push(line.slice(0, 200));
      else assertionLinesTruncated = true;
      continue;
    }

    if (SENSITIVE_LINE_RE.test(line)) {
      // Valid structured diagnostics above use fixed fields and are safe to
      // aggregate. A malformed structured line is still counted, but its raw
      // text is never retained when it looks like it may contain a secret.
      if (STRUCTURED_DIAGNOSTIC_RE.test(line)) malformedStructuredDiagnosticLines += 1;
      continue;
    }

    if (STRUCTURED_DIAGNOSTIC_RE.test(line)) {
      malformedStructuredDiagnosticLines += 1;
      if (stderrAssertionLines.length < 40) stderrAssertionLines.push(line.slice(0, 200));
      else assertionLinesTruncated = true;
      continue;
    }

    if (
      /Assertion\s+`.*'\s+failed|JS_FreeRuntime|^(?:nm-leak:|\[nm-leak\])|Object leaks:|Atom leaks:|String leaks:/i.test(
        line,
      )
    ) {
      if (stderrAssertionLines.length < 40) stderrAssertionLines.push(line.slice(0, 200));
      else assertionLinesTruncated = true;
    }
  }

  return {
    stdoutBytes: Buffer.byteLength(out, 'utf8'),
    stdoutLines: countLines(out),
    stderrBytes: Buffer.byteLength(err, 'utf8'),
    stderrLines: countLines(err),
    stderrHasAssertionFailure: /Assertion\s+`.*'\s+failed|SIGABRT|Aborted/i.test(err),
    stderrHasUnhandledError: classifyUnhandledRuntimeFailure(err),
    ...(quickjsLeaks.length > 0 || quickjsLeakSummaryCount > 0
      ? {
          quickjsLeaks: {
            observed: true,
            count: Math.max(quickjsLeakTotal, quickjsLeaks.length),
            truncated: quickjsLeakTruncated,
            entries: quickjsLeaks,
          },
        }
      : {}),
    ...(quickjsRelinkCount > 0
      ? {
          quickjsRelinks: {
            observed: true,
            count: quickjsRelinkCount,
            truncated: quickjsRelinkTruncated,
            entries: quickjsRelinks,
          },
        }
      : {}),
    ...(uvLoopCloseObserved
      ? {
          uvLoopClose: {
            observed: true,
            // Preserve the first failure for rc/error compatibility even when a
            // later teardown event reports success. Full counts/samples remain
            // available for diagnostics and bounded-memory verification.
            rc: uvLoopCloseFailureCount > 0 ? uvLoopCloseFailures[0].rc : 0,
            error: uvLoopCloseFailureCount > 0 ? uvLoopCloseFailures[0].error : null,
            eventCount: uvLoopCloseEventCount,
            successCount: uvLoopCloseSuccessCount,
            failureCount: uvLoopCloseFailureCount,
            failures: uvLoopCloseFailures,
            truncated: uvLoopCloseFailureTruncated,
            lastRc: uvLoopCloseLast?.rc ?? 0,
            lastError: uvLoopCloseLast?.error ?? null,
          },
        }
      : {}),
    ...(malformedStructuredDiagnosticLines > 0 ? { malformedStructuredDiagnosticLines } : {}),
    ...(stderrAssertionLines.length > 0 ? { stderrAssertionLines } : {}),
    ...(assertionLinesTruncated ? { stderrAssertionLinesTruncated: true } : {}),
  };
}

/**
 * Validate Host lifecycle IPC events, separating asynchronous notifications
 * (such as platform-session) from the strict starting -> ready -> shutdown-complete
 * lifecycle sequence. Rejects fatal, malformed, unknown, duplicate, or out-of-order events.
 */
export function validateHostLifecycle(events, code, signal) {
  const errors = [];
  if (signal !== null) {
    errors.push(`signal must be explicitly null, got ${signal}`);
  }
  if (code !== 0) {
    errors.push(`non-zero exit code: ${code}`);
  }
  if (!Array.isArray(events) || events.length === 0) {
    errors.push('no IPC events recorded');
    return { ok: false, errors, lifecycleTypes: [], notificationTypes: [] };
  }

  const lifecycleTypes = [];
  const notificationTypes = [];
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!isPlainObject(ev) || ev.ok !== true) {
      errors.push(`invalid IPC event at index ${i}: ${ev?.reason || JSON.stringify(ev)}`);
      continue;
    }
    if (ev.type === 'fatal') {
      errors.push(`host emitted fatal IPC event: ${ev.message || '<empty>'}`);
      lifecycleTypes.push('fatal');
      continue;
    }
    if (ev.lifecycle) {
      lifecycleTypes.push(ev.type);
    } else {
      notificationTypes.push(ev.type);
    }
  }

  const expected = ['starting', 'ready', 'shutdown-complete'];
  if (
    lifecycleTypes.length !== expected.length ||
    lifecycleTypes.some((t, idx) => t !== expected[idx])
  ) {
    errors.push(
      `unexpected lifecycle sequence: got [${lifecycleTypes.join(', ')}], expected [${expected.join(', ')}]`,
    );
  }
  if (events[0]?.type !== 'starting') {
    errors.push(`first IPC event must be starting, got ${events[0]?.type}`);
  }

  return { ok: errors.length === 0, errors, lifecycleTypes, notificationTypes };
}

/**
 * Classify an incoming mock LLM provider request as either the intended
 * conversation turn (contains promptNonce and is not a title-generation call)
 * or an auxiliary request (e.g. session title generation).
 */
export function classifyMockRequest(bodyText, promptNonce) {
  const text = typeof bodyText === 'string' ? bodyText : '';
  const lower = text.toLowerCase();
  const looksLikeTitleGen =
    lower.includes('generate a concise title') ||
    lower.includes('generate a short title') ||
    lower.includes('conversation title') ||
    lower.includes('session title') ||
    lower.includes('summarize this conversation into a title') ||
    lower.includes('title for this conversation');
  const hasNonce = typeof promptNonce === 'string' && promptNonce.length > 0 && text.includes(promptNonce);
  if (hasNonce && !looksLikeTitleGen) {
    return 'conversation';
  }
  if (looksLikeTitleGen) {
    return 'title';
  }
  return 'auxiliary';
}

export function validateAuthProbes(auth, label) {
  const errors = [];
  if (!isPlainObject(auth)) {
    return [`${label}: missing auth probe results`];
  }
  if (auth.unauthenticated?.status !== 401) {
    errors.push(`${label}: unauthenticated GET / must return 401, got ${auth.unauthenticated?.status}`);
  }
  if (auth.wrongCookie?.status !== 401) {
    errors.push(`${label}: wrong-cookie GET / must return 401, got ${auth.wrongCookie?.status}`);
  }
  if (auth.unauthenticatedApi?.status !== 401) {
    errors.push(`${label}: unauthenticated /api call must return 401, got ${auth.unauthenticatedApi?.status}`);
  }
  if (auth.authenticated?.status !== 200) {
    errors.push(`${label}: authenticated GET / must return 200, got ${auth.authenticated?.status}`);
  }
  if (!(typeof auth.authenticated?.bytes === 'number' && auth.authenticated.bytes > 0)) {
    errors.push(`${label}: authenticated GET / returned empty body`);
  }
  return errors;
}

function validateCountObject(obj, label, errors) {
  if (!isPlainObject(obj)) {
    errors.push(`missing ${label}`);
    return false;
  }
  let valid = true;
  for (const field of ['totalRequests', 'conversationRequests', 'titleRequests']) {
    if (!isNonNegativeSafeInt(obj[field])) {
      errors.push(`${label}.${field} must be a non-negative safe integer, got ${JSON.stringify(obj[field])}`);
      valid = false;
    }
  }
  if (valid && obj.totalRequests !== obj.conversationRequests + obj.titleRequests) {
    errors.push(
      `${label}: totalRequests (${obj.totalRequests}) !== conversationRequests + titleRequests (${obj.conversationRequests + obj.titleRequests})`,
    );
    valid = false;
  }
  return valid;
}

function validateDiagnostics(diagnostics, key, errors) {
  if (!isPlainObject(diagnostics)) {
    errors.push(`${key}: missing or invalid diagnostics object`);
    return;
  }
  for (const field of ['stdoutBytes', 'stdoutLines', 'stderrBytes', 'stderrLines']) {
    if (!isNonNegativeSafeInt(diagnostics[field])) {
      errors.push(`${key}: diagnostics.${field} must be a non-negative safe integer, got ${JSON.stringify(diagnostics[field])}`);
    }
  }
  for (const field of ['stderrHasAssertionFailure', 'stderrHasUnhandledError']) {
    if (typeof diagnostics[field] !== 'boolean') {
      errors.push(`${key}: diagnostics.${field} must be a boolean, got ${JSON.stringify(diagnostics[field])}`);
    }
  }
  if (diagnostics.stderrHasAssertionFailure === true) {
    errors.push(`${key}: assertion failure recorded in diagnostics`);
  }
  if (diagnostics.stderrHasUnhandledError === true) {
    errors.push(`${key}: unhandled runtime failure recorded in diagnostics`);
  }
  if ('stderrAssertionLines' in diagnostics) {
    if (!Array.isArray(diagnostics.stderrAssertionLines)) {
      errors.push(`${key}: diagnostics.stderrAssertionLines must be an array`);
    } else if (!diagnostics.stderrAssertionLines.every(line => typeof line === 'string')) {
      errors.push(`${key}: diagnostics.stderrAssertionLines entries must be strings`);
    }
  }
  if ('stderrAssertionLinesTruncated' in diagnostics &&
      typeof diagnostics.stderrAssertionLinesTruncated !== 'boolean') {
    errors.push(`${key}: diagnostics.stderrAssertionLinesTruncated must be a boolean`);
  }
  if ('malformedStructuredDiagnosticLines' in diagnostics) {
    if (!isNonNegativeSafeInt(diagnostics.malformedStructuredDiagnosticLines)) {
      errors.push(`${key}: diagnostics.malformedStructuredDiagnosticLines must be a non-negative safe integer`);
    } else if (diagnostics.malformedStructuredDiagnosticLines > 0) {
      errors.push(`${key}: malformed structured diagnostic lines recorded (${diagnostics.malformedStructuredDiagnosticLines})`);
    }
  }
  if ('quickjsLeaks' in diagnostics) {
    const leaks = diagnostics.quickjsLeaks;
    const validEntries = isPlainObject(leaks) && Array.isArray(leaks.entries) && leaks.entries.every(entry => {
      if (!isPlainObject(entry) || !Number.isSafeInteger(entry.refCount)) return false;
      if (entry.kind === 'gc_type') return Number.isSafeInteger(entry.gcType);
      if (entry.kind === 'object') {
        return Number.isSafeInteger(entry.classId) && typeof entry.className === 'string';
      }
      return false;
    });
    if (!isPlainObject(leaks) || leaks.observed !== true ||
        !isNonNegativeSafeInt(leaks.count) || typeof leaks.truncated !== 'boolean' ||
        !Array.isArray(leaks.entries) || !validEntries) {
      errors.push(`${key}: diagnostics.quickjsLeaks has invalid shape`);
    } else {
      if (leaks.count < leaks.entries.length) {
        errors.push(`${key}: diagnostics.quickjsLeaks count is smaller than its retained entries`);
      }
      if (leaks.count === 0 && (leaks.entries.length > 0 || leaks.truncated === true)) {
        errors.push(`${key}: diagnostics.quickjsLeaks cannot prove zero leaks with retained/truncated data`);
      }
      if (leaks.count > 0) {
        errors.push(`${key}: QuickJS leaks recorded in diagnostics (count=${leaks.count})`);
      }
    }
  }
  if ('quickjsRelinks' in diagnostics) {
    const relinks = diagnostics.quickjsRelinks;
    const validEntries = isPlainObject(relinks) && Array.isArray(relinks.entries) && relinks.entries.every(entry =>
      isPlainObject(entry) &&
      ['modId', 'idx', 'oldId', 'oldOrigin', 'newId', 'newOrigin'].every(field => Number.isSafeInteger(entry[field])));
    if (!isPlainObject(relinks) || relinks.observed !== true ||
        !isNonNegativeSafeInt(relinks.count) || typeof relinks.truncated !== 'boolean' ||
        !Array.isArray(relinks.entries) || !validEntries) {
      errors.push(`${key}: diagnostics.quickjsRelinks has invalid shape`);
    } else {
      if (relinks.count < relinks.entries.length) {
        errors.push(`${key}: diagnostics.quickjsRelinks count is smaller than its retained entries`);
      }
      if (relinks.count === 0 && (relinks.entries.length > 0 || relinks.truncated === true)) {
        errors.push(`${key}: diagnostics.quickjsRelinks cannot be truncated/retained with count 0`);
      }
    }
  }
  if ('uvLoopClose' in diagnostics) {
    const uv = diagnostics.uvLoopClose;
    const validShape = isPlainObject(uv) && uv.observed === true &&
      Number.isSafeInteger(uv.rc) &&
      (uv.error === null || typeof uv.error === 'string') &&
      isNonNegativeSafeInt(uv.eventCount) && isNonNegativeSafeInt(uv.successCount) &&
      isNonNegativeSafeInt(uv.failureCount) && Array.isArray(uv.failures) &&
      typeof uv.truncated === 'boolean' && Number.isSafeInteger(uv.lastRc) &&
      (uv.lastError === null || typeof uv.lastError === 'string');
    if (!validShape) {
      errors.push(`${key}: diagnostics.uvLoopClose has invalid shape`);
    } else {
      if (uv.eventCount === 0) {
        errors.push(`${key}: diagnostics.uvLoopClose observed with zero events`);
      }
      if (uv.eventCount !== uv.successCount + uv.failureCount) {
        errors.push(`${key}: diagnostics.uvLoopClose event counts are inconsistent`);
      }
      let samplesValid = true;
      for (let i = 0; i < uv.failures.length; i += 1) {
        if (!Object.hasOwn(uv.failures, i)) {
          samplesValid = false;
          break;
        }
        const entry = uv.failures[i];
        if (!isPlainObject(entry) || !Number.isSafeInteger(entry.rc) ||
            !(entry.error === null || typeof entry.error === 'string')) {
          samplesValid = false;
          break;
        }
      }
      if (!samplesValid) {
        errors.push(`${key}: diagnostics.uvLoopClose.failures has invalid entries`);
      }
      const expectedSamples = Math.min(uv.failureCount, MAX_DIAGNOSTIC_SAMPLES);
      if (uv.failures.length !== expectedSamples) {
        errors.push(`${key}: diagnostics.uvLoopClose retained ${uv.failures.length} failure samples, expected ${expectedSamples}`);
      }
      if (uv.truncated !== (uv.failureCount > MAX_DIAGNOSTIC_SAMPLES)) {
        errors.push(`${key}: diagnostics.uvLoopClose truncated flag is inconsistent with failureCount`);
      }
      if (uv.failureCount === 0) {
        if (uv.rc !== 0 || uv.error !== null || uv.failures.length !== 0 ||
            uv.lastRc !== 0 || uv.lastError !== null) {
          errors.push(`${key}: diagnostics.uvLoopClose reports success with failure state`);
        }
      } else {
        if (uv.rc === 0 || typeof uv.error !== 'string' || uv.failures.length === 0) {
          errors.push(`${key}: diagnostics.uvLoopClose reports failures without a first failure`);
        }
        if (samplesValid && uv.failures.some(entry => entry.rc === 0 || typeof entry.error !== 'string')) {
          errors.push(`${key}: diagnostics.uvLoopClose failure samples must be non-zero with error strings`);
        }
        if (samplesValid && uv.failures.length > 0 &&
            (uv.rc !== uv.failures[0].rc || uv.error !== uv.failures[0].error)) {
          errors.push(`${key}: diagnostics.uvLoopClose first failure is inconsistent with samples`);
        }
      }
      if ((uv.lastRc === 0 && uv.lastError !== null) || (uv.lastRc !== 0 && typeof uv.lastError !== 'string')) {
        errors.push(`${key}: diagnostics.uvLoopClose last event is inconsistent`);
      }
      if (uv.rc !== 0 || uv.failureCount > 0 ||
          (samplesValid && uv.failures.some(entry => entry.rc !== 0))) {
        errors.push(`${key}: uv_loop_close returned non-zero (${uv.rc})`);
      }
    }
  }
}

/**
 * Full Section 3 / R3 acceptance validation for a DSH Desktop Host round-trip summary.
 * Rejects Run 50625845119-style false passes, missing/unverified Zstd persistence,
 * post-restart replay (conversation or total requests), final mockSummary mismatch,
 * IPC errors, workError, assertion/leak/uv_loop_close diagnostics, non-integer or
 * negative counts, 3-point count drift, raw stdout/stderr dumps, or secret leakage.
 */
export function validateRoundtripSummary(summary, secrets = []) {
  const errors = [];
  if (!isPlainObject(summary)) {
    return { ok: false, errors: ['summary must be an object'] };
  }

  for (const key of ['run1', 'run2']) {
    const run = summary[key];
    if (!isPlainObject(run)) {
      errors.push(`missing ${key}`);
      continue;
    }
    if ('stdout' in run || 'stderr' in run) {
      errors.push(`${key}: raw stdout/stderr must not be included in summary`);
    }
    if ('workError' in run && run.workError !== null) {
      errors.push(`${key}: workError must be null, got ${redactSecrets(run.workError, secrets)}`);
    }
    validateDiagnostics(run.diagnostics, key, errors);
    const lc = validateHostLifecycle(run.events, run.code, run.signal);
    for (const err of lc.errors) errors.push(`${key}: ${err}`);
    for (const err of validateAuthProbes(run.auth, key)) errors.push(err);
  }

  const conv = summary.run1?.conversation;
  let convCountsValid = false;
  if (!isPlainObject(conv)) {
    errors.push('run1: missing conversation result');
  } else {
    if (typeof conv.workspaceId !== 'string' || conv.workspaceId.length === 0) {
      errors.push('run1: missing workspaceId');
    }
    if (typeof conv.sessionId !== 'string' || conv.sessionId.length === 0) {
      errors.push('run1: missing sessionId');
    }
    if (conv.promptAccepted !== true) {
      errors.push('run1: session/prompt was not accepted');
    }
    if (conv.waitReason !== 'idle' || conv.running !== false) {
      errors.push(`run1: session did not reach idle (reason=${conv.waitReason}, running=${conv.running})`);
    }
    if (!isNonNegativeSafeInt(conv.mockConversationRequests) || conv.mockConversationRequests !== 1) {
      errors.push(
        `run1: expected exactly 1 mock conversation request (excluding title-gen), got ${JSON.stringify(conv.mockConversationRequests)}`,
      );
    }
    if ('mockTitleRequests' in conv && !isNonNegativeSafeInt(conv.mockTitleRequests)) {
      errors.push(
        `run1: mockTitleRequests must be a non-negative safe integer, got ${JSON.stringify(conv.mockTitleRequests)}`,
      );
    }
    convCountsValid =
      isNonNegativeSafeInt(conv.mockConversationRequests) &&
      isNonNegativeSafeInt(conv.mockTitleRequests);
    if (conv.userMessagePresent !== true) {
      errors.push('run1: persisted events missing unique user prompt');
    }
    if (conv.assistantHasPartial !== true) {
      errors.push('run1: persisted events missing partial response token');
    }
    if (conv.assistantHasFinal !== true) {
      errors.push('run1: persisted events missing final response token');
    }
  }

  const persist = summary.run1?.persistence;
  if (!isPlainObject(persist) || !(isNonNegativeSafeInt(persist.sessionFilesCount) && persist.sessionFilesCount > 0)) {
    errors.push('run1: no persisted session files found in DSH_HOME');
  } else {
    if (!(isNonNegativeSafeInt(persist.zstdFilesCount) && persist.zstdFilesCount > 0)) {
      errors.push(`run1: expected at least 1 Zstd-compressed persisted file, got ${persist.zstdFilesCount}`);
    }
    if (!(isNonNegativeSafeInt(persist.zstdDecompressedCount) && persist.zstdDecompressedCount > 0)) {
      errors.push(
        `run1: expected at least 1 Zstd file to decompress cleanly, got ${persist.zstdDecompressedCount}`,
      );
    }
    if (persist.zstdContainsPrompt !== true || persist.zstdContainsFinal !== true) {
      errors.push('run1: decompressed Zstd session files missing expected prompt or final response token');
    }
  }

  const restore = summary.run2?.restore;
  if (!isPlainObject(restore)) {
    errors.push('run2: missing restart restore verification');
  } else {
    if (restore.sessionListed !== true) {
      errors.push('run2: sessionId not present in session/list after restart');
    }
    if (!conv?.sessionId || restore.sessionId !== conv.sessionId) {
      errors.push(`run2: restored sessionId mismatch (${restore.sessionId} !== ${conv?.sessionId})`);
    }
    if (restore.userMessagePresent !== true) {
      errors.push('run2: restarted session missing unique user prompt');
    }
    if (restore.assistantHasPartial !== true || restore.assistantHasFinal !== true) {
      errors.push('run2: restarted session missing assistant partial/final response');
    }
    if (restore.newMockConversationRequests !== 0) {
      errors.push(
        `run2: unexpected replay on restart (newMockConversationRequests=${JSON.stringify(restore.newMockConversationRequests)})`,
      );
    }
    if (restore.newMockTotalRequests !== 0) {
      errors.push(
        `run2: unexpected mock requests on restart (newMockTotalRequests=${JSON.stringify(restore.newMockTotalRequests)})`,
      );
    }
  }

  const mockSummary = summary.mockSummary;
  const mockSummaryValid = validateCountObject(mockSummary, 'mockSummary', errors);
  if (isPlainObject(mockSummary) && mockSummary.conversationRequests !== 1) {
    errors.push(
      `mockSummary: expected final conversationRequests === 1, got ${JSON.stringify(mockSummary.conversationRequests)}`,
    );
  }
  if (mockSummaryValid) {
    if ('mockBeforeRestart' in summary && summary.mockBeforeRestart !== undefined) {
      const beforeValid = validateCountObject(summary.mockBeforeRestart, 'mockBeforeRestart', errors);
      if (beforeValid) {
        const before = summary.mockBeforeRestart;
        const deltaTotal = mockSummary.totalRequests - before.totalRequests;
        const deltaConv = mockSummary.conversationRequests - before.conversationRequests;
        const deltaTitle = mockSummary.titleRequests - before.titleRequests;
        if (deltaTotal !== 0 || deltaConv !== 0 || deltaTitle !== 0) {
          errors.push(
            `mockSummary: unexpected requests after restart (deltaTotal=${deltaTotal}, deltaConv=${deltaConv}, deltaTitle=${deltaTitle})`,
          );
        }
        if (convCountsValid) {
          if (
            before.conversationRequests !== conv.mockConversationRequests ||
            before.titleRequests !== conv.mockTitleRequests
          ) {
            errors.push(
              `mockBeforeRestart: mismatch with run1.conversation (before conv=${before.conversationRequests}/title=${before.titleRequests}, run1 conv=${conv.mockConversationRequests}/title=${conv.mockTitleRequests})`,
            );
          }
        }
      }
    } else if (convCountsValid) {
      const run1Total = conv.mockConversationRequests + conv.mockTitleRequests;
      if (
        mockSummary.totalRequests !== run1Total ||
        mockSummary.titleRequests !== conv.mockTitleRequests
      ) {
        errors.push(
          `mockSummary: unexpected requests between restore and shutdown (final total=${mockSummary.totalRequests}/title=${mockSummary.titleRequests}, run1 total=${run1Total}/title=${conv.mockTitleRequests})`,
        );
      }
    }
  }

  const serialized = JSON.stringify(summary);
  if (Array.isArray(secrets) && secrets.length > 0) {
    for (const secret of secrets) {
      if (typeof secret === 'string' && secret.length > 0 && serialized.includes(secret)) {
        errors.push('secret leaked into serialized summary');
      }
    }
  }
  if (/[?&](?:token|secret|auth|key)=[^&"'\s<>]+/i.test(serialized)) {
    errors.push('URL token parameter leaked into serialized summary');
  }

  return { ok: errors.length === 0, errors };
}

export function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length > 0) {
      out = out.replaceAll(s, '<redacted>');
    }
  }
  out = out.replace(/([?&](?:token|secret|auth|key|password|session)=)[^&\s"'<>]+/gi, '$1<redacted>');
  out = out.replace(/(dsh-desktop-session=)[^;\s"'<>]+/gi, '$1<redacted>');
  out = out.replace(/(Bearer\s+)[^\s"'<>]+/gi, '$1<redacted>');
  return out;
}
