// Keep native JS identities for files, signals, bodies and readers. MoonBit
// owns header/form lists and the policy shared by Request, Response and fetch.
const core = R.webCore;
const headers = core.headers;
const forms = core.forms;
const lists = new WeakMap();
const bodies = new WeakMap();
const requests = new WeakMap();
const responses = new WeakMap();
const customInspect = Symbol.for('nodejs.util.inspect.custom');

function required(args, n) {
  if (args.length < n) throw new TypeError(n + ' arguments required');
}
function string(value) {
  if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
  return String(value);
}
function usv(value) {
  const input = string(value);
  if (input.toWellFormed) return input.toWellFormed();
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(new TextEncoder().encode(input));
}
function checkDictionary(init) {
  if (init == null) return {};
  if (typeof init !== 'object' && typeof init !== 'function') throw new TypeError('Expected a dictionary');
  return init;
}
function invalidThis() {
  throw Object.assign(new TypeError('Illegal invocation'), { code: 'ERR_INVALID_THIS' });
}
function record(map, receiver) {
  return map.get(receiver) ?? invalidThis();
}
function listOf(object, type) {
  const state = lists.get(object);
  if (state?.type !== type) invalidThis();
  return state;
}
function entriesOf(object, type) {
  const state = listOf(object, type);
  if (state.entries === null) {
    state.entries = [];
    type.each(state.data, (name, value) => state.entries.push([name, value]));
  }
  return state.entries;
}
// Re-read the list after each yield. Headers iterators and FormData.forEach
// must observe mutations made by their consumer.
function iterable(Ctor, type) {
  function* iterate(receiver, field) {
    for (let i = 0; ; i++) {
      const pair = entriesOf(receiver, type)[i];
      if (!pair) return;
      yield field === undefined ? pair.slice() : pair[field];
    }
  }
  function entries() { listOf(this, type); return iterate(this); }
  Object.assign(Ctor.prototype, {
    keys() { listOf(this, type); return iterate(this, 0); },
    values() { listOf(this, type); return iterate(this, 1); },
    entries,
    forEach(fn, receiver = undefined) {
      listOf(this, type);
      if (typeof fn !== 'function') throw new TypeError('Callback must be a function');
      for (const [key, value] of entries.call(this)) fn.call(receiver, value, key, this);
    },
  });
  Object.defineProperty(Ctor.prototype, Symbol.iterator, {
    value: entries, writable: true, configurable: true,
  });
}
function headerName(input) {
  const name = string(input);
  if (!headers.token(name)) throw new TypeError('Invalid header name');
  return name;
}
function headerPut(object, key, value, append) {
  const state = listOf(object, headers);
  const name = headerName(key);
  if (state.immutable) throw new TypeError('immutable');
  if (!headers.put(state.data, name, string(value), append)) throw new TypeError('Invalid header value');
  state.entries = null;
}
function freezeHeaders(object) {
  listOf(object, headers).immutable = true;
  return object;
}
class Headers {
  constructor(init = undefined) {
    lists.set(this, { type: headers, data: headers.make(), entries: null, immutable: false });
    if (init === undefined) return;
    if (init === null || (typeof init !== 'object' && typeof init !== 'function'))
      throw new TypeError('Invalid HeadersInit');
    if (lists.get(init)?.type === headers && init[Symbol.iterator] === Headers.prototype.entries) {
      headers.original(listOf(init, headers).data, true, (k, v) => headerPut(this, k, v, true));
    } else if (init[Symbol.iterator] != null) {
      for (const pair of init) {
        if (!pair || typeof pair !== 'object' || typeof pair[Symbol.iterator] !== 'function')
          throw new TypeError('Expected an iterable header pair');
        const values = Array.from(pair);
        if (values.length !== 2) throw new TypeError('Expected a name/value pair');
        headerPut(this, values[0], values[1], true);
      }
    } else {
      for (const key of Object.keys(init)) headerPut(this, key, init[key], true);
    }
  }
  append(name, value) { required(arguments, 2); headerPut(this, name, value, true); }
  delete(name) {
    required(arguments, 1);
    const state = listOf(this, headers);
    if (state.immutable) throw new TypeError('immutable');
    headers.remove(state.data, headerName(name).toLowerCase());
    state.entries = null;
  }
  get(name) {
    required(arguments, 1);
    const { data } = listOf(this, headers);
    const key = headerName(name).toLowerCase();
    return headers.has(data, key) ? headers.get(data, key) : null;
  }
  has(name) {
    required(arguments, 1);
    return headers.has(listOf(this, headers).data, headerName(name).toLowerCase());
  }
  set(name, value) { required(arguments, 2); headerPut(this, name, value, false); }
  getSetCookie() {
    return entriesOf(this, headers).filter(entry => entry[0] === 'set-cookie').map(entry => entry[1]);
  }
  [customInspect](depth, opts, inspect) {
    const fields = [];
    headers.original(listOf(this, headers).data, false, (key, value) => fields.push([key, value]));
    return 'Headers ' + inspect(Object.fromEntries(fields), { ...opts, depth });
  }
}
iterable(Headers, headers);

function formPut(object, key, value, filename, append) {
  const state = listOf(object, forms);
  const name = usv(key);
  if (value instanceof Blob) {
    if (!(value instanceof File) || filename !== undefined) {
      value = new File([value], filename === undefined ? 'blob' : usv(filename), {
        type: value.type, lastModified: value.lastModified,
      });
    }
  } else {
    if (filename !== undefined) throw new TypeError('The value must be a Blob');
    value = usv(value);
  }
  forms.put(state.data, name, value, append);
  state.entries = null;
}
class FormData {
  constructor(form = undefined) {
    if (form !== undefined) throw new TypeError('Invalid form');
    lists.set(this, { type: forms, data: forms.make(), entries: null });
  }
  append(name, value, filename = undefined) {
    required(arguments, 2);
    formPut(this, name, value, filename, true);
  }
  delete(name) {
    required(arguments, 1);
    const state = listOf(this, forms);
    forms.remove(state.data, usv(name));
    state.entries = null;
  }
  get(name) {
    required(arguments, 1);
    const key = usv(name);
    return entriesOf(this, forms).find(entry => entry[0] === key)?.[1] ?? null;
  }
  getAll(name) {
    required(arguments, 1);
    const key = usv(name);
    return entriesOf(this, forms).filter(entry => entry[0] === key).map(entry => entry[1]);
  }
  has(name) {
    required(arguments, 1);
    const key = usv(name);
    return entriesOf(this, forms).some(entry => entry[0] === key);
  }
  set(name, value, filename = undefined) {
    required(arguments, 2);
    formPut(this, name, value, filename, false);
  }
  [customInspect](depth, opts, inspect) {
    const fields = new Map();
    for (const [key, value] of entriesOf(this, forms)) {
      if (!fields.has(key)) fields.set(key, value);
      else {
        const existing = fields.get(key);
        if (Array.isArray(existing)) existing.push(value);
        else fields.set(key, [existing, value]);
      }
    }
    return 'FormData ' + inspect(Object.fromEntries(fields), { ...opts, depth });
  }
}
iterable(FormData, forms);

function multipart(input) {
  const crypto = R.builtins.crypto;
  if (!crypto?.randomBytes) R.unsupported('multipart/form-data boundary generation');
  const boundary = '----formdata-' + crypto.randomBytes(16).toString('hex');
  const parts = [];
  for (const [name, value] of input) {
    const file = value instanceof File;
    parts.push(forms.disposition(boundary, name, file, file ? value.name : '', file ? value.type : ''));
    parts.push(file ? value : forms.lines(value), '\r\n');
  }
  parts.push('--' + boundary + '--\r\n');
  return [new Blob(parts), 'multipart/form-data; boundary=' + boundary];
}

function parseForm(data, mime) {
  const result = new FormData();
  switch (mime.split(';', 1)[0].trim().toLowerCase()) {
    case 'application/x-www-form-urlencoded':
      for (const [name, value] of new URLSearchParams(new TextDecoder().decode(data)))
        result.append(name, value);
      return result;
    case 'multipart/form-data': {
      const assign = (name, file, filename, type, start, end) => {
        const part = data.subarray(start, end);
        if (file) result.append(name, new File([part], filename, { type }));
        else result.append(name, new TextDecoder().decode(part));
      };
      if (!forms.parse(data, mime, assign)) throw new TypeError('Failed to parse body as FormData');
      return result;
    }
    default:
      throw new TypeError('Content-Type was not form data');
  }
}

function isStream(value) {
  return typeof ReadableStream === 'function' && value instanceof ReadableStream;
}
function isDisturbed(stream) {
  return !!stream && !!R.builtins.stream?.Readable?.isDisturbed?.(stream);
}
function streamFromIterator(source) {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(typeof value === 'string' ? new TextEncoder().encode(value) : value);
    },
    cancel(reason) { return iterator.return?.(reason); },
  });
}
function extract(value, headerList) {
  if (value == null) return null;
  let source;
  let original;
  let stream;
  let type;
  if (value instanceof Blob) {
    source = value;
    type = value.type;
  } else if (value instanceof FormData) {
    original = value;
    [source, type] = multipart(value);
  } else if (value instanceof ArrayBuffer) {
    source = new Uint8Array(value.slice(0));
  } else if (ArrayBuffer.isView(value) && value.buffer instanceof ArrayBuffer) {
    source = new Uint8Array(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  } else if (isStream(value)) {
    if (value.locked || isDisturbed(value)) throw new TypeError('Body is unusable');
    stream = value;
  } else if (typeof value[Symbol.asyncIterator] === 'function') {
    stream = streamFromIterator(value);
  } else {
    type = typeof URLSearchParams === 'function' && value instanceof URLSearchParams
      ? 'application/x-www-form-urlencoded;charset=UTF-8' : 'text/plain;charset=UTF-8';
    original = usv(value);
    source = new TextEncoder().encode(original);
  }
  if (type && !headerList.has('content-type')) headerList.set('content-type', type);
  return { source, stream, original, used: false };
}
function bodyRecord(value) {
  if (!bodies.has(value)) invalidThis();
  return bodies.get(value);
}
function used(body) {
  return !!body && (body.used || isDisturbed(body.stream));
}
function unusable(body) {
  return used(body) || !!body?.stream?.locked;
}
async function materialize(source) {
  return source instanceof Blob ? source.bytes() : source.slice();
}
function bodyStream(body) {
  if (!body) return null;
  if (!body.stream) {
    if (typeof ReadableStream !== 'function') R.unsupported('Body.body requires ReadableStream');
    body.stream = new ReadableStream({
      type: 'bytes',
      async pull(controller) {
        const data = await materialize(body.source);
        if (data.length !== 0) controller.enqueue(data);
        controller.close();
      },
    });
    if (body.used) body.stream.getReader();
  }
  return body.stream;
}
function copyBody(body, transfer) {
  if (!body) return null;
  if (unusable(body)) throw new TypeError('Body has already been consumed');
  const copy = { source: body.source, original: body.original, stream: undefined, used: false };
  if (body.stream && transfer) {
    // Transferring a Request must lock its existing stream, even if the
    // caller retained a reference to it before constructing the new request.
    const reader = body.stream.getReader();
    copy.stream = new ReadableStream({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) { return reader.cancel(reason); },
    });
  } else if (body.stream) {
    const [first, second] = body.stream.tee();
    body.stream = first;
    copy.stream = second;
  }
  if (transfer) body.used = true;
  return copy;
}
async function consume(value) {
  const body = bodyRecord(value);
  if (!body) return new Uint8Array(0);
  if (unusable(body)) throw new TypeError('Body is unusable: Body has already been read');
  body.used = true;
  if (!body.stream) return materialize(body.source);
  const reader = body.stream.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!(value instanceof Uint8Array)) throw new TypeError('Received non-Uint8Array chunk');
    chunks.push(value);
    size += value.byteLength;
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}
const bodyMethods = {
  async blob() {
    const data = await consume(this);
    return new Blob([data], { type: core.mime(this.headers.get('content-type') || '', false) });
  },
  async arrayBuffer() { return (await consume(this)).buffer; },
  async text() { return new TextDecoder().decode(await consume(this)); },
  async json() { return JSON.parse(new TextDecoder().decode(await consume(this))); },
  async formData() { return parseForm(await consume(this), this.headers.get('content-type') || ''); },
  async bytes() { return consume(this); },
  textStream() {
    const body = bodyRecord(this);
    if (unusable(body)) throw new TypeError('Body is unusable');
    const reader = bodyStream(body)?.getReader();
    if (body) body.used = true;
    const decoder = new TextDecoder();
    return new ReadableStream({
      async pull(controller) {
        if (!reader) { controller.close(); return; }
        for (;;) {
          const { value, done } = await reader.read();
          const text = decoder.decode(value, { stream: !done });
          if (text) controller.enqueue(text);
          if (done) controller.close();
          if (text || done) return;
        }
      },
      cancel(reason) { return reader?.cancel(reason); },
    });
  },
};

function follow(signal) {
  if (signal == null) return new AbortController().signal;
  if (!(signal instanceof AbortSignal)) throw new TypeError('Expected an AbortSignal');
  return AbortSignal.any([signal]);
}
function urlForRequest(value) {
  let url;
  try { url = new URL(usv(value)); }
  catch (cause) { throw new TypeError('Invalid request URL', { cause }); }
  if (url.username || url.password) throw new TypeError('Request URL includes credentials');
  return url;
}
const defaults = {
  referrerPolicy: '', mode: 'cors', credentials: 'same-origin',
  cache: 'default', redirect: 'follow', duplex: 'half',
};
const initKeys = [...Object.keys(defaults), 'method', 'headers', 'referrer', 'body', 'signal',
  'integrity', 'keepalive', 'window', 'dispatcher'];
class Request {
  constructor(input, init = undefined) {
    required(arguments, 1);
    const dictionary = checkDictionary(init);
    const opts = Object.create(null);
    let initialized = false;
    for (const key of initKeys) {
      const option = dictionary[key];
      if (option !== undefined) {
        opts[key] = option;
        initialized = true;
      }
    }
    if (opts.window != null) throw new TypeError('Invalid request window');
    const prior = requests.get(input);
    const url = prior ? prior.url : urlForRequest(input).href;
    const state = {
      url,
      dispatcher: prior ? opts.dispatcher || prior.dispatcher : opts.dispatcher,
      method: opts.method === undefined ? prior?.method ?? 'GET' : core.method(string(opts.method)),
      headers: new Headers(opts.headers === undefined ? prior?.headers : opts.headers),
      referrer: opts.referrer === undefined
        ? initialized ? 'about:client' : prior?.referrer ?? 'about:client' : usv(opts.referrer),
      integrity: opts.integrity === undefined ? prior?.integrity ?? '' : string(opts.integrity),
      keepalive: !!(opts.keepalive === undefined ? prior?.keepalive : opts.keepalive),
      isHistoryNavigation: false,
      isReloadNavigation: false,
      destination: '',
    };
    if (state.referrer && state.referrer !== 'about:client') state.referrer = new URL(state.referrer).href;
    for (const [key, fallback] of Object.entries(defaults)) {
      const previous = initialized && key === 'referrerPolicy' ? undefined : prior?.[key];
      const value = opts[key] === undefined ? previous ?? fallback : string(opts[key]);
      if (!core.validOption(key, value)) throw new TypeError('Invalid Request ' + key);
      state[key] = value;
    }
    const transfer = prior && opts.body == null;
    const body = transfer ? bodyRecord(input) : extract(opts.body, state.headers);
    const message = core.requestError(state.method, state.mode, state.cache, !!body,
      !!(body && !body.source), !!transfer || opts.duplex !== undefined, state.keepalive);
    if (message) throw new TypeError(message);
    state.signal = follow(opts.signal === undefined ? prior?.signal : opts.signal);
    bodies.set(this, transfer ? copyBody(body, true) : body);
    requests.set(this, state);
  }
  get method() { return record(requests, this).method; }
  get url() { return record(requests, this).url; }
  get headers() { return record(requests, this).headers; }
  get destination() { return record(requests, this).destination; }
  get referrer() { return record(requests, this).referrer; }
  get referrerPolicy() { return record(requests, this).referrerPolicy; }
  get mode() { return record(requests, this).mode; }
  get credentials() { return record(requests, this).credentials; }
  get cache() { return record(requests, this).cache; }
  get redirect() { return record(requests, this).redirect; }
  get integrity() { return record(requests, this).integrity; }
  get keepalive() { return record(requests, this).keepalive; }
  get isReloadNavigation() { return record(requests, this).isReloadNavigation; }
  get isHistoryNavigation() { return record(requests, this).isHistoryNavigation; }
  get signal() { return record(requests, this).signal; }
  get body() { return bodyStream(bodyRecord(this)); }
  get bodyUsed() { return used(bodyRecord(this)); }
  get duplex() { return record(requests, this).duplex; }
  clone() {
    const clone = Object.create(Request.prototype);
    bodies.set(clone, copyBody(bodyRecord(this), false));
    requests.set(clone, { ...record(requests, this), headers: new Headers(this.headers), signal: follow(this.signal) });
    return clone;
  }
}
Object.assign(Request.prototype, bodyMethods);

class Response {
  constructor(body = null, init = undefined) {
    const opts = checkDictionary(init);
    const status = opts.status === undefined ? 200 : (+opts.status & 0xffff);
    if (status < 200 || status > 599) throw new RangeError('Invalid response status');
    const statusText = opts.statusText === undefined ? '' : string(opts.statusText);
    if (!core.reason(statusText)) throw new TypeError('Invalid status text');
    if (body != null && !core.body(status, 'GET')) throw new TypeError('Invalid response body for status');
    const headerList = new Headers(opts.headers);
    bodies.set(this, extract(body, headerList));
    responses.set(this, { status, statusText, headers: headerList, type: 'default', url: '', redirected: false });
  }
  static error() {
    const response = new Response();
    Object.assign(responses.get(response), { type: 'error', status: 0 });
    freezeHeaders(response.headers);
    return response;
  }
  static json(data, init = undefined) {
    required(arguments, 1);
    const body = JSON.stringify(data);
    if (body === undefined) throw new TypeError('Value is not JSON serializable');
    const opts = checkDictionary(init);
    const headerList = new Headers(opts.headers);
    if (!headerList.has('content-type')) headerList.set('content-type', 'application/json');
    return new Response(body, { status: opts.status, statusText: opts.statusText, headers: headerList });
  }
  static redirect(url, status = 302) {
    required(arguments, 1);
    const location = new URL(usv(url)).href;
    status = +status & 0xffff;
    if (!core.redirect(status, 'GET')) throw new RangeError('Invalid redirect status');
    const response = new Response(null, { status, headers: { location } });
    freezeHeaders(response.headers);
    return response;
  }
  get type() { return record(responses, this).type; }
  get url() { return record(responses, this).url; }
  get redirected() { return record(responses, this).redirected; }
  get status() { return record(responses, this).status; }
  get ok() { return this.status >= 200 && this.status < 300; }
  get statusText() { return record(responses, this).statusText; }
  get headers() { return record(responses, this).headers; }
  get body() { return bodyStream(bodyRecord(this)); }
  get bodyUsed() { return used(bodyRecord(this)); }
  clone() {
    const clone = Object.create(Response.prototype);
    bodies.set(clone, copyBody(bodyRecord(this), false));
    const headerList = new Headers(this.headers);
    if (listOf(this.headers, headers).immutable) freezeHeaders(headerList);
    responses.set(clone, { ...record(responses, this), headers: headerList });
    return clone;
  }
}
Object.assign(Response.prototype, bodyMethods);
Object.defineProperty(Request.prototype, 'attribute', { value: undefined, enumerable: true });
for (const method of ['error', 'json', 'redirect'])
  Object.defineProperty(Response, method, { enumerable: true });

for (const Ctor of [Headers, FormData, Request, Response]) {
  const prototype = Ctor.prototype;
  Object.defineProperty(prototype, Symbol.toStringTag, { value: Ctor.name, configurable: true });
  for (const name of Object.getOwnPropertyNames(prototype))
    if (name !== 'constructor') Object.defineProperty(prototype, name, { enumerable: true });
  Object.defineProperty(globalThis, Ctor.name, { value: Ctor, writable: true, configurable: true });
}

function networkResponse(url, body, status, statusText, headers, redirected = false) {
  const response = new Response(body, { status, statusText, headers });
  freezeHeaders(response.headers);
  Object.assign(responses.get(response), { url: url.href.split('#', 1)[0], type: 'basic', redirected });
  return response;
}
function dataResponse(url, method) {
  const data = url.href.slice(5).split('#', 1)[0];
  const comma = data.indexOf(',');
  if (comma < 0) throw new TypeError('fetch failed');
  const metadata = data.slice(0, comma);
  const marker = /; *base64\s*$/i;
  const type = core.mime(metadata.replace(marker, ''), true);
  let bytes = null;
  if (method !== 'HEAD') {
    bytes = R.utilsCore.unescape(data.slice(comma + 1), false, true);
    if (marker.test(metadata)) {
      try { bytes = Buffer.from(atob(Buffer.from(bytes).toString('latin1')), 'latin1'); }
      catch (cause) { throw new TypeError('fetch failed', { cause }); }
    }
  }
  return networkResponse(url, bytes, 200, 'OK', { 'content-type': type });
}
function blobResponse(url, request) {
  const blob = R.objectURLs.get(url.href.split('#', 1)[0]);
  if (!blob || request.method !== 'GET') throw new TypeError('fetch failed');
  const headers = { 'content-length': blob.size, 'content-type': blob.type };
  const range = request.headers.get('range');
  if (range == null) return networkResponse(url, blob, 200, 'OK', headers);
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
  if (!match || !match[1] && !match[2]) throw new TypeError('fetch failed');
  const start = match[1] ? Number(match[1]) : Math.max(0, blob.size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(blob.size, Number(match[2]) + 1) : blob.size;
  if (start >= end) throw new TypeError('fetch failed');
  headers['content-length'] = end - start;
  headers['content-range'] = 'bytes ' + start + '-' + (end - 1) + '/' + blob.size;
  return networkResponse(url, blob.slice(start, end), 206, 'Partial Content', headers);
}
function requestHeaders(request, source, method, payload, secure) {
  const result = new Headers(source);
  const zlib = R.builtins.zlib;
  const compression = !zlib?.createGunzip || !zlib?.createInflate ? 0
    : secure && zlib.createBrotliDecompress && zlib.createZstdDecompress ? 2 : 1;
  const size = payload?.byteLength === undefined ? '' : String(payload.byteLength);
  const message = headers.prepare(listOf(result, headers).data, method, request.mode, request.cache,
    size, isStream(payload), compression);
  if (message) throw new TypeError(message);
  return result;
}
function redirectHeaders(source, crossOrigin, dropBody) {
  const result = new Headers();
  headers.original(listOf(source, headers).data, true, (name, value) => {
    if (!core.drop(name.toLowerCase(), crossOrigin, dropBody)) result.append(name, value);
  });
  return result;
}
function drain(request) {
  return new Promise((resolve, reject) => {
    const done = error => {
      request.off('drain', done);
      request.off('error', done);
      request.off('close', closed);
      if (error) reject(error);
      else resolve();
    };
    const closed = () => done(new TypeError('Request closed during upload'));
    request.once('drain', done);
    request.once('error', done);
    request.once('close', closed);
  });
}
async function upload(request, stream) {
  const reader = stream.getReader();
  const length = request.getHeader('content-length');
  const expected = length === undefined ? null : Number(length);
  const cancel = () => reader.cancel().catch(() => {});
  request.once('close', cancel);
  let sent = 0;
  try {
    while (!request.destroyed) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new TypeError('Received non-Uint8Array chunk');
      sent += value.byteLength;
      if (expected !== null && sent > expected) throw new TypeError('Request body length mismatch');
      if (value.byteLength && !request.write(value)) await drain(request);
    }
    if (expected !== null && sent !== expected) throw new TypeError('Request body length mismatch');
    if (!request.destroyed) request.end();
  } catch (error) {
    cancel();
    throw error;
  } finally {
    request.off('close', cancel);
  }
}
function rawFields(current) {
  const raw = current?.rawHeaders ?? [];
  const pairs = [];
  const value = field => typeof field === 'string' ? field : Buffer.from(field).toString('latin1');
  for (let i = 0; i < raw.length; i += 2) {
    const name = value(raw[i]);
    const data = raw[i + 1];
    if (Array.isArray(data)) {
      for (const item of data) pairs.push(name, value(item));
    } else pairs.push(name, value(data));
  }
  return pairs;
}
function dispatcherFor(explicit) {
  if (explicit !== undefined) R.builtins.assert(explicit);
  return explicit ?? globalThis[Symbol.for('undici.globalDispatcher.2')];
}
R.dispatcherFor = dispatcherFor;
// Dispatcher API v2 is also used by clients that supply their own
// connection pools. Translate response callbacks into the same readable
// side as node:http and keep redirect, decoding and integrity handling shared.
function dispatch(agent, url, method, outgoing, payload, initial, signal, timing, upgrade) {
  const pairs = [];
  headers.original(listOf(outgoing, headers).data, false, (key, value) => {
    // The dispatcher owns wire framing for a streaming request.
    if (key !== 'transfer-encoding') pairs.push([key, value]);
  });
  const trailing = !url.search && url.href.split('#', 1)[0].endsWith('?');
  async function* chunks() {
    if (isStream(payload)) {
      for await (const chunk of payload) {
        if (!(chunk instanceof Uint8Array)) throw new TypeError('Received non-Uint8Array chunk');
        yield chunk;
      }
    } else yield payload;
  }
  const body = payload == null ? null : chunks();
  const options = {
    path: url.pathname + (trailing ? '?' : url.search), origin: url.origin, method, body,
    __mockAgentBodyForDispatch: body, headers: Object.fromEntries(pairs),
    maxRedirections: 0, upgrade,
  };
  // Dispatcher v2 exposes both the serialized iterator and source for
  // agents advertising isMockActive, including net-connect fallthrough.
  if (body && agent.isMockActive) {
    const source = initial.original ?? initial.source;
    options.body = source || (isStream(payload) ? payload : new Response(payload).body);
  }
  return new Promise((resolve, reject) => {
    let controller, incoming, finished = false;
    const finish = () => {
      finished = true;
      signal.removeEventListener('abort', abort);
    };
    const fail = cause => {
      if (finished) return;
      finish();
      const error = signal.aborted ? signal.reason
        : new TypeError(incoming ? 'terminated' : 'fetch failed', { cause });
      if (incoming) incoming.destroy(error);
      else reject(error);
    };
    const abort = () => {
      try { controller?.abort(signal.reason); }
      finally { fail(signal.reason); }
    };
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    const handler = {
      onRequestStart(current) {
        controller = current;
        if (signal.aborted) return abort();
        timing?.start();
      },
      onResponseStarted() { timing?.headers(); },
      onResponseStart(current, status, fields, statusText) {
        if (finished || incoming) return;
        if (status < 200) return timing?.interim();
        timing?.headers();
        incoming = new R.builtins.stream.Readable({
          read() { current.resume(); },
          destroy(error, next) {
            if (!finished) {
              finish();
              current.abort(error);
            }
            next(error);
          },
        });
        incoming.statusCode = status;
        incoming.statusMessage = statusText == null ? '' : String(statusText);
        incoming.rawHeaders = rawFields(current);
        // A dispatcher may complete synchronously before fetch installs
        // its stream reader. Preserve any error on the readable itself.
        incoming.on('error', () => {});
        resolve(incoming);
      },
      onResponseData(current, bytes) {
        if (!finished && incoming && !incoming.push(bytes)) current.pause();
      },
      onResponseEnd() {
        if (finished) return;
        if (!incoming) return fail(new Error('Missing response headers'));
        finish();
        incoming.push(null);
      },
      onResponseError(current, cause) { fail(cause); },
      onRequestUpgrade(current, status, fields, socket) {
        if (finished || incoming || upgrade !== 'websocket') return false;
        if (status !== 101 || socket.session != null) {
          fail(new TypeError('Expected a WebSocket HTTP/1.1 upgrade'));
          socket.destroy();
          return false;
        }
        const rawHeaders = rawFields(current);
        const statusMessage = R.builtins.http.STATUS_CODES[status];
        const headers = Object.fromEntries(responseHeaders({ rawHeaders }));
        finish();
        resolve({ socket, headers, rawHeaders, statusCode: status, statusMessage });
        return true;
      },
    };
    try { agent.dispatch(options, handler); }
    catch (cause) { fail(cause); }
  });
}
R.webSocketHeaders = (source, secure) => requestHeaders({ mode: 'websocket', cache: 'no-store' },
  source, 'GET', null, secure);
R.dispatchWebSocket = (agent, url, outgoing, signal) =>
  dispatch(agent, url, 'GET', outgoing, null, null, signal, undefined, 'websocket');
function send(url, method, fields, payload, initial, signal, timing, agent) {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.port && !core.allowedPort(Number(url.port))) throw new TypeError('fetch failed');
  if (agent !== undefined) return dispatch(agent, url, method, fields, payload, initial, signal, timing);
  const transport = url.protocol === 'https:' ? R.builtins.https : R.builtins.http;
  if (!transport?.request) R.unsupported('fetch ' + url.protocol);
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    timing?.start();
    // An array asks ClientRequest to send raw header pairs immediately,
    // bypassing automatic Host and framing. Keep duplicate Set-Cookie fields.
    const outgoingHeaders = Object.fromEntries(fields);
    const cookies = fields.getSetCookie();
    if (cookies.length > 1) outgoingHeaders['set-cookie'] = cookies;
    const outgoing = transport.request(url, { method, headers: outgoingHeaders, signal });
    if (timing) outgoing.on('information', timing.interim);
    outgoing.once('response', response => {
      timing?.headers();
      resolve(response);
    });
    outgoing.once('error', cause => {
      reject(signal.aborted ? signal.reason : new TypeError('fetch failed', { cause }));
    });
    if (isStream(payload)) upload(outgoing, payload).catch(error => outgoing.destroy(error));
    else outgoing.end(payload || undefined);
  });
}
function responseHeaders(incoming) {
  const list = new Headers();
  const raw = incoming.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) list.append(raw[i], raw[i + 1]);
  return list;
}
function deflateDecoder() {
  const zlib = R.builtins.zlib;
  if (!zlib?.createInflate || !zlib?.createInflateRaw) R.unsupported('fetch deflate');
  let codec;
  const output = new R.builtins.stream.Transform({
    transform(chunk, encoding, next) {
      if (!chunk.length) return next();
      if (!codec) {
        // HTTP deflate can be either a zlib wrapper or a raw DEFLATE stream.
        codec = (chunk[0] & 15) === 8 ? zlib.createInflate() : zlib.createInflateRaw();
        codec.on('data', bytes => {
          if (!output.push(bytes)) codec.pause();
        });
        codec.on('error', error => output.destroy(error));
      }
      codec.write(chunk, next);
    },
    flush(next) {
      if (!codec) return next();
      codec.once('end', next);
      codec.end();
    },
    destroy(error, next) {
      codec?.destroy();
      next(error);
    },
  });
  const read = output._read;
  output._read = function(size) {
    codec?.resume();
    read.call(this, size);
  };
  return output;
}
function responseBody(incoming, fields, signal, timing) {
  const decoders = [];
  if (!headers.decoders(fields.get('content-encoding') || '', decoder => decoders.push(decoder)))
    throw new TypeError('fetch failed', { cause: new Error('too many content-encodings in response') });
  let stream = incoming;
  for (const decoder of decoders) {
    if (decoder !== 'deflate' && typeof R.builtins.zlib?.[decoder] !== 'function')
      R.unsupported('fetch ' + decoder);
    const transform = decoder === 'deflate' ? deflateDecoder() : R.builtins.zlib[decoder]();
    stream.once('error', error => transform.destroy(error));
    stream = stream.pipe(transform);
  }
  const abort = () => stream.destroy(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const done = () => signal.removeEventListener('abort', abort);
  stream.once('close', done);
  stream.once('end', done);
  const body = R.builtins.stream.Readable.toWeb(stream);
  timing?.body(incoming, stream);
  return body;
}
async function verified(response, metadata) {
  // Integrity covers the decoded body. Do not expose any bytes to the
  // consumer before the complete response has been verified.
  const crypto = R.builtins.crypto;
  if (!crypto?.createHash || !crypto?.timingSafeEqual) R.unsupported('fetch integrity');
  if (!bodyRecord(response)) throw new TypeError('fetch failed');
  const data = await consume(response);
  const expected = [];
  const algorithm = core.integrity(metadata, value => expected.push(value));
  if (expected.length) {
    const digest = crypto.createHash(algorithm).update(data).digest('base64').replace(/=+$/, '');
    const bytes = Buffer.from(digest);
    for (const candidate of expected) {
      if (candidate.length === digest.length && crypto.timingSafeEqual(bytes, Buffer.from(candidate))) {
        bodies.set(response, { source: data, used: false });
        return response;
      }
    }
  }
  throw new TypeError('fetch failed', { cause: new Error('integrity mismatch') });
}
async function performFetch(input, init = undefined) {
  required(arguments, 1);
  const request = new Request(input, init);
  const { signal } = request;
  signal.throwIfAborted();
  const agent = dispatcherFor(requests.get(request).dispatcher);
  const finish = request.integrity ? result => verified(result, request.integrity) : result => result;
  let url = new URL(request.url);
  let method = request.method;
  if (url.protocol === 'data:') return finish(dataResponse(url, method));
  if (url.protocol === 'blob:') return finish(blobResponse(url, request));
  const timing = R.fetchTiming?.(url.href);
  const initial = bodyRecord(request);
  const streaming = initial != null && !initial.source;
  let payload;
  if (streaming) {
    initial.used = true;
    payload = initial.stream;
  } else {
    payload = initial && await consume(request);
  }
  let headers = new Headers(request.headers);
  for (let hop = 0; ; hop++) {
    const outgoing = requestHeaders(request, headers, method, payload, url.protocol === 'https:');
    const response = await send(url, method, outgoing, payload, initial, signal, timing, agent);
    try {
      signal.throwIfAborted();
      const status = response.statusCode;
      const received = responseHeaders(response);
      const nextMethod = core.redirect(status, method);
      const location = received.get('location');
      if (nextMethod && request.redirect !== 'manual') {
        if (request.redirect === 'error') throw new TypeError('fetch failed');
        if (location != null) {
          if (hop >= 20 || (isStream(payload) && status !== 303)) throw new TypeError('fetch failed');
          const next = new URL(location, url);
          const drop = method !== nextMethod;
          const filtered = redirectHeaders(headers, next.origin !== url.origin, drop);
          if (drop) payload = null;
          headers = filtered;
          method = nextMethod;
          url = next;
          timing?.redirect();
          response.resume();
          continue;
        }
      }
      let body = null;
      if (core.body(status, method)) body = responseBody(response, received, signal, timing);
      else {
        timing?.body(response, null);
        response.resume();
      }
      return finish(networkResponse(url, body, status, response.statusMessage, received, hop > 0));
    } catch (error) {
      response.destroy();
      throw error;
    }
  }
}
function fetch(input, init = undefined) {
  return performFetch(...arguments);
}
globalThis.fetch = fetch;
