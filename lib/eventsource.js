// The SSE parser lives in MoonBit. Use the runtime's Fetch transport for
// redirects, compression, cancellation and user-supplied dispatchers.
const fetchStream = globalThis.fetch;
const stream = R.webCore.eventStream;
const CONNECTING = 0, OPEN = 1, CLOSED = 2;
const sources = new WeakMap();
let warned = false;
function stateOf(target) {
  const state = sources.get(target);
  if (!state) throw Object.assign(new TypeError('Illegal invocation'), { code: 'ERR_INVALID_THIS' });
  return state;
}
function close(state) {
  if (state.ready === CLOSED) return;
  state.ready = CLOSED;
  clearTimeout(state.timer);
  state.controller.abort();
}
function reconnect(state) {
  if (state.ready === CLOSED) return;
  state.ready = CONNECTING;
  state.target.dispatchEvent(new Event('error'));
  if (state.ready === CONNECTING)
    state.timer = setTimeout(() => connect(state), state.retry).unref();
}
async function connect(state) {
  if (state.ready === CLOSED) return;
  const headers = { Accept: 'text/event-stream' };
  if (state.id) headers['last-event-id'] = state.id;
  try {
    state.controller = new AbortController();
    const response = await fetchStream(state.url, {
      headers, cache: 'no-store', credentials: state.credentials ? 'include' : 'same-origin',
      signal: state.controller.signal, dispatcher: state.dispatcher,
    });
    if (state.ready === CLOSED) return;
    const mime = (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
    if (response.status !== 200 || mime !== 'text/event-stream') {
      close(state);
      state.target.dispatchEvent(new Event('error'));
      return;
    }
    const origin = new URL(response.url || state.url).origin;
    const decoder = new TextDecoder();
    const parser = stream.make(state.id, state.retry);
    const emit = (type, data, id, retry, hasData) => {
      state.id = id;
      state.retry = retry;
      if (hasData) {
        const event = new MessageEvent(type, { data, origin, lastEventId: id });
        state.target.dispatchEvent(event);
      }
      return state.ready === OPEN;
    };
    state.ready = OPEN;
    state.target.dispatchEvent(new Event('open'));
    if (state.ready !== OPEN) return;
    const reader = response.body.getReader();
    try {
      while (state.ready === OPEN) {
        const { done, value } = await reader.read();
        if (state.ready !== OPEN) break;
        if (done) {
          stream.feed(parser, decoder.decode(), emit);
          break;
        }
        stream.feed(parser, decoder.decode(value, { stream: true }), emit);
      }
    } finally { reader.releaseLock(); }
  } catch {
    // An interrupted stream reconnects unless close() caused the abort.
  }
  reconnect(state);
}
class EventSource extends EventTarget {
  constructor(url, init = undefined) {
    super();
    if (!arguments.length)
      throw new TypeError('EventSource constructor: 1 argument required, but 0 found.');
    if (!warned) {
      warned = true;
      process.emitWarning('EventSource is experimental, expect them to change at any time.',
        { code: 'UNDICI-ES' });
    }
    if (typeof url === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    const address = String(url);
    if (init != null && typeof init !== 'object' && typeof init !== 'function')
      throw new TypeError('EventSource constructor: Expected ' + String(init) +
        ' to be one of: Null, Undefined, Object.');
    const credentials = !!init?.withCredentials;
    const dispatcher = init?.dispatcher;
    let href;
    try { href = new URL(address).href; }
    catch { throw new DOMException('TypeError: Invalid URL', 'SyntaxError'); }
    const state = { target: this, url: href, ready: CONNECTING, credentials, dispatcher,
      handlers: Object.create(null), id: '', retry: 3000 };
    sources.set(this, state);
    connect(state);
  }
  get readyState() { return stateOf(this).ready; }
  get url() { return stateOf(this).url; }
  get withCredentials() { return stateOf(this).credentials; }
  close() { close(stateOf(this)); }
}
for (const name of ['readyState', 'url', 'withCredentials', 'close'])
  Object.defineProperty(EventSource.prototype, name, { enumerable: true });
R.webEventHandlers(EventSource.prototype, ['open', 'message', 'error'], stateOf);
for (const [key, value] of Object.entries({ CONNECTING, OPEN, CLOSED })) {
  Object.defineProperty(EventSource, key, { value, enumerable: true });
  Object.defineProperty(EventSource.prototype, key, { value, enumerable: true });
}
R.installWebEvents = () => {
  if (R.webSocketEnabled === false) {
    delete globalThis.WebSocket;
    delete globalThis.CloseEvent;
  }
  if (R.eventSourceEnabled) {
    Object.defineProperty(globalThis, 'EventSource',
      { value: EventSource, writable: true, configurable: true });
  }
};
