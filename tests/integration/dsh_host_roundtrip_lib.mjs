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

/**
 * Summarize child stdout/stderr into safe numeric diagnostic fields only.
 * Never embeds raw child stdout/stderr text so self-generated Host tokens
 * (such as ephemeral Web URL query tokens) cannot leak into CI logs or artifacts.
 */
export function summarizeChildOutput(stdoutText, stderrText) {
  const out = typeof stdoutText === 'string' ? stdoutText : '';
  const err = typeof stderrText === 'string' ? stderrText : '';
  const countLines = text => (text.length === 0 ? 0 : text.split(/\r?\n/).filter(Boolean).length);
  const stderrAssertionLines = `${out}\n${err}`
    .split(/\r?\n/)
    .filter(
      line =>
        /Assertion\s+`.*'\s+failed|JS_FreeRuntime|\[nm-leak\]|Object leaks:|Atom leaks:|String leaks:|ADDRESS\s+REFCNT|^\s*0x[0-9a-f]+\s+/i.test(
          line,
        ) &&
        !/https?:\/\/|token=|secret=|cookie|dsh-desktop-session|bearer\s+/i.test(line),
    )
    .slice(0, 40)
    .map(line => line.slice(0, 200));
  return {
    stdoutBytes: Buffer.byteLength(out, 'utf8'),
    stdoutLines: countLines(out),
    stderrBytes: Buffer.byteLength(err, 'utf8'),
    stderrLines: countLines(err),
    stderrHasAssertionFailure: /Assertion\s+`.*'\s+failed|SIGABRT|Aborted/i.test(err),
    stderrHasUnhandledError: /Uncaught|Unhandled|ERR_/i.test(err),
    ...(stderrAssertionLines.length > 0 ? { stderrAssertionLines } : {}),
  };
}

/**
 * Validate Host lifecycle IPC events, separating asynchronous notifications
 * (such as platform-session) from the strict starting -> ready -> shutdown-complete
 * lifecycle sequence. Rejects fatal, malformed, unknown, duplicate, or out-of-order events.
 */
export function validateHostLifecycle(events, code, signal) {
  const errors = [];
  if (signal !== null && signal !== undefined) {
    errors.push(`unexpected signal: ${signal}`);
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

/**
 * Full Section 3 acceptance validation for a DSH Desktop Host round-trip summary.
 * Rejects Run 50625845119-style false passes, missing/unverified Zstd persistence,
 * post-restart replay (conversation or total requests), final mockSummary mismatch,
 * IPC errors, raw stdout/stderr dumps, or secret leakage.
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
    const lc = validateHostLifecycle(run.events, run.code, run.signal);
    for (const err of lc.errors) errors.push(`${key}: ${err}`);
    for (const err of validateAuthProbes(run.auth, key)) errors.push(err);
  }

  const conv = summary.run1?.conversation;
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
    if (conv.mockConversationRequests !== 1) {
      errors.push(
        `run1: expected exactly 1 mock conversation request (excluding title-gen), got ${conv.mockConversationRequests}`,
      );
    }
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
  if (!isPlainObject(persist) || !(persist.sessionFilesCount > 0)) {
    errors.push('run1: no persisted session files found in DSH_HOME');
  } else {
    if (!(persist.zstdFilesCount > 0)) {
      errors.push(`run1: expected at least 1 Zstd-compressed persisted file, got ${persist.zstdFilesCount}`);
    }
    if (!(persist.zstdDecompressedCount > 0)) {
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
        `run2: unexpected replay on restart (newMockConversationRequests=${restore.newMockConversationRequests})`,
      );
    }
    if (restore.newMockTotalRequests !== 0) {
      errors.push(
        `run2: unexpected mock requests on restart (newMockTotalRequests=${restore.newMockTotalRequests})`,
      );
    }
  }

  const mockSummary = summary.mockSummary;
  if (!isPlainObject(mockSummary)) {
    errors.push('missing final mockSummary');
  } else {
    if (mockSummary.conversationRequests !== 1) {
      errors.push(
        `mockSummary: expected final conversationRequests === 1, got ${mockSummary.conversationRequests}`,
      );
    }
    if (
      typeof mockSummary.totalRequests === 'number' &&
      typeof mockSummary.conversationRequests === 'number' &&
      typeof mockSummary.titleRequests === 'number' &&
      mockSummary.totalRequests !== mockSummary.conversationRequests + mockSummary.titleRequests
    ) {
      errors.push(
        `mockSummary: totalRequests (${mockSummary.totalRequests}) !== conversationRequests + titleRequests (${mockSummary.conversationRequests + mockSummary.titleRequests})`,
      );
    }
    if (isPlainObject(summary.mockBeforeRestart)) {
      const deltaTotal = mockSummary.totalRequests - summary.mockBeforeRestart.totalRequests;
      const deltaConv = mockSummary.conversationRequests - summary.mockBeforeRestart.conversationRequests;
      const deltaTitle = mockSummary.titleRequests - summary.mockBeforeRestart.titleRequests;
      if (deltaTotal !== 0 || deltaConv !== 0 || deltaTitle !== 0) {
        errors.push(
          `mockSummary: unexpected requests after restart (deltaTotal=${deltaTotal}, deltaConv=${deltaConv}, deltaTitle=${deltaTitle})`,
        );
      }
    } else if (
      isPlainObject(conv) &&
      typeof conv.mockConversationRequests === 'number' &&
      typeof conv.mockTitleRequests === 'number' &&
      typeof mockSummary.totalRequests === 'number'
    ) {
      const run1Total = conv.mockConversationRequests + conv.mockTitleRequests;
      if (mockSummary.totalRequests !== run1Total) {
        errors.push(
          `mockSummary: unexpected requests between restore and shutdown (final totalRequests=${mockSummary.totalRequests}, run1 total=${run1Total})`,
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
