// Pure validation and redaction helpers for DSH Desktop Host round-trip tests.
// Matches pinned DeepSeek Harness 5cbf6b8d:
// - apps/desktop/src/host-process.ts#L98-L126 (DesktopHostEvent)
// - apps/desktop/src/parent-authentication.ts#L15-L38 (dsh-desktop-session cookie)

export const DESKTOP_AUTH_COOKIE = 'dsh-desktop-session';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isLoopbackHttpUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
      Number(parsed.port) > 0
    );
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validatePlatformSessionPayload(session) {
  if (session === null) return true;
  if (!isPlainObject(session)) return false;
  return (
    typeof session.origin === 'string' &&
    session.origin.length > 0 &&
    typeof session.token === 'string' &&
    session.token.length > 0 &&
    typeof session.userId === 'string' &&
    session.userId.length > 0
  );
}

/**
 * Validate a single IPC message from the DSH Desktop Host against
 * apps/desktop/src/host-process.ts#L98-L126 (isDesktopHostEvent).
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
        return { ok: false, type: 'ready', reason: 'ready.url must be a loopback http:// URL' };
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
      return { ok: true, type: 'fatal', lifecycle: true, message: msg.message };
    case 'update-tasks':
    case 'file-drag-resource':
    case 'quit-inspection':
      return { ok: true, type: msg.type, lifecycle: false };
    default:
      return { ok: false, type: msg.type, reason: `unknown DesktopHostEvent type: ${msg.type}` };
  }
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
 * Rejects Run 50625845119-style false passes (401/404, 0 conversations, title-only,
 * mismatched session restore, replay on restart, IPC errors, or secret leakage).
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
  }

  if (Array.isArray(secrets) && secrets.length > 0) {
    const serialized = JSON.stringify(summary);
    for (const secret of secrets) {
      if (typeof secret === 'string' && secret.length > 0 && serialized.includes(secret)) {
        errors.push('secret leaked into serialized summary');
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function redactSecrets(text, secrets) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length > 0) {
      out = out.replaceAll(s, '<redacted>');
    }
  }
  return out;
}
