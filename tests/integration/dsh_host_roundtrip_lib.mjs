// Pure validation, redaction, and safe output-summarization helpers for DSH Desktop Host round-trip tests.
// Matches pinned DeepSeek Harness 5cbf6b8d:
// - apps/desktop/src/host-process.ts#L88-L140 (isOwnedHostUrl, isDesktopHostEvent)
// - apps/desktop/src/parent-authentication.ts#L15-L38 (dsh-desktop-session cookie)

import { randomUUID } from 'node:crypto';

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
    return { ok: false, errors, lifecycleTypes: [], notificationTypes: [], runId: null };
  }

  const lifecycleTypes = [];
  const notificationTypes = [];
  let runId = null;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!isPlainObject(ev) || ev.ok !== true) {
      const detail = isPlainObject(ev) && ev.reason ? ev.reason : JSON.stringify(ev);
      errors.push(`invalid IPC event at index ${i}: ${detail}`);
      continue;
    }
    if (typeof ev.type !== 'string' || ev.type.length === 0) {
      errors.push(`invalid IPC event at index ${i}: missing string type`);
      continue;
    }
    if (ev.type === 'fatal') {
      errors.push(`host emitted fatal IPC event: ${ev.message || '<empty>'}`);
      lifecycleTypes.push('fatal');
      continue;
    }
    if (ev.type === 'starting') {
      if (ev.lifecycle !== true) {
        errors.push(`invalid starting event at index ${i}: lifecycle must be true`);
        continue;
      }
      if (!isUuid(ev.runId)) {
        errors.push(`invalid starting event at index ${i}: starting.runId must be a UUID`);
        continue;
      }
      if (runId === null) runId = ev.runId;
      lifecycleTypes.push('starting');
      continue;
    }
    if (ev.type === 'ready') {
      if (ev.lifecycle !== true) {
        errors.push(`invalid ready event at index ${i}: lifecycle must be true`);
        continue;
      }
      if (!isLoopbackHttpUrl(ev.url)) {
        errors.push(`invalid ready event at index ${i}: ready.url must be a loopback http://127.0.0.1:<port>/ URL`);
        continue;
      }
      lifecycleTypes.push('ready');
      continue;
    }
    if (ev.type === 'shutdown-complete') {
      if (ev.lifecycle !== true) {
        errors.push(`invalid shutdown-complete event at index ${i}: lifecycle must be true`);
        continue;
      }
      lifecycleTypes.push('shutdown-complete');
      continue;
    }
    if (ev.type === 'platform-session') {
      if (ev.lifecycle !== false) {
        errors.push(`invalid platform-session event at index ${i}: lifecycle must be false`);
        continue;
      }
      const hasRawSession = Object.hasOwn(ev, 'session');
      const hasSummaryFlag = Object.hasOwn(ev, 'hasSession');
      if (hasRawSession) {
        if (!validatePlatformSessionPayload(ev.session)) {
          errors.push(`invalid platform-session event at index ${i}: invalid platform-session payload`);
          continue;
        }
        if (hasSummaryFlag && (typeof ev.hasSession !== 'boolean' || ev.hasSession !== Boolean(ev.session))) {
          errors.push(`invalid platform-session event at index ${i}: inconsistent hasSession with session payload`);
          continue;
        }
      } else if (!hasSummaryFlag || typeof ev.hasSession !== 'boolean') {
        errors.push(`invalid platform-session event at index ${i}: missing boolean hasSession`);
        continue;
      }
      notificationTypes.push('platform-session');
      continue;
    }
    if (ev.type === 'update-tasks' || ev.type === 'file-drag-resource' || ev.type === 'quit-inspection') {
      if (ev.lifecycle !== false) {
        errors.push(`invalid ${ev.type} event at index ${i}: lifecycle must be false`);
        continue;
      }
      notificationTypes.push(ev.type);
      continue;
    }
    errors.push(`invalid IPC event at index ${i}: unknown DesktopHostEvent type: ${ev.type}`);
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
  if (!isPlainObject(events[0]) || events[0].type !== 'starting') {
    const got = isPlainObject(events[0]) ? events[0].type : JSON.stringify(events[0]);
    errors.push(`first IPC event must be starting, got ${got}`);
  }

  return { ok: errors.length === 0, errors, lifecycleTypes, notificationTypes, runId };
}

/**
 * Schema marker for the multi-turn / restart / cancellation round-trip summary.
 * v1 summaries (the original single-turn round-trip) are no longer accepted:
 * the gate requires every operation below to be verified.
 */
export const ROUNDTRIP_SUMMARY_SCHEMA_VERSION = 2;

/** Prompt identities used by the v2 round-trip harness and history extractor. */
export const ROUNDTRIP_PROMPT_IDS = Object.freeze({
  firstTurn: 'turn1',
  secondTurn: 'turn2',
  afterRestore: 'turn3',
  cancelledStream: 'turn4',
  reuseAfterCancel: 'turn5',
});

/**
 * Expected ordered history extracted from `session/events` for each checkpoint.
 * Only durable user prompts, assistant settlements, and turn endings are
 * included; injected runtime-context user messages, inbox splices, request
 * headers, and title events are deliberately ignored.
 */
export const ROUNDTRIP_EXPECTED_HISTORY = Object.freeze({
  afterFirstTurn: Object.freeze([
    'user:turn1',
    'assistant:turn1:complete',
    'turnEnd:1:completed',
  ]),
  afterSecondTurn: Object.freeze([
    'user:turn1',
    'assistant:turn1:complete',
    'turnEnd:1:completed',
    'user:turn2',
    'assistant:turn2:complete',
    'turnEnd:2:completed',
  ]),
  afterRestoreTurn: Object.freeze([
    'user:turn1',
    'assistant:turn1:complete',
    'turnEnd:1:completed',
    'user:turn2',
    'assistant:turn2:complete',
    'turnEnd:2:completed',
    'user:turn3',
    'assistant:turn3:complete',
    'turnEnd:3:completed',
  ]),
  afterCancellation: Object.freeze([
    'user:turn1',
    'assistant:turn1:complete',
    'turnEnd:1:completed',
    'user:turn2',
    'assistant:turn2:complete',
    'turnEnd:2:completed',
    'user:turn3',
    'assistant:turn3:complete',
    'turnEnd:3:completed',
    'user:turn4',
    'assistant:turn4:interrupted',
    'turnEnd:4:aborted:user',
  ]),
  afterReuse: Object.freeze([
    'user:turn1',
    'assistant:turn1:complete',
    'turnEnd:1:completed',
    'user:turn2',
    'assistant:turn2:complete',
    'turnEnd:2:completed',
    'user:turn3',
    'assistant:turn3:complete',
    'turnEnd:3:completed',
    'user:turn4',
    'assistant:turn4:interrupted',
    'turnEnd:4:aborted:user',
    'user:turn5',
    'assistant:turn5:complete',
    'turnEnd:5:completed',
  ]),
});

function looksLikeTitleGeneration(text) {
  const lower = text.toLowerCase();
  return (
    lower.includes('generate a concise title') ||
    lower.includes('generate a short title') ||
    lower.includes('conversation title') ||
    lower.includes('session title') ||
    lower.includes('summarize this conversation into a title') ||
    lower.includes('title for this conversation')
  );
}

/**
 * Classify an incoming mock LLM provider request as either the intended
 * conversation turn (contains promptNonce and is not a title-generation call)
 * or an auxiliary request (e.g. session title generation).
 */
export function classifyMockRequest(bodyText, promptNonce) {
  const text = typeof bodyText === 'string' ? bodyText : '';
  const looksLikeTitleGen = looksLikeTitleGeneration(text);
  const hasNonce = typeof promptNonce === 'string' && promptNonce.length > 0 && text.includes(promptNonce);
  if (hasNonce && !looksLikeTitleGen) {
    return 'conversation';
  }
  if (looksLikeTitleGen) {
    return 'title';
  }
  return 'auxiliary';
}

function contentBlockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(block => (isPlainObject(block) && typeof block.text === 'string' ? block.text : ''))
    .join('\n');
}

function latestUserTextFromRequestBody(text) {
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.messages)) return null;
  for (let i = parsed.messages.length - 1; i >= 0; i -= 1) {
    const message = parsed.messages[i];
    if (!isPlainObject(message) || message.role !== 'user') continue;
    return contentBlockText(message.content);
  }
  return null;
}

/**
 * Identify which known prompt a mock provider request is answering. A later
 * turn replays earlier prompts in the request transcript, so the decision is
 * made from the latest user message, not from "any nonce anywhere in the body".
 */
export function findMockPrompt(bodyText, promptSpecs) {
  const text = typeof bodyText === 'string' ? bodyText : '';
  if (!Array.isArray(promptSpecs) || promptSpecs.length === 0) return null;
  if (looksLikeTitleGeneration(text)) return null;
  const latestUserText = latestUserTextFromRequestBody(text);
  if (latestUserText !== null) {
    for (const spec of promptSpecs) {
      if (typeof spec?.nonce === 'string' && spec.nonce.length > 0 && latestUserText.includes(spec.nonce)) {
        return spec;
      }
    }
    // The latest user message is authoritative. Falling back to an earlier
    // transcript nonce would misclassify a new auxiliary request as the
    // previous conversation turn.
    return null;
  }
  // Fallback for providers/tests that do not send an Anthropic-style message
  // array: prefer the known prompt whose nonce appears last in the body.
  let best = null;
  let bestPos = -1;
  for (const spec of promptSpecs) {
    if (typeof spec?.nonce !== 'string' || spec.nonce.length === 0) continue;
    const pos = text.lastIndexOf(spec.nonce);
    if (pos > bestPos) {
      best = spec;
      bestPos = pos;
    }
  }
  return best;
}

/**
 * Detailed classifier for the multi-turn mock provider. Returns the prompt
 * identity as well as the request kind so each turn can stream its own tokens.
 */
export function classifyMockRequestDetailed(bodyText, promptSpecs) {
  const text = typeof bodyText === 'string' ? bodyText : '';
  if (looksLikeTitleGeneration(text)) return { kind: 'title', promptId: null };
  const spec = findMockPrompt(text, promptSpecs);
  if (spec) return { kind: 'conversation', promptId: spec.id };
  return { kind: 'auxiliary', promptId: null };
}

/**
 * Extract a secret-free, ordered durable history from a `session/events` page.
 * Each prompt spec carries the unique nonces/tokens minted by the harness, so
 * only this run's own user prompts and assistant settlements are labelled.
 */
export function summarizeSessionHistory(eventsPage, promptSpecs) {
  const order = [];
  const records = Array.isArray(eventsPage?.records) ? eventsPage.records : [];
  const specs = Array.isArray(promptSpecs) ? promptSpecs : [];
  const specById = new Map(specs.map(spec => [spec.id, spec]));
  const findSpecByText = text => specs.find(spec =>
    (typeof spec.nonce === 'string' && spec.nonce.length > 0 && text.includes(spec.nonce)) ||
    (typeof spec.partialToken === 'string' && spec.partialToken.length > 0 && text.includes(spec.partialToken)) ||
    (typeof spec.finalToken === 'string' && spec.finalToken.length > 0 && text.includes(spec.finalToken)));
  for (const record of records) {
    const event = record?.event;
    if (!isPlainObject(event) || typeof event.type !== 'string') continue;
    const data = isPlainObject(event.data) ? event.data : {};
    if (event.type === 'user/message') {
      if (data.source?.kind !== 'user') continue;
      const text = contentBlockText(data.content);
      const spec = findSpecByText(text);
      order.push(spec ? `user:${spec.id}` : 'user:unrecognized');
      continue;
    }
    if (event.type === 'assistant/message') {
      const text = contentBlockText(data.message?.content);
      const spec = findSpecByText(text);
      if (!spec) {
        order.push('assistant:unrecognized');
        continue;
      }
      const hasPartial = typeof spec.partialToken === 'string' && text.includes(spec.partialToken);
      const hasFinal = typeof spec.finalToken === 'string' && text.includes(spec.finalToken);
      const interrupted = data.interrupted === true;
      let outcome;
      if (interrupted) outcome = hasPartial && !hasFinal ? 'interrupted' : 'interrupted-unexpected';
      else if (hasPartial && hasFinal) outcome = 'complete';
      else outcome = 'incomplete';
      order.push(`assistant:${spec.id}:${outcome}`);
      continue;
    }
    if (event.type === 'turn/end') {
      const turn = data.turn;
      const kind = data.reason?.kind;
      let label = `turnEnd:${turn}:${kind}`;
      if (kind === 'aborted') {
        const cause = data.reason?.reason?.kind;
        label += `:${cause}`;
        if (!isPlainObject(data.reason?.reason) || typeof cause !== 'string') {
          label = `turnEnd:${turn}:aborted:unrecognized`;
        }
      }
      order.push(label);
    }
  }
  // Keep specById referenced so future extensions can validate assistant turn
  // ownership without changing the public shape.
  void specById;
  return { order };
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

function stringArraysEqual(actual, expected) {
  return Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every((value, index) => value === expected[index]);
}

function validateHistory(history, expected, label, errors) {
  if (!isPlainObject(history) || !Array.isArray(history.order)) {
    errors.push(`${label}: missing ordered history`);
    return;
  }
  if (!history.order.every(entry => typeof entry === 'string')) {
    errors.push(`${label}: history entries must be strings`);
    return;
  }
  if (!stringArraysEqual(history.order, expected)) {
    errors.push(
      `${label}: history order mismatch (got [${history.order.join(', ')}], expected [${expected.join(', ')}])`,
    );
  }
}

function validateAssistantTurn(turn, label, errors) {
  if (!isPlainObject(turn)) {
    errors.push(`${label}: missing turn evidence`);
    return false;
  }
  let ok = true;
  if (turn.promptAccepted !== true) {
    errors.push(`${label}: session/prompt was not accepted`);
    ok = false;
  }
  if (turn.waitReason !== 'idle' || turn.running !== false) {
    errors.push(`${label}: session did not reach idle (reason=${turn.waitReason}, running=${turn.running})`);
    ok = false;
  }
  for (const field of ['userMessagePresent', 'assistantHasPartial', 'assistantHasFinal']) {
    if (turn[field] !== true) {
      errors.push(`${label}: ${field} must be true, got ${JSON.stringify(turn[field])}`);
      ok = false;
    }
  }
  return ok;
}

/**
 * Full acceptance validation for a DSH Desktop Host multi-turn round-trip summary
 * (schemaVersion 2). Besides the original Section 3 / R3 checks (auth, Zstd
 * persistence, zero replay on restore, IPC lifecycle, diagnostics, redaction),
 * it requires verified evidence for:
 * - a second completed turn in the same session (turn 1 -> turn 2, 2 requests);
 * - ordered durable history after restart (both turns, no replay);
 * - an additional user turn after restore (turn 3, cumulative 3 requests);
 * - streaming cancellation of turn 4 (interrupted partial assistant message,
 *   turn/end aborted by user, no final token, cumulative 4 requests);
 * - same-session reuse after cancellation (turn 5 complete, cumulative 5 requests);
 * - a final restart restoring the complete ordered history with zero replay.
 */
export function validateRoundtripSummary(summary, secrets = []) {
  const errors = [];
  if (!isPlainObject(summary)) {
    return { ok: false, errors: ['summary must be an object'] };
  }
  if (summary.schemaVersion !== ROUNDTRIP_SUMMARY_SCHEMA_VERSION) {
    return {
      ok: false,
      errors: [
        `summary.schemaVersion must be ${ROUNDTRIP_SUMMARY_SCHEMA_VERSION} (multi-turn operations are required), got ${JSON.stringify(summary.schemaVersion)}`,
      ],
    };
  }

  const seenRunIds = new Map();
  for (const key of ['run1', 'run2', 'run3']) {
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
    if (lc.runId) {
      const normalizedRunId = lc.runId.toLowerCase();
      if (seenRunIds.has(normalizedRunId)) {
        errors.push(`${key}: duplicate starting.runId ${lc.runId} already seen in ${seenRunIds.get(normalizedRunId)}`);
      } else {
        seenRunIds.set(normalizedRunId, key);
      }
    }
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
    // First turn (legacy aliases retained for the evidence report).
    if (conv.promptAccepted !== true) {
      errors.push('run1: first-turn session/prompt was not accepted');
    }
    if (conv.waitReason !== 'idle' || conv.running !== false) {
      errors.push(`run1: first turn did not reach idle (reason=${conv.waitReason}, running=${conv.running})`);
    }
    if (conv.userMessagePresent !== true) {
      errors.push('run1: persisted events missing unique first user prompt');
    }
    if (conv.assistantHasPartial !== true) {
      errors.push('run1: persisted events missing first-turn partial response token');
    }
    if (conv.assistantHasFinal !== true) {
      errors.push('run1: persisted events missing first-turn final response token');
    }
    if (conv.mockConversationRequestsAfterFirstTurn !== 1) {
      errors.push(
        `run1: expected exactly 1 mock conversation request after the first turn, got ${JSON.stringify(conv.mockConversationRequestsAfterFirstTurn)}`,
      );
    }
    if (!isNonNegativeSafeInt(conv.mockConversationRequests) || conv.mockConversationRequests !== 2) {
      errors.push(
        `run1: expected exactly 2 mock conversation requests after two turns in the same session, got ${JSON.stringify(conv.mockConversationRequests)}`,
      );
    }
    if (!isNonNegativeSafeInt(conv.mockTitleRequests)) {
      errors.push(
        `run1: mockTitleRequests must be a non-negative safe integer, got ${JSON.stringify(conv.mockTitleRequests)}`,
      );
    }
    convCountsValid = isNonNegativeSafeInt(conv.mockConversationRequests) &&
      isNonNegativeSafeInt(conv.mockTitleRequests);

    const second = conv.secondTurn;
    if (!isPlainObject(second)) {
      errors.push('run1: missing second-turn evidence');
    } else {
      if (!conv.sessionId || second.sessionId !== conv.sessionId) {
        errors.push(`run1.secondTurn: sessionId mismatch (${second.sessionId} !== ${conv.sessionId})`);
      }
      validateAssistantTurn(second, 'run1.secondTurn', errors);
      if (second.mockConversationRequests !== 2) {
        errors.push(
          `run1.secondTurn: expected cumulative mock conversation request count 2, got ${JSON.stringify(second.mockConversationRequests)}`,
        );
      }
    }
    validateHistory(
      conv.historyAfterFirstTurn,
      ROUNDTRIP_EXPECTED_HISTORY.afterFirstTurn,
      'run1.conversation.historyAfterFirstTurn',
      errors,
    );
    validateHistory(conv.history, ROUNDTRIP_EXPECTED_HISTORY.afterSecondTurn, 'run1.conversation.history', errors);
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
    if (persist.zstdContainsAllPrompts !== true || persist.zstdContainsAllFinals !== true) {
      errors.push('run1: decompressed Zstd session files missing one or more persisted prompts/final responses');
    }
    if (persist.zstdContainsAllPartials !== true) {
      errors.push('run1: decompressed Zstd session files missing one or more persisted partial responses');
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
      errors.push('run2: restarted session missing unique first user prompt');
    }
    if (restore.assistantHasPartial !== true || restore.assistantHasFinal !== true) {
      errors.push('run2: restarted session missing first-turn assistant partial/final response');
    }
    validateHistory(restore.history, ROUNDTRIP_EXPECTED_HISTORY.afterSecondTurn, 'run2.restore.history', errors);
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

  const postRestore = summary.run2?.postRestore;
  if (!isPlainObject(postRestore)) {
    errors.push('run2: missing post-restore additional user message verification');
  } else {
    validateAssistantTurn(postRestore, 'run2.postRestore', errors);
    if (!conv?.sessionId || postRestore.sessionId !== conv.sessionId) {
      errors.push(`run2.postRestore: sessionId mismatch (${postRestore.sessionId} !== ${conv?.sessionId})`);
    }
    if (postRestore.mockConversationRequests !== 3) {
      errors.push(
        `run2.postRestore: expected cumulative mock conversation request count 3 after the post-restore turn, got ${JSON.stringify(postRestore.mockConversationRequests)}`,
      );
    }
    validateHistory(postRestore.history, ROUNDTRIP_EXPECTED_HISTORY.afterRestoreTurn, 'run2.postRestore.history', errors);
  }

  const cancellation = summary.run2?.cancellation;
  if (!isPlainObject(cancellation)) {
    errors.push('run2: missing streaming cancellation verification');
  } else {
    if (cancellation.promptAccepted !== true) {
      errors.push('run2.cancellation: cancellation prompt was not accepted');
    }
    if (cancellation.cancelAccepted !== true) {
      errors.push('run2.cancellation: session/cancel was not accepted');
    }
    if (cancellation.waitReason !== 'idle' || cancellation.running !== false) {
      errors.push(
        `run2.cancellation: cancelled session did not reach idle (reason=${cancellation.waitReason}, running=${cancellation.running})`,
      );
    }
    if (cancellation.providerRequestObserved !== true) {
      errors.push('run2.cancellation: mock provider did not observe the streaming cancellation prompt');
    }
    if (cancellation.providerPartialSent !== true) {
      errors.push('run2.cancellation: mock provider did not flush the partial streaming token before cancel');
    }
    if (cancellation.hostPartialObserved !== true) {
      errors.push(
        `run2.cancellation: DSH Host did not observe the streamed partial delta before cancel (reason=${JSON.stringify(cancellation.hostPartialReason ?? null)})`,
      );
    }
    if (cancellation.providerStreamClosed !== true) {
      errors.push('run2.cancellation: mock provider stream was not closed after cancellation');
    }
    if (cancellation.userMessagePresent !== true) {
      errors.push('run2.cancellation: persisted events missing cancellation user prompt');
    }
    if (cancellation.assistantHasPartial !== true) {
      errors.push('run2.cancellation: persisted events missing interrupted partial assistant response');
    }
    if (cancellation.assistantHasFinal !== false) {
      errors.push('run2.cancellation: cancelled turn unexpectedly contains a final response token');
    }
    if (cancellation.mockConversationRequests !== 4) {
      errors.push(
        `run2.cancellation: expected cumulative mock conversation request count 4, got ${JSON.stringify(cancellation.mockConversationRequests)}`,
      );
    }
    validateHistory(cancellation.history, ROUNDTRIP_EXPECTED_HISTORY.afterCancellation, 'run2.cancellation.history', errors);
  }

  const reuse = summary.run2?.reuseAfterCancel;
  if (!isPlainObject(reuse)) {
    errors.push('run2: missing same-session reuse after cancellation verification');
  } else {
    validateAssistantTurn(reuse, 'run2.reuseAfterCancel', errors);
    if (!conv?.sessionId || reuse.sessionId !== conv.sessionId) {
      errors.push(`run2.reuseAfterCancel: sessionId mismatch (${reuse.sessionId} !== ${conv?.sessionId})`);
    }
    if (reuse.mockConversationRequests !== 5) {
      errors.push(
        `run2.reuseAfterCancel: expected cumulative mock conversation request count 5, got ${JSON.stringify(reuse.mockConversationRequests)}`,
      );
    }
    validateHistory(reuse.history, ROUNDTRIP_EXPECTED_HISTORY.afterReuse, 'run2.reuseAfterCancel.history', errors);
  }

  const finalRestore = summary.run3?.restore;
  if (!isPlainObject(finalRestore)) {
    errors.push('run3: missing final restart restore verification');
  } else {
    if (finalRestore.sessionListed !== true) {
      errors.push('run3: sessionId not present in session/list after final restart');
    }
    if (!conv?.sessionId || finalRestore.sessionId !== conv.sessionId) {
      errors.push(`run3: restored sessionId mismatch (${finalRestore.sessionId} !== ${conv?.sessionId})`);
    }
    validateHistory(finalRestore.history, ROUNDTRIP_EXPECTED_HISTORY.afterReuse, 'run3.restore.history', errors);
    if (finalRestore.newMockConversationRequests !== 0) {
      errors.push(
        `run3: unexpected replay on final restart (newMockConversationRequests=${JSON.stringify(finalRestore.newMockConversationRequests)})`,
      );
    }
    if (finalRestore.newMockTotalRequests !== 0) {
      errors.push(
        `run3: unexpected mock requests on final restart (newMockTotalRequests=${JSON.stringify(finalRestore.newMockTotalRequests)})`,
      );
    }
  }

  const mockSummary = summary.mockSummary;
  const mockSummaryValid = validateCountObject(mockSummary, 'mockSummary', errors);
  if (isPlainObject(mockSummary) && mockSummary.conversationRequests !== 5) {
    errors.push(
      `mockSummary: expected final conversationRequests === 5, got ${JSON.stringify(mockSummary.conversationRequests)}`,
    );
  }
  const before = summary.mockBeforeRestart;
  const beforeValid = validateCountObject(before, 'mockBeforeRestart', errors);
  if (beforeValid) {
    if (before.conversationRequests !== 2) {
      errors.push(
        `mockBeforeRestart: expected conversationRequests === 2 after two turns, got ${JSON.stringify(before.conversationRequests)}`,
      );
    }
    if (convCountsValid && (before.conversationRequests !== conv.mockConversationRequests ||
        before.titleRequests !== conv.mockTitleRequests)) {
      errors.push(
        `mockBeforeRestart: mismatch with run1.conversation (before conv=${before.conversationRequests}/title=${before.titleRequests}, run1 conv=${conv.mockConversationRequests}/title=${conv.mockTitleRequests})`,
      );
    }
  }
  const beforeFinal = summary.mockBeforeFinalRestart;
  const beforeFinalValid = validateCountObject(beforeFinal, 'mockBeforeFinalRestart', errors);
  if (beforeFinalValid) {
    if (beforeFinal.conversationRequests !== 5) {
      errors.push(
        `mockBeforeFinalRestart: expected conversationRequests === 5 after cancellation and reuse, got ${JSON.stringify(beforeFinal.conversationRequests)}`,
      );
    }
    if (mockSummaryValid && (mockSummary.totalRequests !== beforeFinal.totalRequests ||
        mockSummary.conversationRequests !== beforeFinal.conversationRequests ||
        mockSummary.titleRequests !== beforeFinal.titleRequests)) {
      errors.push(
        `mockSummary: final counts drifted from mockBeforeFinalRestart (final total=${mockSummary.totalRequests}/conv=${mockSummary.conversationRequests}/title=${mockSummary.titleRequests}, snapshot total=${beforeFinal.totalRequests}/conv=${beforeFinal.conversationRequests}/title=${beforeFinal.titleRequests})`,
      );
    }
    if (beforeValid) {
      const addedConv = beforeFinal.conversationRequests - before.conversationRequests;
      const addedTitle = beforeFinal.titleRequests - before.titleRequests;
      if (addedConv !== 3) {
        errors.push(
          `mockBeforeFinalRestart: expected 3 new conversation requests after restart (post-restore turn, cancelled turn, reuse turn), got ${addedConv}`,
        );
      }
      if (addedTitle < 0) {
        errors.push(`mockBeforeFinalRestart: title request count decreased after restart (${before.titleRequests} -> ${beforeFinal.titleRequests})`);
      }
      if (beforeFinal.totalRequests - before.totalRequests !== addedConv + addedTitle) {
        errors.push('mockBeforeFinalRestart: request totals are inconsistent with conversation/title deltas');
      }
    }
  }

  const serialized = JSON.stringify(summary);
  const concurrent = summary.concurrentScenario;
  if (!isPlainObject(concurrent)) {
    errors.push('concurrentScenario: missing isolated 2-session concurrent cancellation scenario');
  } else {
    if (concurrent.code !== 0) {
      errors.push(`concurrentScenario: expected exit code 0, got ${JSON.stringify(concurrent.code)}`);
    }
    if (concurrent.signal !== null) {
      errors.push(`concurrentScenario: expected signal null, got ${JSON.stringify(concurrent.signal)}`);
    }
    if (concurrent.workError !== null) {
      errors.push(`concurrentScenario: workError ${JSON.stringify(concurrent.workError)}`);
    }
    validateDiagnostics(concurrent.diagnostics, 'concurrentScenario', errors);
    const concurrentLc = validateHostLifecycle(concurrent.events, concurrent.code, concurrent.signal);
    for (const err of concurrentLc.errors) errors.push(`concurrentScenario: ${err}`);
    const sc = concurrent.scenario;
    if (!isPlainObject(sc)) {
      errors.push('concurrentScenario: missing scenario result payload');
    } else {
      if (typeof sc.sessionA !== 'string' || sc.sessionA.length === 0) {
        errors.push('concurrentScenario: missing sessionA id');
      }
      if (typeof sc.sessionB !== 'string' || sc.sessionB.length === 0) {
        errors.push('concurrentScenario: missing sessionB id');
      }
      if (sc.sessionA && sc.sessionB && sc.sessionA === sc.sessionB) {
        errors.push('concurrentScenario: sessionA and sessionB must be distinct sessions');
      }
      if (sc.bothSessionsListed !== true) {
        errors.push('concurrentScenario: session/list did not contain both concurrent sessions');
      }
      if (sc.mockConversationRequests !== 2) {
        errors.push(
          `concurrentScenario: expected isolated mock conversationRequests === 2, got ${JSON.stringify(sc.mockConversationRequests)}`,
        );
      }
      const ca = sc.cancelled;
      if (!isPlainObject(ca)) {
        errors.push('concurrentScenario.cancelled: missing cancelled session verification');
      } else {
        if (ca.promptAccepted !== true) errors.push('concurrentScenario.cancelled: prompt was not accepted');
        if (ca.cancelAccepted !== true) errors.push('concurrentScenario.cancelled: session/cancel was not accepted');
        if (ca.waitReason !== 'idle' || ca.running !== false) {
          errors.push(`concurrentScenario.cancelled: session did not reach idle (reason=${ca.waitReason}, running=${ca.running})`);
        }
        if (ca.providerPartialSent !== true) errors.push('concurrentScenario.cancelled: mock provider did not send partial delta');
        if (ca.hostPartialObserved !== true) {
          errors.push(`concurrentScenario.cancelled: DSH Host did not observe partial delta before cancel (reason=${JSON.stringify(ca.hostPartialReason ?? null)})`);
        }
        if (ca.providerStreamClosed !== true) errors.push('concurrentScenario.cancelled: provider stream was not closed after cancel');
        if (ca.userMessagePresent !== true) errors.push('concurrentScenario.cancelled: missing user prompt');
        if (ca.assistantHasPartial !== true) errors.push('concurrentScenario.cancelled: missing partial assistant text');
        if (ca.assistantHasFinal !== false) errors.push('concurrentScenario.cancelled: unexpectedly contains final token');
        if (ca.otherSessionLeaked !== false) errors.push('concurrentScenario.cancelled: leaked tokens from sibling session');
      }
      const cb = sc.completed;
      if (!isPlainObject(cb)) {
        errors.push('concurrentScenario.completed: missing completed sibling session verification');
      } else {
        if (cb.promptAccepted !== true) errors.push('concurrentScenario.completed: prompt was not accepted');
        if (cb.waitReason !== 'idle' || cb.running !== false) {
          errors.push(`concurrentScenario.completed: session did not reach idle (reason=${cb.waitReason}, running=${cb.running})`);
        }
        if (cb.userMessagePresent !== true) errors.push('concurrentScenario.completed: missing user prompt');
        if (cb.assistantHasPartial !== true) errors.push('concurrentScenario.completed: missing partial assistant text');
        if (cb.assistantHasFinal !== true) errors.push('concurrentScenario.completed: missing final assistant text');
        if (cb.otherSessionLeaked !== false) errors.push('concurrentScenario.completed: leaked tokens from cancelled session');
      }
    }
  }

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

/**
 * Deterministically observe DSH Host session/follow frames over /api/remote.mux
 * (with assistantStream: true) so cancellation tests wait on actual Host receipt
 * of a streamed partial delta rather than a fixed sleep.
 */
export async function openSessionFollowObserver(
  baseUrl,
  secret,
  sessionId,
  { readyTimeoutMs = 10000, WebSocketImpl = globalThis.WebSocket } = {},
) {
  if (typeof WebSocketImpl !== 'function') {
    throw new Error('openSessionFollowObserver requires a WebSocket implementation');
  }
  const parsed = new URL(baseUrl);
  const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProtocol}//${parsed.host}/api/remote.mux`;
  const streamId = randomUUID();
  const observedFrames = [];
  let terminalReason = null;
  let closed = false;
  let readyResolved = false;
  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  const waiters = new Set();

  const notifyTerminal = reason => {
    if (terminalReason !== null) return;
    terminalReason = reason;
    if (!readyResolved) {
      readyResolved = true;
      rejectReady(new Error(`session/follow failed before snapshot: ${reason}`));
    }
    for (const w of waiters) w.onTerminal(reason);
    waiters.clear();
  };

  const classifyFrame = value => {
    if (!value || typeof value !== 'object') return 'frame';
    if (value.type === 'assistant-stream') return 'assistant-stream';
    if (value.type === 'snapshot') return 'snapshot';
    return 'durable-event';
  };

  const ws = new WebSocketImpl(wsUrl, {
    headers: {
      Cookie: `${DESKTOP_AUTH_COOKIE}=${secret}`,
      Origin: parsed.origin,
    },
  });

  const readyTimer = setTimeout(() => {
    notifyTerminal(`ready-timeout-after-${readyTimeoutMs}ms`);
    try { ws.close(); } catch {}
  }, readyTimeoutMs);

  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({
      type: 'open',
      streamId,
      endpoint: 'session/follow',
      payload: {
        args: {
          request: {
            address: { kind: 'session', sessionId },
            assistantStream: true,
          },
        },
      },
    }));
  });

  ws.addEventListener('message', event => {
    let msg;
    try {
      const text = typeof event.data === 'string' ? event.data : String(event.data);
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || msg.streamId !== streamId) return;
    if (msg.type === 'error') {
      const code = msg.error?.code || 'unknown';
      const message = msg.error?.message || 'stream error';
      notifyTerminal(`stream-error:${code}:${message}`);
      return;
    }
    if (msg.type === 'end') {
      notifyTerminal('stream-ended');
      return;
    }
    if (msg.type === 'item') {
      const value = msg.value;
      const source = classifyFrame(value);
      const serialized = JSON.stringify(value ?? null);
      const entry = { source, serialized };
      observedFrames.push(entry);
      if (!readyResolved && value && typeof value === 'object' && value.type === 'snapshot') {
        readyResolved = true;
        clearTimeout(readyTimer);
        resolveReady();
      }
      for (const w of [...waiters]) {
        if (w.onFrame(entry)) waiters.delete(w);
      }
    }
  });

  ws.addEventListener('error', err => {
    const detail = err?.message || err?.error?.message || 'websocket error';
    notifyTerminal(`socket-error:${detail}`);
  });

  ws.addEventListener('close', ev => {
    notifyTerminal(`socket-closed:${ev?.code ?? 'unknown'}`);
  });

  try {
    await readyPromise;
  } catch (err) {
    clearTimeout(readyTimer);
    try { ws.close(); } catch {}
    throw err;
  }

  return {
    waitForToken(token, timeoutMs = 15000) {
      const startedAt = Date.now();
      for (const entry of observedFrames) {
        if (entry.serialized.includes(token)) {
          return Promise.resolve({
            observed: true,
            source: entry.source,
            elapsedMs: 0,
            reason: null,
          });
        }
      }
      if (terminalReason !== null) {
        return Promise.resolve({
          observed: false,
          source: null,
          elapsedMs: Date.now() - startedAt,
          reason: terminalReason,
        });
      }
      return new Promise(resolvePromise => {
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          resolvePromise({
            observed: false,
            source: null,
            elapsedMs: Date.now() - startedAt,
            reason: `timeout-after-${timeoutMs}ms`,
          });
        }, timeoutMs);
        const waiter = {
          onFrame(entry) {
            if (!entry.serialized.includes(token)) return false;
            clearTimeout(timer);
            resolvePromise({
              observed: true,
              source: entry.source,
              elapsedMs: Date.now() - startedAt,
              reason: null,
            });
            return true;
          },
          onTerminal(reason) {
            clearTimeout(timer);
            resolvePromise({
              observed: false,
              source: null,
              elapsedMs: Date.now() - startedAt,
              reason,
            });
          },
        };
        waiters.add(waiter);
      });
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(readyTimer);
      notifyTerminal('observer-closed');
      try {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'cancel', streamId }));
        }
      } catch {}
      try { ws.close(); } catch {}
    },
  };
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
