// MoonBit handles format parsing and deep traversal. Keep objects, getters,
// symbols, and callback identity in the guest JS realm.
const U = R.utilsCore;
const tag = value => Object.prototype.toString.call(value).slice(8, -1);
const owns = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
function constructorOf(prototype) {
  for (let p = prototype; p; p = Object.getPrototypeOf(p)) {
    const desc = Object.getOwnPropertyDescriptor(p, 'constructor');
    if (typeof desc?.value === 'function') return desc.value;
  }
}
const codedErrors = new WeakSet();
R.isCodedError = error => codedErrors.has(error);
function codedDescription() { return `${this.name} [${this.code}]: ${this.message}`; }
function coded(error, code) {
  error.code = code;
  if (code !== 'ERR_INVALID_URL') {
    codedErrors.add(error);
    Object.defineProperty(error, 'toString', {
      value: codedDescription, writable: true, configurable: true
    });
  }
  return error;
}
function received(value) {
  if (value == null) return String(value);
  if (typeof value === 'object') {
    const name = constructorOf(Object.getPrototypeOf(value))?.name;
    return name ? 'an instance of ' + name : inspect(value, { depth: -1 });
  }
  if (typeof value === 'function') return 'function ' + value.name;
  if (typeof value === 'string') {
    const text = value.length > 28 ? value.slice(0, 25) + '...' : value;
    const quoted = text.includes("'") ? JSON.stringify(text) : "'" + text + "'";
    return 'type string (' + quoted + ')';
  }
  return 'type ' + typeof value + ' (' + inspect(value) + ')';
}
const invalidType = (name, type, value) => coded(
  new TypeError(`The "${name}" ${name.includes('.') ? 'property' : 'argument'} must be of type ${type}. Received ${received(value)}`),
  'ERR_INVALID_ARG_TYPE'
);
R.invalidArgType = invalidType;
R.codedError = coded;
R.received = received;
function requireFunction(value, name) {
  if (typeof value !== 'function') throw invalidType(name, 'function', value);
}
function requireString(value, name) {
  if (typeof value !== 'string') throw invalidType(name, 'string', value);
}

// Engine classification avoids Symbol.toStringTag getters and proxy traps.
// Keep the tag-based fallback for a JS-only embedding without native hooks.
const objectKind = H.objectKind || tag;
const types = {
  isArrayBufferView: ArrayBuffer.isView,
  isTypedArray: value => ArrayBuffer.isView(value) && objectKind(value) !== 'DataView',
  isAnyArrayBuffer: value => ['ArrayBuffer', 'SharedArrayBuffer'].includes(objectKind(value)),
  isArgumentsObject: value => objectKind(value) === 'Arguments',
  isNativeError: value => objectKind(value) === 'Error',
  isGeneratorFunction: value => /^(Async)?GeneratorFunction$/.test(objectKind(value)),
  isGeneratorObject: value => /^(Async)?Generator$/.test(objectKind(value)),
  isAsyncFunction: value => /^Async(Generator)?Function$/.test(objectKind(value)),
  isMapIterator: value => objectKind(value) === 'Map Iterator',
  isSetIterator: value => objectKind(value) === 'Set Iterator',
  isModuleNamespaceObject: value => objectKind(value) === 'Module',
  isBoxedPrimitive: value => value !== null && typeof value === 'object' &&
    ['Number', 'String', 'Symbol', 'BigInt', 'Boolean'].includes(objectKind(value))
};
for (const kind of [
  'ArrayBuffer', 'SharedArrayBuffer', 'Date', 'Map', 'Set', 'Promise', 'RegExp',
  'WeakMap', 'WeakSet', 'DataView', 'Uint8Array', 'Uint8ClampedArray', 'Uint16Array',
  'Uint32Array', 'Int8Array', 'Int16Array', 'Int32Array', 'BigInt64Array',
  'BigUint64Array', 'Float16Array', 'Float32Array', 'Float64Array'
]) {
  types['is' + kind] = value => objectKind(value) === kind;
}
for (const kind of ['Boolean', 'Symbol', 'Number', 'String', 'BigInt']) {
  types['is' + kind + 'Object'] = value => typeof value === 'object' && objectKind(value) === kind;
}
for (const kind of ['CryptoKey', 'KeyObject']) {
  types['is' + kind] = value => {
    if (kind === 'KeyObject' && R.keyObjects) return R.keyObjects.handles.has(value);
    if (kind === 'CryptoKey' && R.keyObjects?.isCryptoKey) return R.keyObjects.isCryptoKey(value);
    const ctor = R.builtins.crypto?.[kind] || globalThis[kind];
    return typeof ctor === 'function' && objectKind(value) !== 'Proxy' && value instanceof ctor;
  };
}
if (H.objectKind) {
  types.isProxy = value => objectKind(value) === 'Proxy' && !R.isEnvironmentView?.(value);
  types.isExternal = value => objectKind(value) === 'External' || typeof R.externalTokenId?.(value) === 'number';
}

const regexPalette = ['green', 'red', 'yellow', 'cyan', 'magenta'];
function highlightRegExp(text) {
  const palette = highlightRegExp.colors?.length ? highlightRegExp.colors : regexPalette;
  const pairs = palette.map(name => colors[name]).filter(Boolean);
  if (!pairs.length) throw new TypeError("Cannot read properties of undefined (reading '0')");
  return U.highlightRegExp(text,
    pairs.map(pair => '\x1b[' + pair[0] + 'm'), pairs.map(pair => '\x1b[' + pair[1] + 'm'));
}
highlightRegExp.colors = regexPalette.slice();
const styles = {
  special: 'cyan', number: 'yellow', bigint: 'yellow', boolean: 'yellow',
  undefined: 'grey', null: 'bold', string: 'green', symbol: 'green', date: 'magenta',
  regexp: highlightRegExp, module: 'underline'
};
const colors = Object.assign(Object.create(null), {
  reset: [0, 0], bold: [1, 22], dim: [2, 22], italic: [3, 23], underline: [4, 24],
  blink: [5, 25], inverse: [7, 27], hidden: [8, 28], strikethrough: [9, 29],
  doubleunderline: [21, 24]
});
const palette = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
function addPalette(bg, bright) {
  const first = (bg ? 40 : 30) + (bright ? 60 : 0);
  for (const [i, color] of palette.entries()) {
    const name = bright ? (i ? color + 'Bright' : 'gray') : color;
    const key = bg ? 'bg' + name[0].toUpperCase() + name.slice(1) : name;
    colors[key] = [first + i, bg ? 49 : 39];
  }
}
addPalette(false, false);
addPalette(true, false);
Object.assign(colors, { framed: [51, 54], overlined: [53, 55] });
addPalette(false, true);
addPalette(true, true);
for (const [alias, name] of Object.entries({
  grey: 'gray', blackBright: 'gray', bgGrey: 'bgGray', bgBlackBright: 'bgGray',
  faint: 'dim', crossedout: 'strikethrough', strikeThrough: 'strikethrough',
  crossedOut: 'strikethrough', conceal: 'hidden', swapColors: 'inverse', swapcolors: 'inverse',
  doubleUnderline: 'doubleunderline'
})) {
  Object.defineProperty(colors, alias, {
    configurable: true, get() { return colors[name]; }, set(value) { colors[name] = value; }
  });
}
// Console and REPL accept user-supplied output objects. Only styleText
// requires a Stream instance.
R.shouldColorize = stream => {
  if (process.env.FORCE_COLOR !== undefined && R.getColorDepth) return R.getColorDepth() > 2;
  return !!stream?.isTTY && (typeof stream.getColorDepth !== 'function' || stream.getColorDepth() > 2);
};
function streamColors(stream) {
  if (stream !== process.stdout && stream !== process.stderr &&
      ![R.builtins.stream, globalThis.ReadableStream, globalThis.WritableStream].some(
        type => typeof type === 'function' && stream instanceof type)) {
    throw coded(new TypeError('The "stream" argument must be an instance of ReadableStream, ' +
      'WritableStream, or Stream. Received ' + received(stream)), 'ERR_INVALID_ARG_TYPE');
  }
  const env = process.env;
  if (env.FORCE_COLOR !== undefined) {
    if (R.getColorDepth) return R.getColorDepth(env) > 1;
    return ['', 'true', '1', '2', '3'].includes(env.FORCE_COLOR);
  }
  if (env.NO_COLOR || env.NODE_DISABLE_COLORS || !stream.isTTY || env.TERM === 'dumb') return false;
  return typeof stream.getColorDepth !== 'function' || stream.getColorDepth() > 1;
}
function styleText(format, text, options) {
  if (options === undefined) options = {};
  requireString(text, 'text');
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw invalidType('options', 'object', options);
  }
  if (options.validateStream !== undefined && typeof options.validateStream !== 'boolean') {
    throw invalidType('options.validateStream', 'boolean', options.validateStream);
  }
  const enabled = options.validateStream === false || streamColors(options.stream ?? process.stdout);
  const starts = [], ends = [];
  for (const name of Array.isArray(format) ? format : [format]) {
    if (name === 'none') continue;
    const hex = typeof name === 'string' && name.startsWith('#');
    const pair = hex ? [U.hexColor(name), 39] : typeof name === 'string' && colors[name];
    if (!pair || pair[0] === '') {
      const valid = hex ? 'a valid hex color (#RGB or #RRGGBB)' :
        'one of: ' + Object.getOwnPropertyNames(colors).map(k => "'" + k + "'").join(', ');
      throw coded(new TypeError(`The argument 'format' must be ${valid}. Received ${inspect(name)}`),
        'ERR_INVALID_ARG_VALUE');
    }
    starts.push(String(pair[0]));
    ends.push(String(pair[1]));
  }
  return enabled && starts.length ? U.style(text, starts, ends) : text;
}
function stripVTControlCharacters(text) {
  requireString(text, 'str');
  return text.replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:[\x07\x9c]|\x1b\\)|\x1b\][0-?]+[ -\/]*[@-~]|(?:\x1b\[|\x9b)[0-?]*[ -\/]*[@-~]|\x1b[@-Z\\^_]/g, '');
}
const customInspect = Symbol.for('nodejs.util.inspect.custom');
const omitErrorStack = Symbol('omitErrorStack');
const inspectDefaults = {
  showHidden: false, depth: 2, colors: false, customInspect: true, showProxy: false,
  maxArrayLength: 100, maxStringLength: 10000, breakLength: 80, compact: 3,
  sorted: false, getters: false, numericSeparator: false
};
const numeric = value => Object.is(value, -0) ? '-0' : String(value);
// QuickJS concatenates strings eagerly. Delay copying long multilines until
// their outermost property has been rendered. Keep the exact length so the
// per-indentation expansion budget has the same behavior for either form.
class InspectParts {
  constructor(parts, length) {
    this.parts = parts;
    this.length = length;
  }
  static flatten(item) {
    if (typeof item === 'string' || !(item instanceof InspectParts)) return item;
    const out = [], pending = [item];
    while (pending.length) {
      const next = pending.pop();
      if (typeof next === 'string') out.push(next);
      else for (let i = next.parts.length - 1; i >= 0; i--) pending.push(next.parts[i]);
    }
    return out.join('');
  }
}
function stylizeWithColor(str, kind) {
  const style = styles[kind];
  if (!style) return str;
  return typeof style === 'function' ? style(str) : styleText(style, str, { validateStream: false });
}

function inspect(value, options, depth = undefined, color = undefined) {
  const cfg = Object.assign({}, inspectDefaults, typeof options === 'boolean'
    ? { showHidden: options, depth: depth ?? 2, colors: !!color } : options);
  const active = new Map();
  const indents = Object.create(null);
  let references = 0, currentDepth = -1;
  let overLimit;
  const stylize = cfg.colors ? stylizeWithColor : str => str;
  const maxItems = Math.max(0, Math.min(0xffffffff, cfg.maxArrayLength ?? Infinity));
  const propertyName = (key, hidden) => {
    let name;
    if (typeof key === 'symbol') name = stylize(U.symbol(String(key)), 'symbol');
    else if (key === '__proto__') name = "['__proto__']";
    else if (/^[a-z_$][a-z0-9_$]*$/i.test(key)) name = stylize(key, 'name');
    else name = stylize(U.quote(key), 'string');
    return hidden ? '[' + name + ']' : name;
  };
  const visible = text => cfg.colors ? stripVTControlCharacters(text) : text;
  const cells = text => R.readlineCore.position(visible(text), 0, 8)[0];
  // Leave the stored stacks untouched. A cause can share a run of frames
  // with the outer error, even when their leading and trailing frames differ.
  function groupCauseFrames(error, stack, at) {
    let inner;
    try {
      const cause = error.cause;
      if (types.isNativeError(cause) || cause instanceof Error) inner = cause.stack;
    } catch { return stack; }
    const start = typeof inner === 'string' ? inner.indexOf('\n    at') : -1;
    if (start < 0) return stack;
    const frames = stack.slice(at + 1).split('\n');
    const previous = inner.slice(start + 1).split('\n');
    const first = new Map();
    previous.forEach((line, index) => { if (!first.has(line)) first.set(line, index); });
    for (let i = 0; i + 3 < frames.length; i++) {
      const j = first.get(frames[i]);
      if (j === undefined) continue;
      let length = 1;
      while (i + length < frames.length && frames[i + length] === previous[j + length]) length++;
      if (length < 4) continue;
      const count = length - 2;
      const summary = '    ... ' + count + ' lines matching cause stack trace ...';
      frames.splice(i + 1, count, stylize(summary, 'undefined'));
      return stack.slice(0, at + 1) + frames.join('\n');
    }
    return stack;
  }
  function colorFrames(stack, frame) {
    let cwd, url;
    try { cwd = process.cwd(); } catch {}
    const lines = stack.slice(frame + 1).split('\n');
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];
      const core = /^    at (?:[^/\\(]+ \()?node:([^:]+):\d+:\d+\)?$/.exec(line);
      if (core && (core[1].startsWith('internal/node.mbt/') || Object.hasOwn(R.builtins, core[1]))) {
        lines[i] = stylize(line, 'undefined');
        continue;
      }
      line = line.replace(/([\\/]node_modules[\\/])((?:@[^\\/]+[\\/])?[^\\/]+)/g,
        (_, prefix, name) => prefix + stylize(name, 'module'));
      if (cwd) {
        let start = line.indexOf(cwd);
        let end = start + cwd.length + 1;
        if (start < 0) {
          url ??= pathToFileURL(cwd).href;
          start = line.indexOf(url);
          end = start + url.length + 1;
        } else if (start >= 7 && line.slice(start - 7, start) === 'file://') {
          start -= 7;
        }
        if (start >= 0) {
          const parens = line[start - 1] === '(';
          if (parens) start--;
          const close = parens && line.endsWith(')');
          line = line.slice(0, start) + stylize(line.slice(start, end), 'undefined') +
            line.slice(end, close ? -1 : undefined) + (close ? stylize(')', 'undefined') : '');
        }
      }
      lines[i] = line;
    }
    return stack.slice(0, frame + 1) + lines.join('\n');
  }
  function displayError(error, ctor, kind, padding, child) {
    let keys = Reflect.ownKeys(error);
    if (!cfg.showHidden) keys = keys.filter(key => Object.prototype.propertyIsEnumerable.call(error, key));
    else if (types.isNativeError(error) && keys.indexOf('stack') > 0) {
      // QuickJS installs its stack accessor after the other native fields.
      keys.splice(keys.indexOf('stack'), 1);
      keys.unshift('stack');
    }
    let raw, stack, message, label;
    if (!cfg[omitErrorStack]) {
      try { raw = error.stack; } catch {}
    }
    try {
      if (typeof raw === 'string' && raw) {
        // QuickJS parser errors can have a backtrace with no header.
        stack = raw.startsWith('    at ') ? errorDescription(error) + '\n' + raw.trimEnd() : raw;
      } else {
        stack = errorDescription(error);
        if (raw) {
          const { compact, depth } = cfg;
          const reference = active.get(error);
          try {
            cfg.compact = compact === true;
            cfg.depth = null;
            stack += '\n    ' + child(raw, 4);
          } finally {
            cfg.compact = compact;
            cfg.depth = depth;
            active.set(error, reference);
          }
        }
      }
    } catch { return [Object.prototype.toString.call(error), keys]; }

    // Keep enumerable name/message fields when they carry additional data.
    const hidden = new Set();
    hidden.add('stack');
    try {
      message = error.message;
      if (typeof message !== 'string' || stack.includes(message)) hidden.add('message');
    } catch {}
    try {
      label = error.name;
      if (typeof label !== 'string' || stack.includes(label)) hidden.add('name');
    } catch {}
    if (!cfg.showHidden) keys = keys.filter(key => !hidden.has(key));
    const include = key => { if (owns(error, key) && !keys.includes(key)) keys.push(key); };
    include('cause');
    try { if (Array.isArray(error.errors)) include('errors'); } catch {}
    include('error');
    include('suppressed');

    label ??= 'Error';
    const tagged = kind !== 'Error' && kind !== 'Object' && kind !== ctor && !keys.includes(Symbol.toStringTag);
    const title = tagged ? ctor + ' [' + kind + ']' : ctor;
    if (typeof label !== 'string') {
      const text = String(label);
      stack = stack.replace(text, () => text + ' [' + title + ']');
    } else if (label.endsWith('Error') && stack.startsWith(label) &&
               (!stack[label.length] || stack[label.length] === ':' || stack[label.length] === '\n')) {
      const heading = Object.getPrototypeOf(error) === null ? '[' + label + ': null prototype]' :
        title.includes(label) ? title : title + ' [' + label + ']';
      stack = heading + stack.slice(label.length);
    }
    const position = typeof message === 'string' && message ? stack.indexOf(message) : -1;
    const frame = stack.indexOf('\n    at', position < 0 ? 0 : position + message.length);
    stack = frame < 0 ? '[' + stack + ']' : groupCauseFrames(error, stack, frame);
    if (cfg.colors && frame >= 0) stack = colorFrames(stack, frame);
    if (padding) stack = stack.replaceAll('\n', '\n' + ' '.repeat(padding));
    return [stack, keys];
  }
  function print(v, level, proxy = false, padding = level * 2) {
    if (v === null) return stylize('null', 'null');
    const type = typeof v;
    if (type === 'string') {
      const n = cfg.maxStringLength ?? Infinity;
      const extra = v.length - n;
      const preview = extra > 0 ? v.slice(0, n) : v;
      const literal = part => part.isWellFormed() ? U.quote(part) :
        U.quote(part.replace(/[\uD800-\uDFFF]/gu, c => '\\u' + c.charCodeAt(0).toString(16)))
          .replace(/\\\\u(d[89a-f][0-9a-f]{2})/gi, '\\u$1');
      const quote = part => stylize(literal(part), 'string');
      const quoted = cfg.compact !== true && preview.length + 4 + padding > cfg.breakLength &&
        preview.includes('\n') ? preview.split(/(?<=\n)/).map(quote).join(' +\n' + '  '.repeat(level + 1)) :
        quote(preview);
      return quoted +
        (extra > 0 ? `... ${extra} more character${extra === 1 ? '' : 's'}` : '');
    }
    if (type === 'number' || type === 'bigint') {
      let text = numeric(v);
      if (cfg.numericSeparator && !/[eE]/.test(text)) {
        const parts = text.split('.');
        const whole = parts[0], fraction = parts[1];
        text = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '_') +
          (fraction ? '.' + fraction.replace(/\d{3}(?=\d)/g, '$&_') : '');
      }
      return stylize(text + (type === 'bigint' ? 'n' : ''), type);
    }
    if (type !== 'object' && type !== 'function') return stylize(String(v), type);
    const externalId = R.externalTokenId?.(v);
    if (typeof externalId === 'number') return stylize('[External: ' + externalId.toString(16) + ']', 'special');
    if (active.has(v)) {
      if (!active.get(v)) active.set(v, ++references);
      return stylize(`[Circular *${active.get(v)}]`, 'special');
    }
    if (!proxy && types.isProxy?.(v)) {
      if (H.proxyRevoked?.(v)) return stylize('<Revoked Proxy>', 'special');
      if (!cfg.showProxy) return 'Proxy(' + InspectParts.flatten(print(v, level, true, padding)) + ')';
    }
    const remaining = cfg.depth === null ? null : cfg.depth - level;
    if (cfg.customInspect && typeof v[customInspect] === 'function' &&
        v[customInspect] !== inspect && v !== Object.getOwnPropertyDescriptor(v, 'constructor')?.value?.prototype) {
      const inspected = v[customInspect](remaining, { ...cfg, stylize }, inspect);
      if (inspected !== v) {
        if (typeof inspected !== 'string') return print(inspected, level, false, padding);
        return padding ? inspected.replaceAll('\n', '\n' + ' '.repeat(padding)) : inspected;
      }
    }
    // Ordinary QuickJS bytecode, C and bound functions all share the
    // callable brand even when the native hook has no more specific tag.
    const engineKind = objectKind(v);
    const nativeKind = type === 'function' && engineKind === 'Object' ? 'Function' : engineKind;
    const kind = nativeKind === 'Object' ? 'Object' : tag(v);
    // A non-iterable array renders as an ordinary object. An own
    // Symbol.iterator property counts even if its value is undefined.
    const array = Array.isArray(v) && (Symbol.iterator in v || Object.getPrototypeOf(v) === null);
    const typed = types.isTypedArray(v);
    const groups = nativeKind === 'Set' || nativeKind === 'Map';
    const iterator = nativeKind === 'Map Iterator' || nativeKind === 'Set Iterator';
    const proto = Object.getPrototypeOf(v);
    const ctor = (proto ? constructorOf(proto)?.name : H.constructorName?.(v)) || kind;
    const name = kind === 'Promise' && ctor !== 'Promise' ? ctor + ' [Promise]'
      : nativeKind === 'Object' && R.temporalInspectName ? R.temporalInspectName(v, proto, ctor, cfg.showHidden)
      : ctor;
    if (remaining !== null && remaining < 0 && type !== 'function' &&
        !['Date', 'RegExp', 'Error'].includes(kind) && !types.isBoxedPrimitive(v)) {
      if (iterator) return stylize('[Object [' + nativeKind + ']]', 'special');
      const nonempty = ((array || typed) && v.length) || (groups && v.size) ||
        ['ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'Promise', 'WeakMap', 'WeakSet'].includes(kind) ||
        Reflect.ownKeys(v).some(k => cfg.showHidden || Object.prototype.propertyIsEnumerable.call(v, k));
      if (nonempty) return stylize(`[${name}${proto ? '' : ': null prototype'}]`, 'special');
    }
    active.set(v, 0);
    let prefix = '', braces = array || typed ? '[]' : '{}', standalone = false, errorKeys;
    let entries = [], numericItems = true, deepest = level;
    const child = (x, offset = 2, defer = false) => {
      currentDepth = level;
      let result;
      try { result = print(x, level + 1, false, padding + offset); }
      catch (error) {
        if (!(error instanceof RangeError) || error.message !== 'Maximum call stack size exceeded') throw error;
        active.delete(x);
        const label = objectKind(x) || 'Object';
        return stylize(`[${label}: Inspection interrupted prematurely. Maximum call stack size exceeded.]`, 'special');
      }
      deepest = Math.max(deepest, currentDepth);
      return defer ? result : InspectParts.flatten(result);
    };
    if (array || typed) {
      if (typed || name !== 'Array') prefix = `${name}(${v.length}) `;
      if (typed && name !== nativeKind) prefix += '[' + nativeKind + '] ';
      let cursor = 0;
      const add = item => {
        if (typeof item !== 'number' && typeof item !== 'bigint') numericItems = false;
        entries.push(child(item));
      };
      const holes = end => {
        const count = end - cursor;
        if (count) {
          numericItems = false;
          entries.push(`<${count} empty item${count === 1 ? '' : 's'}>`);
        }
        cursor = end;
      };
      // Skip sparse ranges by jumping to the next own index. A hole range
      // counts as a single visible entry toward maxArrayLength.
      while (cursor < v.length && entries.length < maxItems && owns(v, cursor)) {
        add(v[cursor++]);
      }
      if (cursor < v.length && entries.length < maxItems) {
        const keys = Object.keys(v);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          const n = key >>> 0;
          if (String(n) !== key || n >= v.length || n < cursor) continue;
          holes(n);
          if (entries.length >= maxItems) break;
          add(v[cursor++]);
          if (entries.length >= maxItems) break;
        }
        if (entries.length < maxItems) holes(v.length);
      }
      if (cursor < v.length) entries.push(`... ${v.length - cursor} more item${v.length - cursor === 1 ? '' : 's'}`);
    } else if ((groups || iterator) && H.previewEntries) {
      const preview = H.previewEntries(v, maxItems);
      const items = preview[0], pairs = preview[1], total = preview[2];
      prefix = iterator ? '[' + (pairs ? nativeKind.replace('Iterator', 'Entries') : nativeKind) + '] ' :
        `${name}(${total}) `;
      for (let i = 0; i < items.length; i++) {
        const entry = items[i];
        if (!pairs) entries.push(child(entry));
        else if (iterator) entries.push('[ ' + child(entry[0]) + ', ' + child(entry[1]) + ' ]');
        else entries.push(child(entry[0]) + ' => ' + child(entry[1]));
      }
      if (total > items.length) {
        const n = total - items.length;
        entries.push(`... ${n} more item${n === 1 ? '' : 's'}`);
      }
      if (iterator && cfg.showHidden && !owns(v, Symbol.toStringTag)) {
        entries.push('[Symbol(Symbol.toStringTag)]: ' + child(nativeKind));
      }
    } else if (groups) {
      prefix = `${name}(${v.size}) `;
      for (const entry of v) {
        if (entries.length === maxItems) {
          entries.push(`... ${v.size - entries.length} more item${v.size - entries.length === 1 ? '' : 's'}`);
          break;
        }
        entries.push(kind === 'Set' ? child(entry) : child(entry[0]) + ' => ' + child(entry[1]));
      }
    } else if (kind === 'Promise' && H.promiseState) {
      prefix = name + ' ';
      const state = H.promiseState(v);
      if (state === 'pending') entries.push(stylize('<pending>', 'special'));
      else entries.push((state === 'rejected' ? stylize('<rejected>', 'special') + ' ' : '') +
        child(H.promiseResult(v)));
    } else if (kind === 'WeakMap' || kind === 'WeakSet') {
      prefix = name + ' ';
      entries.push(stylize('<items unknown>', 'special'));
    } else if (type === 'function') {
      const isClass = /^class\b/.test(Function.prototype.toString.call(v));
      prefix = stylize(isClass ? `[class ${v.name || '(anonymous)'}]` :
        `[${kind}${v.name ? ': ' + v.name : ' (anonymous)'}]`, 'special');
      standalone = true;
    } else if (kind === 'Date' || kind === 'RegExp') {
      prefix = name === kind ? '' : name + ' ';
      prefix += kind === 'Date' ? stylize(isNaN(Date.prototype.valueOf.call(v)) ?
        'Invalid Date' : Date.prototype.toISOString.call(v), 'date') :
        stylize(RegExp.prototype.toString.call(v), 'regexp');
      standalone = true;
    } else if (types.isNativeError(v) || v instanceof Error) {
      const rendered = displayError(v, name, kind, padding, child);
      prefix = rendered[0];
      errorKeys = rendered[1];
      standalone = true;
    } else if (types.isBoxedPrimitive(v)) {
      prefix = `[${kind}: ${child(globalThis[nativeKind].prototype.valueOf.call(v))}]`;
      standalone = true;
    } else if (urls.has(v)) {
      const href = v.href;
      if (typeof href === 'string') {
        prefix = href;
        standalone = true;
      } else prefix = name + (name === 'URL' ? ' ' : ' [URL] ');
    } else if (kind === 'DataView') {
      prefix = name + ' ';
      const backing = R.viewStore(v);
      let offset, length = 0;
      try { [offset, length] = R.viewRange(v); } catch { /* detached or out of bounds */ }
      entries.push(stylize('[byteLength]', 'string') + ': ' + child(length),
                   stylize('[byteOffset]', 'string') + ': ' + child(offset),
                   stylize('[buffer]', 'string') + ': ' + child(backing));
    } else if (kind === 'ArrayBuffer' || kind === 'SharedArrayBuffer') {
      prefix = kind + ' ';
      // A bounded preview does not need a view over the whole allocation.
      const length = R.storeLength(v);
      let bytes;
      try { bytes = new Uint8Array(v, 0, Math.min(length, maxItems)); } catch { /* detached */ }
      if (bytes) {
        const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0'));
        const extra = length - bytes.length;
        if (extra) hex.push('... ' + extra + (extra === 1 ? ' more byte' : ' more bytes'));
        entries.push(stylize('[Uint8Contents]', 'special') + ': <' + hex.join(' ') + '>');
      } else {
        entries.push('(detached)');
      }
      entries.push(stylize('[byteLength]', 'string') + ': ' + child(length));
    } else if (types.isArgumentsObject(v)) {
      prefix = '[Arguments] ';
    } else if (!proto) {
      prefix = `[${name}: null prototype] `;
    } else if (name !== 'Object') {
      prefix = name + ' ';
    }
    const properties = errorKeys ?? (typed && H.viewKeys ? H.viewKeys(v, true, !cfg.showHidden) : Reflect.ownKeys(v));
    const inherited = new Map();
    if (cfg.showHidden && (nativeKind === 'Object' || kind === 'SharedArrayBuffer') && !typed && !array) {
      // Only inspect data and accessors. Invoking an inherited getter must
      // use the inspected instance as its receiver.
      for (let p = proto, depth = 0; p && p !== Object.prototype && depth < 3;
          p = Object.getPrototypeOf(p), depth++) {
        const keys = Reflect.ownKeys(p);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          if (key === 'constructor' || inherited.has(key) || owns(v, key)) continue;
          const desc = Object.getOwnPropertyDescriptor(p, key);
          if (desc && typeof desc.value !== 'function') {
            inherited.set(key, desc);
            properties.push(key);
          }
        }
      }
    }
    const defer = !cfg.sorted && cfg.compact !== true && !array && !typed;
    let multiline = false;
    for (let i = 0; i < properties.length; i++) {
      const key = properties[i];
      if ((array || typed || kind === 'String') && typeof key === 'string' &&
          String(key >>> 0) === key && +key < v.length) continue;
      const desc = inherited.get(key) || Object.getOwnPropertyDescriptor(v, key);
      if (!desc || (!desc.enumerable && !cfg.showHidden && !errorKeys)) continue;
      const label = propertyName(key, !desc.enumerable);
      numericItems = false;
      const longProperty = cfg.compact === true && owns(desc, 'value') && desc.value !== undefined;
      let text;
      if (owns(desc, 'value')) {
        let item = desc.value;
        const assertionDetail = (key === 'actual' || key === 'expected') &&
          types.isNativeError(v) && v instanceof AssertionError;
        if (assertionDetail && typeof item === 'string') {
          // Keep the actual properties intact. Only the inspection preview
          // uses the assertion reporter's shorter string and line limits.
          if (item.length > 512) item = item.slice(0, -512) + '...';
          const lines = item.split('\n', 11);
          if (lines.length > 10) item = lines.slice(0, 10).join('\n') + '\n...';
        }
        text = assertionDetail && item && typeof item === 'object' ?
          inspect(item, { ...cfg, depth: -1, customInspect: false }) : child(item, longProperty ? 3 : 2, defer);
      } else {
        const which = desc.get ? (desc.set ? 'Getter/Setter' : 'Getter') : 'Setter';
        const call = cfg.getters === true || (cfg.getters === 'get' && !desc.set) ||
          (cfg.getters === 'set' && desc.set);
        if (call && desc.get) {
          try {
            const item = v[key];
            text = item && (typeof item === 'object' || typeof item === 'function') ?
              `[${which}] ${child(item)}` : `[${which}: ${child(item)}]`;
          }
          catch (e) { text = `[${which}: <Inspection threw (${e.message})>]`; }
        } else text = stylize('[' + which + ']', 'special');
      }
      const join = longProperty && cells(text) > cfg.breakLength ? '\n' + ' '.repeat(padding + 3) : ' ';
      const title = label + ':' + join;
      if (typeof text !== 'string' && text instanceof InspectParts) {
        multiline = true;
        entries.push(new InspectParts([title, text], title.length + text.length));
      } else entries.push(title + text);
    }
    if (cfg.sorted && !typed && !array) entries.sort(typeof cfg.sorted === 'function' ? cfg.sorted : undefined);
    const ref = active.get(v);
    active.delete(v);
    if (ref) prefix = stylize(`<ref *${ref}> `, 'special') + prefix;
    if (standalone) {
      if (!entries.length) return prefix;
      prefix += ' ';
    }
    if (!entries.length) return prefix + (iterator ? '{  }' : braces);
    currentDepth = deepest;
    const measured = text => {
      overLimit ||= U.inspectBudget();
      if (overLimit(padding, text.length)) cfg.depth = -1;
      return text;
    };
    const { line, gap, close } = indents[padding] ??= {
      line: '\n' + ' '.repeat(padding + 2), gap: ',\n' + ' '.repeat(padding + 2),
      close: '\n' + ' '.repeat(padding)
    };
    if (cfg.compact === true) {
      const width = entries.reduce((n, item) => n + visible(item).length, entries.length);
      const open = standalone ? braces[0] + ' ' + prefix.slice(0, -1) : prefix + braces[0];
      const short = !prefix.includes('\n') && width <= cfg.breakLength &&
        (cfg.breakLength !== Infinity || !entries.some(item => item.includes('\n')));
      const first = short || !prefix ? ' ' : line;
      return measured(open + first + entries.join(short ? ', ' : ',' + line) + ' ' + braces[1]);
    }
    const n = entries.length;
    if ((array || typed) && n > 6 && typeof cfg.compact === 'number' && cfg.compact > 0) {
      const count = n > maxItems ? n - 1 : n;
      entries = U.inspectRows(entries, entries.slice(0, count).map(cells),
        count, cfg.breakLength - padding, cfg.compact, numericItems);
    }
    // Numeric compactness counts nested non-empty objects and reserves nine
    // UTF-16 code units beyond the single-line rendering. A standalone base
    // (e.g. a RegExp) is measured before its separating space is added.
    if (!multiline && n === entries.length && deepest - level < cfg.compact && !prefix.includes('\n')) {
      const content = entries.join(', ');
      const width = padding + prefix.length + 4 + visible(content).length;
      if (!content.includes('\n') && width + (standalone ? 8 : 9) <= cfg.breakLength)
        return measured(prefix + braces[0] + ' ' + content + ' ' + braces[1]);
    }
    if (multiline || entries.some(item => item.length > 4096)) {
      const parts = [prefix, braces[0], line];
      let length = prefix.length + 2 + line.length + close.length;
      for (let i = 0; i < entries.length; i++) {
        if (i) {
          length += gap.length;
          parts.push(gap);
        }
        length += entries[i].length;
        parts.push(entries[i]);
      }
      parts.push(close, braces[1]);
      return measured(new InspectParts(parts, length));
    }
    return measured(prefix + braces[0] + line + entries.join(gap) + close + braces[1]);
  }
  return InspectParts.flatten(print(value, 0));
}
Object.assign(inspect, { custom: customInspect, colors, styles });
Object.defineProperty(inspect, 'defaultOptions', {
  enumerable: true,
  get: () => inspectDefaults,
  set: options => Object.assign(inspectDefaults, options)
});

// Inspect measures a flat string. Readline handles tabs and line breaks
// separately when positioning its cursor. Both use the same cell widths.
function getStringWidth(text, removeControlChars = true) {
  if (removeControlChars) text = stripVTControlCharacters(text);
  let width = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 127) {
      const rest = text.slice(i).normalize('NFC').replace(/[\t\n]/g, '');
      return width + R.readlineCore.position(rest, 0, 8)[0];
    }
    if (code >= 32) width++;
  }
  return width;
}
function isZeroWidthCodePoint(code) {
  return code <= 31 || (code >= 127 && code <= 159) ||
    (code >= 0x300 && code <= 0x36f) || (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x20d0 && code <= 0x20ff) || (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xfe20 && code <= 0xfe2f) || (code >= 0xe0100 && code <= 0xe01ef);
}
function identicalSequenceRange(left, right) {
  for (let start = 0; start + 3 < left.length; start++) {
    const at = right.indexOf(left[start]);
    if (at < 0) continue;
    let size = 1;
    while (start + size < left.length && at + size < right.length &&
           left[start + size] === right[at + size]) size++;
    if (size >= 4) return [size, start];
  }
  return [0, 0];
}
R.internalInspect = {
  identicalSequenceRange, inspect, inspectDefaultOptions: inspectDefaults, stylizeWithColor,
  format, formatWithOptions, getStringWidth, stripVTControlCharacters, isZeroWidthCodePoint,
};

function formatWithOptions(options, ...args) {
  if (options === null || typeof options !== 'object') throw invalidType('inspectOptions', 'object', options);
  const normal = x => typeof x === 'string' ? x : inspect(x, options);
  const numberText = x => inspect(x, { ...options, colors: false });
  if (typeof args[0] !== 'string') return args.map(normal).join(' ');
  return U.format(args[0], args.length - 1, (index, spec) => {
    const value = args[index + 1];
    switch (spec) {
      case 's':
        if (types.isProxy?.(value) && H.proxyRevoked?.(value)) return '<Revoked Proxy>';
        if (typeof value === 'number' || typeof value === 'bigint') return numberText(value);
        if (value && typeof value[Symbol.toPrimitive] === 'function' && !(value instanceof Date)) return String(value);
        if (value && typeof value === 'object' && (
          typeof value.toString !== 'function' || value.toString === Object.prototype.toString ||
          value.toString === Array.prototype.toString && Array.isArray(value) ||
          value instanceof Error || value instanceof Date
        )) return inspect(value, { ...options, colors: false, depth: 0, compact: 3 });
        return String(value);
      case 'd':
      case 'i':
      case 'f':
        if (typeof value === 'symbol') return 'NaN';
        if (typeof value === 'bigint' && spec !== 'f') return numberText(value);
        return numberText(spec === 'd' ? Number(value) : spec === 'i' ? parseInt(value) : parseFloat(value));
      case 'j':
        try { return String(JSON.stringify(value)); }
        catch (e) {
          if (e instanceof TypeError && /circular|cyclic/i.test(e.message)) return '[Circular]';
          throw e;
        }
      case 'c': return '';
      case 'o': return inspect(value, { ...options, showHidden: true, showProxy: true, depth: 4 });
      case 'O': return inspect(value, options);
      default: return normal(value);
    }
  });
}
function format(...args) {
  args.unshift({});
  return Reflect.apply(formatWithOptions, undefined, args);
}

function inherits(ctor, superCtor) {
  if (ctor == null) throw invalidType('ctor', 'function', ctor);
  if (superCtor == null) throw invalidType('superCtor', 'function', superCtor);
  if (superCtor.prototype === undefined) throw invalidType('superCtor.prototype', 'object', superCtor.prototype);
  Object.defineProperty(ctor, 'super_', { value: superCtor, writable: true, configurable: true });
  Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
}
function copyCallable(source, target, callback = false) {
  if (!callback) Object.setPrototypeOf(target, Object.getPrototypeOf(source));
  const descriptors = Object.getOwnPropertyDescriptors(source);
  if (callback) {
    if (Number.isInteger(descriptors.length?.value)) descriptors.length.value++;
    if (typeof descriptors.name?.value === 'string') descriptors.name.value += 'Callbackified';
  }
  // "caller" and "arguments" can be non-configurable on ordinary functions.
  for (const key of Reflect.ownKeys(descriptors)) {
    if (Object.getOwnPropertyDescriptor(target, key)?.configurable !== false) {
      Object.defineProperty(target, key, descriptors[key]);
    }
  }
  return target;
}
// Internal consumers can name multiple callback results without changing
// the public promisify.custom override or wrapping each API twice.
const customPromisifyArgs = Symbol('customPromisifyArgs');
R.internalUtil = {
  customInspectSymbol: customInspect,
  customPromisifyArgs,
  pendingDeprecate(fn, message, code) {
    return deprecationWrapper(fn, message, code, false, true);
  }
};
function promisify(original) {
  requireFunction(original, 'original');
  const key = promisify.custom;
  const custom = original[key];
  if (custom !== undefined) requireFunction(custom, 'util.promisify.custom');
  const names = custom ? undefined : original[customPromisifyArgs];
  const result = custom || copyCallable(original, function (...args) {
    return new Promise((resolve, reject) => {
      const callback = (err, ...values) => {
        if (err) { reject(err); return; }
        if (names && values.length > 1) {
          const object = {};
          for (let i = 0; i < names.length; i++) {
            Object.defineProperty(object, names[i], {
              value: values[i], configurable: true, enumerable: true, writable: true
            });
          }
          resolve(object);
        } else resolve(values[0]);
      };
      const returned = Reflect.apply(original, this, [...args, callback]);
      if (types.isPromise(returned) && !process.noDeprecation) {
        process.emitWarning('Calling promisify on a function that returns a Promise is likely a mistake.',
          'DeprecationWarning', 'DEP0174');
      }
    });
  });
  Object.defineProperty(result, key, { value: result, configurable: true });
  return result;
}
promisify.custom = Symbol.for('nodejs.util.promisify.custom');
function callbackify(original) {
  requireFunction(original, 'original');
  return copyCallable(original, function (...args) {
    const cb = args.pop();
    if (typeof cb !== 'function') throw coded(new TypeError(
      'The last argument must be of type function. Received ' + received(cb)), 'ERR_INVALID_ARG_TYPE');
    Reflect.apply(original, this, args).then(
      value => process.nextTick(() => cb.call(this, null, value)),
      reason => process.nextTick(() => cb.call(this, reason || Object.assign(
        coded(new Error('Promise was rejected with falsy value'), 'ERR_FALSY_VALUE_REJECTION'),
        { reason }
      )))
    );
  }, true);
}
const deprecationCodes = new Set();
function deprecate(fn, message, code, { modifyPrototype = true } = {}) {
  return deprecationWrapper(fn, message, code, modifyPrototype, false);
}
function deprecationWrapper(fn, message, code, modifyPrototype, pending) {
  requireFunction(fn, 'fn');
  if (code !== undefined) requireString(code, 'code');
  let warned = false;
  function deprecated(...args) {
    if (!warned && !process.noDeprecation && (!pending || R.pendingDeprecation)) {
      warned = true;
      if (code === undefined || !deprecationCodes.has(code)) {
        if (code !== undefined) deprecationCodes.add(code);
        process.emitWarning(message, 'DeprecationWarning', code, deprecated);
      }
    }
    return new.target && !pending ? Reflect.construct(fn, args, new.target) : Reflect.apply(fn, this, args);
  }
  if (modifyPrototype || pending)
    Object.defineProperty(deprecated, 'length', Object.getOwnPropertyDescriptor(fn, 'length') || {});
  if (modifyPrototype) {
    Object.setPrototypeOf(deprecated, fn);
    if (fn.prototype) deprecated.prototype = fn.prototype;
  }
  return deprecated;
}
function debuglog(section, callback) {
  const name = String(section).toUpperCase();
  const enabled = (process.env.NODE_DEBUG || '').split(',').some(pattern =>
    pattern && new RegExp('^' + pattern.replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i').test(name));
  let notified = false;
  const log = (...args) => {
    if (!notified && callback) { notified = true; callback(log); }
    if (enabled) process.stderr.write(`${name} ${process.pid}: ${format(...args)}\n`);
  };
  Object.defineProperty(log, 'enabled', { get: () => enabled, enumerable: true });
  return log;
}
function comparisonKind(value) {
  const kind = objectKind(value);
  // Module namespaces compare by prototype, toStringTag and enumerable
  // bindings. The engine's namespace brand still matters for util.types.
  if (kind === 'Module') return 'Object';
  if (kind === 'Object') {
    if (urls.has(value)) return 'URL';
    if (value instanceof Error) return 'Error';
    if (types.isKeyObject(value) || types.isCryptoKey(value)) return 'KeyObject';
  }
  return kind === 'Proxy' ? tag(value) : kind;
}
function keyEqual(a, b) {
  if (types.isCryptoKey(a)) {
    return !!R.keyObjects?.sameCryptoKey?.(a, b);
  }
  return R.builtins.crypto.KeyObject.prototype.equals.call(a, b);
}
const isDeepStrictEqual = (a, b, skipPrototype) =>
  U.compare(a, b, true, false, !skipPrototype, comparisonKind, keyEqual);
const isPartialDeepStrictEqual = (a, b) => U.compare(a, b, true, true, false, comparisonKind, keyEqual);
function diff(actual, expected) {
  if (actual === expected) return [];
  const input = (value, label) => {
    if (!Array.isArray(value)) {
      requireString(value, label);
      return value.split('');
    }
    const tokens = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      requireString(item, label + '[' + i + ']');
      tokens.push(item);
    }
    return tokens;
  };
  const left = input(actual, 'actual'), right = input(expected, 'expected');
  const result = [];
  let i = 0, j = 0;
  U.diff(left, right, op => {
    result.push([op, op < 0 ? right[j] : left[i]]);
    if (op >= 0) i++;
    if (op <= 0) j++;
  });
  return result;
}
function extend(target, source) {
  if (!source || typeof source !== 'object') return target;
  const keys = Object.keys(source);
  for (let i = keys.length - 1; i >= 0; --i) target[keys[i]] = source[keys[i]];
  return target;
}
const util = R.builtins.util = {
  callbackify, debuglog, debug: debuglog, deprecate, diff, format, formatWithOptions,
  inherits, inspect, isDeepStrictEqual, isPartialDeepStrictEqual,
  promisify, stripVTControlCharacters, styleText, types, toUSVString: x => String(x).toWellFormed(),
  isArray: deprecate(Array.isArray,
    'The `util.isArray` API is deprecated. Please use `Array.isArray()` instead.', 'DEP0044'),
  _extend: deprecate(extend,
    'The `util._extend` API is deprecated. Please use Object.assign() instead.', 'DEP0060'),
  TextEncoder: globalThis.TextEncoder, TextDecoder: globalThis.TextDecoder
};
R.builtins['util/types'] = types;

const parseArgs = (config = {}) => {
  if (config === null || typeof config !== 'object') throw invalidType('config', 'object', config);
  const {
    args = process.argv.slice(process._eval != null ? 1 : 2),
    options = {}, strict = true, allowPositionals = !strict, allowNegative = false,
    tokens: includeTokens = false
  } = config;
  if (!Array.isArray(args)) throw invalidType('args', 'Array', args);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalidType('options', 'object', options);
  for (const [key, value] of Object.entries({ strict, allowPositionals, allowNegative, tokens: includeTokens })) {
    if (typeof value !== 'boolean') throw invalidType(key, 'boolean', value);
  }
  const shortNames = Object.create(null);
  const entries = Object.entries(options);
  for (const [name, def] of entries) {
    if (!def || typeof def !== 'object') throw invalidType('options.' + name, 'object', def);
    const { type, short, multiple = false, default: fallback } = def;
    const key = 'options.' + name;
    if (type !== 'boolean' && type !== 'string') throw invalidType(key + '.type', 'string|boolean', type);
    if (short !== undefined) {
      requireString(short, key + '.short');
      if (short.length !== 1) throw coded(
        new TypeError(`The property '${key}.short' must be a single character. Received '${short}'`),
        'ERR_INVALID_ARG_VALUE');
      shortNames[short] ??= name;
    }
    if (typeof multiple !== 'boolean') throw invalidType(key + '.multiple', 'boolean', multiple);
    if (fallback !== undefined) {
      if (multiple && !Array.isArray(fallback)) throw invalidType(key + '.default', 'Array', fallback);
      for (const item of multiple ? fallback : [fallback]) {
        if (typeof item !== type) throw invalidType(key + '.default', type, item);
      }
    }
  }
  const values = Object.create(null), positionals = [], tokens = [];
  const fail = (code, message) => { throw coded(new TypeError(message), 'ERR_PARSE_ARGS_' + code); };
  U.scanArgs(args, c => shortNames[c] ?? c, name => owns(options, name) ? options[name].type : '',
    allowNegative, (kind, index, name, rawName, input, source, _negative) => {
      if (kind === 'option-terminator') {
        if (includeTokens) tokens.push({ kind, index });
        return;
      }
      if (kind === 'positional') {
        if (!allowPositionals) fail('UNEXPECTED_POSITIONAL',
          `Unexpected argument '${input}'. This command does not take positional arguments`);
        positionals.push(input);
        if (includeTokens) tokens.push({ kind, index, value: input });
        return;
      }
      // The scanner may already have mapped --no-X to its boolean option X.
      // Recover the token's original name, then apply Node's rules in order:
      // validate the raw option (or its boolean negation) in strict mode, and
      // only afterwards store any valueless --no-* token as X: false.
      const long = rawName.startsWith('--') && rawName.length > 2;
      const tokenName = long ? rawName.slice(2) : name;
      let validated = tokenName;
      if (strict) {
        const unknown = () => fail('UNKNOWN_OPTION', `Unknown option '${rawName}'` + (allowPositionals ?
          `. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- ${JSON.stringify(rawName)}` : ''));
        if (!owns(options, validated)) {
          if (!allowNegative || !validated.startsWith('no-')) return unknown();
          validated = validated.slice(3);
          if (!owns(options, validated) || options[validated].type !== 'boolean') return unknown();
        }
        const def = options[validated];
        const forms = (def.short ? `-${def.short}, ` : '') + '--' + validated;
        if (def.type === 'string') {
          if (!source) fail('INVALID_OPTION_VALUE', `Option '${forms} <value>' argument missing`);
          if (source === 1 && input.length > 1 && input.startsWith('-')) {
            const hint = rawName.startsWith('--') ? '' : ` or '${rawName}-XYZ'`;
            fail('INVALID_OPTION_VALUE', `Option '${rawName}' argument is ambiguous.\n` +
              `Did you forget to specify the option argument for '${rawName}'?\n` +
              `To specify an option argument starting with a dash use '--${tokenName}=-XYZ'${hint}.`);
          }
        } else if (source) fail('INVALID_OPTION_VALUE', `Option '${forms}' does not take an argument`);
      }
      const value = source ? input : undefined;
      let storedName = tokenName, storedValue = value;
      if (allowNegative && storedName.startsWith('no-') && storedValue === undefined) {
        storedName = storedName.slice(3);
        storedValue = false;
      }
      if (includeTokens) tokens.push({
        kind, name: storedName, rawName, index, value, inlineValue: source ? source === 2 : undefined
      });
      if (tokenName === '__proto__') return;
      const store = storedValue ?? true;
      const storedDef = owns(options, storedName) ? options[storedName] : undefined;
      if (storedDef?.multiple) (values[storedName] ??= []).push(store);
      else values[storedName] = store;
    });
  for (const [name, def] of entries) {
    if (name !== '__proto__' && !owns(values, name) && def.default !== undefined) values[name] = def.default;
  }
  return includeTokens ? { values, positionals, tokens } : { values, positionals };
};
util.parseArgs = parseArgs;

// assert and assert/strict share the same exception class, deep comparator,
// and asynchronous exception matching logic.
function innerFail(actual, expected, operator, messages, generated, diff, boundary) {
  let text;
  if (messages.length) {
    const [value, ...extra] = messages;
    if (typeof value === 'string') text = extra.length ? format(value, ...extra) : value;
    else {
      const callable = typeof value === 'function';
      if (!callable && !types.isNativeError(value)) {
        throw coded(new TypeError('The "message" argument must be one of type string or function. Received ' +
          received(value)), 'ERR_INVALID_ARG_TYPE');
      }
      if (extra.length) {
        const kind = callable ? `with function "${value.name}"` : `was passed as error object "${value}"`;
        throw coded(new TypeError('The "message" argument is ambiguous. The error message ' +
          kind + ' has trailing arguments that would be ignored.'), 'ERR_AMBIGUOUS_ARGUMENT');
      }
      if (!callable) throw value;
      // A faulty diagnostic function must not replace the assertion failure.
      try {
        const message = value(actual, expected);
        if (typeof message === 'string') text = message;
      } catch {}
    }
  }
  assertion(actual, expected, operator, generated === undefined ? text || undefined : text, generated, diff, boundary);
}
function assertionText(actual, expected, operator, message, diff = 'simple') {
  if (operator === 'fail') return message == null ? 'Failed' : String(message);
  if (operator === '==' || operator === '!=') {
    return message == null ? `${inspect(actual)} ${operator} ${inspect(expected)}` : String(message);
  }
  const descriptions = {
    strictEqual: 'Expected values to be strictly equal:',
    deepStrictEqual: 'Expected values to be strictly deep-equal:',
    partialDeepStrictEqual: 'Expected values to be partially and strictly deep-equal:',
    deepEqual: 'Expected values to be loosely deep-equal:',
    notStrictEqual: 'Expected "actual" to be strictly unequal to:',
    notDeepStrictEqual: 'Expected "actual" not to be strictly deep-equal to:',
    notDeepEqual: 'Expected "actual" not to be loosely deep-equal to:'
  };
  let text = message || descriptions[operator];
  if (text == null) return `${inspect(actual)} ${operator} ${inspect(expected)}`;
  if (!owns(descriptions, operator)) return String(text);
  if (message && (operator.startsWith('not') || operator === 'deepEqual')) return String(message);
  const options = { depth: null, sorted: true, compact: false, maxArrayLength: null, customInspect: false,
    getters: true, showProxy: false,
    maxStringLength: null, [omitErrorStack]: types.isNativeError(actual) && types.isNativeError(expected) };
  const left = inspect(actual, options);
  const reference = value => value !== null && (typeof value === 'object' || typeof value === 'function');
  if (operator === 'notDeepEqual') {
    const right = inspect(expected, options);
    if (left === right) return `${text}\n\n${left}`;
    return 'Expected values not to be loosely deep-equal:\n\n' +
      left + '\n\nshould not loosely deep-equal\n\n' + right;
  }
  if (operator.startsWith('not')) {
    if (operator === 'notStrictEqual' && reference(actual)) {
      text = 'Expected "actual" not to be reference-equal to "expected":';
    }
    if (left.length <= 5 && !left.includes('\n')) return `${text} ${left}`;
    const lines = left.split('\n');
    if (diff !== 'full' && lines.length > 50) return text + '\n\n' + lines.slice(0, 46).join('\n') + '\n...\n';
    return `${text}\n\n${left}${left.includes('\n') ? '\n' : ''}`;
  }
  const right = inspect(expected, options);
  if (operator === 'deepEqual') {
    const limit = value => diff !== 'full' && value.length > 512 ? value.slice(0, 509) + '...' : value;
    return `${text}\n\n${limit(left)}\n\nshould loosely deep-equal\n\n${limit(right)}`;
  }
  if (left === right) {
    const lines = left.split('\n');
    const preview = diff !== 'full' && lines.length > 50 ? lines.slice(0, 46).join('\n') + '\n...' : left;
    return (message || 'Values have same structure but are not reference-equal:') + '\n\n' + preview + '\n';
  }
  if (!message && operator === 'strictEqual' && reference(actual) && reference(expected)) {
    text = 'Expected "actual" to be reference-equal to "expected":';
  }
  const size = (value, rendered) => typeof value === 'string' ? rendered.length - 2 : rendered.length;
  if (size(actual, left) + size(expected, right) <= 12 && !(reference(actual) && reference(expected)) &&
      !(actual === 0 && expected === 0) && !left.includes('\n') && !right.includes('\n')) {
    return `${text}\n\n${left} !== ${right}\n`;
  }
  const a = left.split('\n'), b = right.split('\n');
  const colored = R.shouldColorize(process.stderr);
  const red = colored ? '\x1b[31m' : '', green = colored ? '\x1b[32m' : '';
  const gray = colored ? '\x1b[90m' : '', reset = colored ? '\x1b[39m' : '';
  const plus = green + '+ actual' + reset, minus = red + '- expected' + reset;
  const partial = operator === 'partialDeepStrictEqual';
  const header = (partial && colored ? gray + 'actual' + reset : plus) + ' ' + minus;
  if (a.length === 1 && b.length === 1 && (!reference(actual) || !reference(expected))) {
    const strings = typeof actual === 'string' && typeof expected === 'string';
    if (colored && strings) {
      // Use the shared Myers walk, retaining UTF-16 offsets and the
      // foreground reset on unchanged characters.
      const parts = [text, '\n', green, 'actual', reset, ' ', red, 'expected', reset, '\n\n'];
      let i = 0, j = 0;
      U.diff(left.split(''), right.split(''), op => {
        parts.push(op > 0 ? green : op < 0 ? red : reset, op < 0 ? right[j] : left[i], reset);
        if (op >= 0) i++;
        if (op <= 0) j++;
      });
      return parts.join('') + '\n';
    }
    const width = process.stderr.isTTY ? process.stderr.columns : 80;
    let mark = '';
    if (strings && left.length + right.length <= width) {
      let i = 0;
      while (i < left.length && left[i] === right[i]) i++;
      if (i >= 3 && i < left.length) mark = '\n' + ' '.repeat(i + 2) + '^';
    }
    return text + '\n' + plus + ' ' + minus + '\n\n' + green + '+' + reset + ' ' + left +
      '\n' + red + '- ' + reset + right + mark + '\n';
  }
  const lines = [], common = [];
  let skipped = false, i = 0, j = 0;
  const full = diff === 'full';
  const flush = trailing => {
    // In simple mode trim unchanged context. Lines inside a change and
    // trailing context have different limits in Node's assertion display.
    const count = full ? common.length : Math.min(trailing || common.length > 7 ? 5 : 7, common.length);
    for (let k = 0; k < count; k++) lines.push(reset + '  ' + common[k]);
    if (!trailing && count < common.length) {
      skipped = true;
      lines.push(colored ? '\x1b[34m...' + reset : '...', reset + '  ' + common[common.length - 1]);
    }
    common.length = 0;
  };
  // Adding an item to an array or object moves the last comma. Keep the
  // item itself as context even when its punctuation differs.
  const key = line => line.endsWith(',') ? line.slice(0, -1) : line;
  U.diff(a.map(key), b.map(key), op => {
    if (op === 0) {
      common.push(a[i].length >= b[j].length ? a[i] : b[j]);
      i++;
      j++;
    } else {
      flush(false);
      if (op < 0) lines.push(red + '-' + reset + ' ' + b[j++]);
      else if (partial && colored) lines.push(gray + '  ' + a[i++] + reset);
      else lines.push(green + '+' + reset + ' ' + a[i++]);
    }
  });
  flush(true);
  return text + '\n' + header + '\n' + (skipped ? '... Skipped lines\n' : '') +
    '\n' + lines.join('\n') + '\n';
}
class AssertionError extends Error {
  constructor(options) {
    if (options === null || typeof options !== 'object') throw invalidType('options', 'object', options);
    const { actual, expected, operator, message, stackStartFn = options.stackStartFunction, diff = 'simple' } = options;
    super(assertionText(actual, expected, operator, message, diff));
    Object.defineProperty(this, 'name', { __proto__: null, value: 'AssertionError', configurable: true, writable: true });
    this.generatedMessage = message == null;
    this.code = 'ERR_ASSERTION';
    this.actual = actual;
    this.expected = expected;
    this.operator = operator;
    this.diff = diff;
    if (Error.captureStackTrace) Error.captureStackTrace(this, stackStartFn || AssertionError);
  }
  toString() { return `${this.name} [${this.code}]: ${this.message}`; }
}
function assertion(actual, expected, operator, message, generated, diff, boundary) {
  if (types.isNativeError(message)) throw message;
  const stackStartFn = boundary ?? (['doesNotThrow', 'throws', 'match', 'doesNotMatch', 'fail'].includes(operator)
    ? assert[operator] : assertion);
  const error = new AssertionError({ actual, expected, operator, message, diff, stackStartFn });
  if (generated !== undefined) error.generatedMessage = generated;
  throw error;
}
function falsyExpression() {
  const line = H.assertionLine?.();
  if (line) {
    const expression = U.expression(line.text, line.offset);
    if (expression) return 'The expression evaluated to a falsy value:\n\n  ' + expression + '\n';
  }
}
function innerOk(boundary, value, message, ...extra) {
  if (!value) {
    if (arguments.length === 1) assertion(undefined, true, '==', 'No value argument passed to `assert.ok()`', true, undefined, boundary);
    if (message == null) assertion(value, true, '==', falsyExpression(), true, undefined, boundary);
    innerFail(value, true, '==', [message, ...extra], false, undefined, boundary);
  }
}
function ok(...args) { innerOk(ok, ...args); }
function fail(message) { assertion(undefined, undefined, 'fail', message); }
function ifError(value) {
  if (value == null) return;
  const detail = typeof value.message === 'string' ?
    value.message || value.constructor?.name || '' : inspect(value);
  const failure = new AssertionError({ actual: value, expected: null, operator: 'ifError',
    message: 'ifError got unwanted exception: ' + detail, stackStartFn: ifError });
  if (typeof value.stack === 'string' && typeof failure.stack === 'string') {
    const original = value.stack.split('\n').filter(line => /^    at /.test(line));
    const stack = failure.stack.split('\n');
    const shared = stack.findIndex(line => original.includes(line));
    failure.stack = [...(shared < 0 ? stack : stack.slice(0, shared)), ...original].join('\n');
  }
  throw failure;
}
function internalMatch(value, pattern, messages, negate) {
  if (!types.isRegExp(pattern)) throw coded(new TypeError(
    'The "regexp" argument must be an instance of RegExp. Received ' + received(pattern)), 'ERR_INVALID_ARG_TYPE');
  const isString = typeof value === 'string';
  if (!isString || pattern.test(value) === negate) {
    const fallback = isString ? `The input ${negate ? 'was expected to not' : 'did not'} match the regular expression ${pattern}. Input:\n\n${inspect(value)}\n` :
      `The "string" argument must be of type string. Received type ${typeof value} (${inspect(value)})`;
    const operator = negate ? 'doesNotMatch' : 'match';
    if (!messages[0]) assertion(value, pattern, operator, fallback, !messages.length);
    innerFail(value, pattern, operator, messages, false);
  }
}
const noError = Symbol('no error');
// A throws/rejects matcher only compares keys from the expectation. Include
// inherited error fields and display successfully matched regexps as their
// actual values in a diff, keeping the unmodified inputs on AssertionError.
class Comparison {}
function exceptionMatches(error, expected, op, message, negate) {
  if (expected == null) return true;
  if (types.isRegExp(expected)) return expected.test(String(error));
  if (typeof expected === 'function') {
    if (expected.prototype && error instanceof expected) return true;
    if (expected === Error || expected.prototype instanceof Error) return false;
    const result = expected.call({}, error);
    if (result === true || negate) return result === true;
    const fn = expected.name ? ` "${expected.name}"` : '';
    const caught = types.isNativeError(error) ? `\n\nCaught error:\n\n${error}` : '';
    const reason = `The${fn} validation function is expected to return "true". Received ${inspect(result)}${caught}`;
    assertion(error, expected, op, message ?? reason, message == null);
  }
  if (negate) throw invalidType('expected', 'function or an instance of RegExp', expected);
  const keys = new Set(Object.keys(expected));
  if (types.isNativeError(expected)) {
    keys.add('name');
    keys.add('message');
    if (owns(expected, 'cause')) keys.add('cause');
  }
  if (!keys.size) throw coded(new TypeError("The argument 'error' may not be an empty object. Received {}"), 'ERR_INVALID_ARG_VALUE');
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
    assertion(error, expected, op, assertionText(error, expected, 'deepStrictEqual', message), message == null);
  }
  const left = new Comparison(), right = new Comparison();
  let matches = true;
  for (const key of keys) {
    const has = key in error;
    const actual = has ? error[key] : undefined;
    const wanted = expected[key];
    const regexMatch = types.isRegExp(wanted) && typeof actual === 'string' && wanted.test(actual);
    if (!has || (!regexMatch && !isDeepStrictEqual(actual, wanted))) matches = false;
    if (has) Object.defineProperty(left, key, { __proto__: null, enumerable: true, value: actual });
    Object.defineProperty(right, key, { __proto__: null, enumerable: true, value: regexMatch ? actual : wanted });
  }
  if (!matches) assertion(error, expected, op, message ?? assertionText(left, right, 'deepStrictEqual'), message == null);
  return true;
}
function checkException(error, expected, message, op, negate) {
  const kind = op.toLowerCase().includes('reject') ? 'rejection' : 'exception';
  if (typeof expected === 'string') {
    if (message !== undefined) throw invalidType('error', 'function or an instance of Error, RegExp, or Object', expected);
    if (!negate && (error === expected || error?.message === expected)) {
      const kind = error === expected ? 'error' : 'error message';
      throw coded(new TypeError(`The "error/message" argument is ambiguous. The ${kind} "${expected}" is identical to the message.`), 'ERR_AMBIGUOUS_ARGUMENT');
    }
    message = expected;
    expected = undefined;
  }
  if (expected != null && !['function', 'object'].includes(typeof expected)) {
    throw invalidType('error', 'function or an instance of Error, RegExp, or Object', expected);
  }
  if (error === noError) {
    if (!negate) {
      const name = expected?.name ? ` (${expected.name})` : '';
      assertion(undefined, expected, op, `Missing expected ${kind}${name}${message ? ': ' + message : '.'}`, false);
    }
    return;
  }
  const matches = exceptionMatches(error, expected, op, message, negate);
  if (negate) {
    if (!matches) throw error;
    assertion(error, undefined, op, `Got unwanted ${kind}${message ? ': ' + message : '.'}\nActual message: "${error?.message}"`, false);
  }
  if (matches) return;
  let fallback;
  if (types.isRegExp(expected)) {
    fallback = `The input did not match the regular expression ${expected}. Input:\n\n${inspect(String(error))}\n`;
  } else if (typeof expected === 'function' && (expected === Error || expected.prototype instanceof Error)) {
    const native = types.isNativeError(error);
    const detail = native && error.message ? '\n\nError message:\n\n' + error.message : '';
    const name = native ? error.constructor?.name : inspect(error, { depth: -1 });
    const got = native && name === expected.name ?
      'an error with identical name but a different prototype.' : '"' + name + '"';
    fallback = `The error is expected to be an instance of "${expected.name}". Received ${got}${detail}`;
  } else {
    fallback = assertionText(error, expected, 'deepStrictEqual');
  }
  assertion(error, expected, op, message ?? fallback, message == null);
}
function checkThrow(fn, expected, message, negate) {
  requireFunction(fn, 'fn');
  let error = noError;
  try { fn(); } catch (e) { error = e; }
  checkException(error, expected, message, negate ? 'doesNotThrow' : 'throws', negate);
}
async function getRejection(fn) {
  const fromFunction = typeof fn === 'function';
  const promise = fromFunction ? fn() : fn;
  if (!types.isPromise(promise) && (!promise || typeof promise !== 'object' ||
      typeof promise.then !== 'function' || typeof promise.catch !== 'function')) {
    if (!fromFunction) throw invalidType('promiseFn', 'function or an instance of Promise', fn);
    throw coded(new TypeError('Expected instance of Promise to be returned from the "promiseFn" function' +
      ' but got ' + received(promise) + '.'), 'ERR_INVALID_RETURN_VALUE');
  }
  // Box the caught value so that a thenable rejection reason is not adopted
  // as the return value of this async function.
  try { await promise; } catch (e) { return { error: e }; }
  return { error: noError };
}
async function rejects(fn, expected = undefined, message) {
  const { error } = await getRejection(fn);
  checkException(error, expected, message, 'rejects', false);
}
async function doesNotReject(fn, expected = undefined, message) {
  const { error } = await getRejection(fn);
  checkException(error, expected, message, 'doesNotReject', true);
}
const comparisons = {
  equal: (a, b) => a == b || (Number.isNaN(a) && Number.isNaN(b)),
  strictEqual: Object.is,
  deepEqual: (a, b) => U.compare(a, b, false, false, false, comparisonKind, keyEqual),
  deepStrictEqual: isDeepStrictEqual,
  partialDeepStrictEqual: isPartialDeepStrictEqual
};
const strictOps = {
  equal: 'strictEqual', notEqual: 'notStrictEqual',
  deepEqual: 'deepStrictEqual', notDeepEqual: 'notDeepStrictEqual'
};
const assertOptions = Symbol('options');
function comparisonFn(op) {
  const negate = op.startsWith('not');
  const key = negate ? op[3].toLowerCase() + op.slice(4) : op;
  const comparison = comparisons[key];
  const label = op === 'equal' ? '==' : op === 'notEqual' ? '!=' : op;
  const method = { [op](actual, expected, message = undefined, ...extra) {
    if (arguments.length < 2) throw coded(
      new TypeError('The "actual" and "expected" arguments must be specified'), 'ERR_MISSING_ARGS');
    const options = this?.[assertOptions];
    if (comparison(actual, expected, options?.skipPrototype) === negate) {
      innerFail(actual, expected, label, arguments.length < 3 ? [] : [message, ...extra],
        undefined, options?.diff, method);
    }
  } }[op];
  return method;
}
function Assert(options) {
  if (!new.target) throw coded(
    new TypeError('Class constructor Assert cannot be invoked without `new`'), 'ERR_CONSTRUCT_CALL_REQUIRED');
  const settings = Object.assign(Object.create(null), { strict: true, skipPrototype: false }, options);
  if (settings.diff !== undefined && !['simple', 'full'].includes(settings.diff)) {
    throw coded(new TypeError("The property 'options.diff' must be one of: 'simple', 'full'. Received " +
      inspect(settings.diff)), 'ERR_INVALID_ARG_VALUE');
  }
  this[assertOptions] = settings;
  this.AssertionError = AssertionError;
  if (settings.strict) {
    this.equal = this.strictEqual;
    this.deepEqual = this.deepStrictEqual;
    this.notEqual = this.notStrictEqual;
    this.notDeepEqual = this.notDeepStrictEqual;
  }
}
const assert = function assert(...args) { innerOk(assert, ...args); };
Object.assign(assert, {
  AssertionError, ok, fail, ifError, Assert,
  throws: (fn, expected = undefined, message) => checkThrow(fn, expected, message, false),
  doesNotThrow: (fn, expected = undefined, message) => checkThrow(fn, expected, message, true),
  rejects, doesNotReject,
  match: (value, regexp, ...messages) => internalMatch(value, regexp, messages, false),
  doesNotMatch: (value, regexp, ...messages) => internalMatch(value, regexp, messages, true)
});
for (const op of [
  'equal', 'notEqual', 'strictEqual', 'notStrictEqual', 'deepEqual', 'notDeepEqual',
  'deepStrictEqual', 'notDeepStrictEqual', 'partialDeepStrictEqual'
]) assert[op] = comparisonFn(op);
for (const [key, value] of Object.entries(assert)) {
  if (key !== 'AssertionError' && key !== 'Assert') Assert.prototype[key] = value;
}
const strict = Object.assign(function strict(...args) { innerOk(strict, ...args); }, assert);
for (const [key, method] of Object.entries(strictOps)) strict[key] = assert[method];
assert.strict = strict.strict = strict;
R.builtins.assert = assert;
R.builtins['assert/strict'] = strict;

// Percent encoding for querystring and form data differs for spaces and the
// punctuation !'()~. Both APIs share the same raw pair scanner.
const querystring = R.builtins.querystring = Object.create(null);
function unescapeBuffer(str, spaces) {
  return Buffer.from(U.unescape(String(str), !!spaces, false));
}
function qsUnescape(str, spaces) {
  try { return decodeURIComponent(str); }
  catch { return unescapeBuffer(str, spaces).toString(); }
}
function qsEscape(str) {
  const input = typeof str === 'object' && str !== null ? String(str) : '' + str;
  const escaped = U.encode(input, 'component');
  if (input && !escaped) throw coded(new URIError('URI malformed'), 'ERR_INVALID_URI');
  return escaped;
}
const queryStringify = function stringify(obj, sep, eq, options) {
  if (obj === null || typeof obj !== 'object') return '';
  const encode = options?.encodeURIComponent || querystring.escape;
  const scalar = x => {
    switch (typeof x) {
      case 'number': return Number.isFinite(x) ? String(x) : '';
      case 'string': case 'bigint': case 'boolean': return String(x);
      default: return '';
    }
  };
  const result = [];
  for (const key of Object.keys(obj)) {
    const name = encode(key) + (eq || '=');
    const values = obj[key];
    for (const v of Array.isArray(values) ? values : [values]) result.push(name + encode(scalar(v)));
  }
  return result.join(sep || '&');
};
const queryParse = function parse(str, sep, eq, options) {
  const out = Object.create(null);
  if (typeof str !== 'string' || !str) return out;
  const limit = typeof options?.maxKeys === 'number' ? options.maxKeys : 1000;
  const decode = options?.decodeURIComponent || querystring.unescape;
  function decodePart(s) {
    if (!s) return '';
    if (decode === qsUnescape) {
      s = s.replace(/\+/g, ' ');
      return /%[0-9a-f]{2}/i.test(s) ? qsUnescape(s) : s;
    }
    s = s.replace(/\+/g, '%20');
    try { return decode(s); }
    catch { return qsUnescape(s, true); }
  }
  U.split(str, String(sep || '&'), String(eq || '='), limit, (raw, text) => {
    const key = decodePart(raw), value = decodePart(text);
    if (!owns(out, key)) out[key] = value;
    else if (Array.isArray(out[key])) out[key].push(value);
    else out[key] = [out[key], value];
  });
  return out;
};
Object.assign(querystring, {
  unescapeBuffer, unescape: qsUnescape, escape: qsEscape, stringify: queryStringify,
  encode: queryStringify, parse: queryParse, decode: queryParse
});

const punycode = {
  version: '2.1.0',
  ucs2: {
    decode: s => Array.from(s, ch => ch.codePointAt(0)),
    encode: values => values.map(cp => String.fromCodePoint(cp)).join('')
  },
  encode(value) {
    requireString(value, 'input');
    const encoded = U.punyEncode(value);
    if (value && !encoded) throw new RangeError('Overflow: input needs wider integers to process');
    return encoded;
  },
  decode(value) {
    requireString(value, 'input');
    const delimiter = value.lastIndexOf('-');
    if (delimiter > 0 && /[^\x00-\x7f]/.test(value.slice(0, delimiter))) {
      throw new RangeError('Illegal input >= 0x80 (not a basic code point)');
    }
    const decoded = U.punyDecode(value);
    if (value && !decoded) throw new RangeError('Invalid input');
    return decoded;
  },
  toASCII: input => U.domain(input, false),
  toUnicode: input => U.domain(input, true)
};
// Module initialization, including its warning, is shared by require and
// import. The legacy URL API instead checks each call until it has warned.
Object.defineProperty(R.builtins, 'punycode', {
  enumerable: true, configurable: true,
  get() {
    Object.defineProperty(R.builtins, 'punycode',
      { value: punycode, writable: true, enumerable: true, configurable: true });
    const caller = getCallSites(12).find(frame => frame.scriptName !== 'node.mbt:bootstrap');
    const filename = caller?.scriptName ?? process.argv[1] ?? '';
    if (!process.noDeprecation && !/(?:^|[\\/])node_modules[\\/]/.test(filename)) {
      process.emitWarning('The `punycode` module is deprecated. Please use a userland alternative instead.',
        'DeprecationWarning', 'DEP0040');
    }
    return punycode;
  }
});
Object.defineProperty(R.builtins, 'sys', {
  enumerable: true, configurable: true,
  get() {
    Object.defineProperty(R.builtins, 'sys',
      { value: util, writable: true, enumerable: true, configurable: true });
    if (!process.noDeprecation) {
      process.emitWarning('sys is deprecated. Use `node:util` instead.',
        'DeprecationWarning', 'DEP0025');
    }
    return util;
  }
});

// WHATWG URL and URLSearchParams. The host boundaries expose only strings
// and arrays. Linked search params retain identity across replacement of href.
const urls = new WeakMap(), params = new WeakMap(), linked = new WeakMap();
function missing(name) {
  const label = name === 'pair' ? '"name" and "value" arguments' : `"${name}" argument`;
  throw coded(new TypeError(`The ${label} must be specified`), 'ERR_MISSING_ARGS');
}
function usv(value) {
  if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
  return String(value).toWellFormed();
}
function formDecode(value) {
  if (!value.includes('%')) return value.replace(/\+/g, ' ');
  try { return decodeURIComponent(value.replace(/\+/g, ' ')); }
  catch { return new TextDecoder('utf-8', { ignoreBOM: true }).decode(U.unescape(value, true, true)); }
}
function decodePairs(query) {
  const list = [];
  U.split(query, '&', '=', 0, (key, value) => list.push([formDecode(key), formDecode(value)]));
  return list;
}
function paramState(value) {
  const state = params.get(value);
  if (!state) throw coded(new TypeError('Value of "this" must be of type URLSearchParams'), 'ERR_INVALID_THIS');
  return state;
}
function syncParams(value) {
  const { owner } = paramState(value);
  if (owner) {
    const text = value.toString();
    urls.get(owner).query = text ? '?' + text : '';
  }
}
const paramIterators = new WeakMap();
function iteratorState(value) {
  const state = paramIterators.get(value);
  if (!state) throw coded(new TypeError('Value of "this" must be of type URLSearchParamsIterator'), 'ERR_INVALID_THIS');
  return state;
}
function iteratorValue(pair, kind) {
  return kind === 'entries' ? pair.slice() : pair[kind === 'keys' ? 0 : 1];
}
function inspectParams(label, fields, options) {
  const compact = label + ' { ' + fields.join(', ') + ' }';
  if (!fields.length || (options.compact && stripVTControlCharacters(compact).length <= options.breakLength)) {
    return compact;
  }
  return label + ' {\n  ' + fields.join(',\n  ') + ' }';
}
// Retain the parameter state and cursor rather than a copy of the entries.
// Subsequent edits remain visible even after a previous call returned done.
class URLSearchParamsIterator {
  constructor(owner, kind) { paramIterators.set(this, { params: paramState(owner), index: 0, kind }); }
  next() {
    const state = iteratorState(this);
    const pair = state.params.list[state.index];
    if (!pair) return { value: undefined, done: true };
    state.index++;
    return { value: iteratorValue(pair, state.kind), done: false };
  }
  [customInspect](depth, options, render) {
    const { params, index, kind } = iteratorState(this);
    if (depth < 0) return '[Object]';
    const fields = params.list.slice(index).map(pair => render(iteratorValue(pair, kind), options));
    return inspectParams('URLSearchParams Iterator', fields, options);
  }
}
delete URLSearchParamsIterator.prototype.constructor;
Object.setPrototypeOf(URLSearchParamsIterator.prototype,
  Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())));
Object.defineProperty(URLSearchParamsIterator.prototype, Symbol.toStringTag,
  { value: 'URLSearchParams Iterator', configurable: true });
class URLSearchParams {
  constructor(init = '') {
    const list = [];
    if (init !== null && (typeof init === 'object' || typeof init === 'function')) {
      const iterator = init[Symbol.iterator];
      if (iterator != null) {
        if (typeof iterator !== 'function') {
          throw coded(new TypeError('Query pairs must be iterable'), 'ERR_ARG_NOT_ITERABLE');
        }
        for (const item of { [Symbol.iterator]: () => iterator.call(init) }) {
          if (item === null || !['object', 'function'].includes(typeof item) || typeof item[Symbol.iterator] !== 'function') {
            throw coded(new TypeError('Each query pair must be an iterable [name, value] tuple'), 'ERR_INVALID_TUPLE');
          }
          const pair = Array.from(item);
          if (pair.length !== 2) throw coded(
            new TypeError('Each query pair must be an iterable [name, value] tuple'), 'ERR_INVALID_TUPLE');
          list.push([usv(pair[0]), usv(pair[1])]);
        }
      } else {
        const seen = new Map();
        for (const key of Reflect.ownKeys(init)) {
          if (!Object.prototype.propertyIsEnumerable.call(init, key)) continue;
          const name = usv(key), value = usv(init[key]);
          if (seen.has(name)) list[seen.get(name)][1] = value;
          else { seen.set(name, list.length); list.push([name, value]); }
        }
      }
      params.set(this, { list });
    } else {
      params.set(this, { list: decodePairs(usv(init).replace(/^\?/, '')) });
    }
  }
  get size() { return paramState(this).list.length; }
  append(name, value) {
    const state = paramState(this);
    if (arguments.length < 2) missing('pair');
    name = usv(name);
    value = usv(value);
    state.list.push([name, value]);
    syncParams(this);
  }
  delete(name, value = undefined) {
    const state = paramState(this);
    if (!arguments.length) missing('name');
    name = usv(name);
    if (value !== undefined) value = usv(value);
    state.list = state.list.filter(pair => pair[0] !== name || value !== undefined && pair[1] !== value);
    syncParams(this);
  }
  get(name) {
    const state = paramState(this);
    if (!arguments.length) missing('name');
    name = usv(name);
    return state.list.find(pair => pair[0] === name)?.[1] ?? null;
  }
  getAll(name) {
    const state = paramState(this);
    if (!arguments.length) missing('name');
    name = usv(name);
    return state.list.filter(pair => pair[0] === name).map(pair => pair[1]);
  }
  has(name, value = undefined) {
    const state = paramState(this);
    if (!arguments.length) missing('name');
    name = usv(name);
    if (value !== undefined) value = usv(value);
    return state.list.some(pair => pair[0] === name && (value === undefined || pair[1] === value));
  }
  set(name, value) {
    const state = paramState(this);
    if (arguments.length < 2) missing('pair');
    name = usv(name);
    value = usv(value);
    const index = state.list.findIndex(pair => pair[0] === name);
    if (index < 0) state.list.push([name, value]);
    else {
      state.list[index][1] = value;
      state.list = state.list.filter((pair, i) => i === index || pair[0] !== name);
    }
    syncParams(this);
  }
  sort() {
    paramState(this).list.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    syncParams(this);
  }
  entries() { return new URLSearchParamsIterator(this, 'entries'); }
  forEach(callback, thisArg = undefined) {
    paramState(this);
    requireFunction(callback, 'callback');
    for (const [key, value] of this) callback.call(thisArg, value, key, this);
  }
  keys() { return new URLSearchParamsIterator(this, 'keys'); }
  values() { return new URLSearchParamsIterator(this, 'values'); }
  toString() {
    return paramState(this).list.map(([key, value]) =>
      U.encode(key, 'form') + '=' + U.encode(value, 'form')).join('&');
  }
  [customInspect](depth, opts, render) {
    const { list } = paramState(this);
    if (depth < 0) return '[Object]';
    const fields = list.map(([k, v]) => render(k, opts) + ' => ' + render(v, opts));
    return fields.length ? inspectParams('URLSearchParams', fields, { ...opts, compact: true }) : 'URLSearchParams {}';
  }
}
Object.defineProperty(URLSearchParams.prototype, Symbol.iterator,
  { value: URLSearchParams.prototype.entries, writable: true, configurable: true });
function invalidURL(input, base) {
  const error = coded(new TypeError('Invalid URL'), 'ERR_INVALID_URL');
  error.input = input;
  if (base !== undefined) error.base = base;
  return error;
}
function parseAddress(input, base) {
  input = usv(input);
  if (base !== undefined) base = usv(base);
  const fields = U.parseURL(input, base ?? '', base !== undefined);
  if (!fields.length) throw invalidURL(input, base);
  // The parser returns an internal tuple. Module URL construction must
  // not depend on the application's Array iterator.
  return {
    protocol: fields[0], username: fields[1], password: fields[2], hostname: fields[3],
    port: fields[4], pathname: fields[5], query: fields[6], fragment: fields[7],
    slashes: fields[8], opaque: fields[9],
  };
}
function urlState(url, field = '#context') {
  const state = urls.get(url);
  if (!state) {
    if (field === 'method') throw new TypeError('Receiver must be an instance of class URL');
    throw new TypeError(`Cannot read private member ${field} from an object whose class did not declare it`);
  }
  return state;
}
function serialize(state, options = {}) {
  const { protocol, username, password, port, pathname, query, fragment, slashes, opaque } = state;
  let host = state.hostname;
  if (options.unicode && host) host = U.urlDomain(host, true);
  const auth = options.auth === false || !username && !password ? '' :
    username + (password ? ':' + password : '') + '@';
  const prefix = !slashes && !opaque && pathname.startsWith('//') ? '/.' : '';
  return protocol + slashes + auth + host + (port ? ':' + port : '') + prefix + pathname +
    (options.search === false ? '' : query) + (options.fragment === false ? '' : fragment);
}
function updateLinked(url) {
  if (linked.has(url)) params.get(linked.get(url)).list = decodePairs(urlState(url).query.slice(1));
}
function cleanURL(value) { return usv(value).replace(/[\r\n\t]/g, ''); }
function setHost(url, value, hostnameOnly) {
  const state = urlState(url);
  if (state.opaque) return;
  const cleaned = cleanURL(value).split(U.special(state.protocol) ? /[\/?#\\]/ : /[\/?#]/, 1)[0];
  const match = /^(\[[^\]]+\]|[^:]*)(?::(.*))?$/.exec(cleaned);
  if (!match || (hostnameOnly || state.protocol === 'file:') && match[2] !== undefined) return;
  const result = U.parseHost(match[1], state.protocol);
  if (!result.length || !result[0] && (state.username || state.password || state.port || match[2])) return;
  state.hostname = result[0];
  state.slashes = '//';
  if (match[2]) url.port = match[2];
}
function allowCredentials(state) {
  return !!state.hostname && state.protocol !== 'file:' && !state.opaque;
}
// This snapshot is only needed when showHidden is requested. Keep offsets
// derived from the same serialized state as href, including empty '?'/'#'.
const urlContextKey = Symbol('context');
class URLContext {
  constructor(state) {
    const { protocol, slashes, username, password, hostname, port, pathname, query, fragment } = state;
    const parts = U.urlPositions(protocol, slashes, username, password, hostname, port,
      pathname, query, fragment);
    this.href = serialize(state);
    this.protocol_end = parts[0];
    this.username_end = parts[1];
    this.host_start = parts[2];
    this.host_end = parts[3];
    this.pathname_start = parts[4];
    this.search_start = parts[5] >>> 0;
    this.hash_start = parts[6] >>> 0;
    this.port = port ? Number(port) : 0xffffffff;
    this.scheme_type = parts[7];
  }
  get hasPort() { return this.port !== 0xffffffff; }
  get hasSearch() { return this.search_start !== 0xffffffff; }
  get hasHash() { return this.hash_start !== 0xffffffff; }
}
class URL {
  constructor(input, base = undefined) {
    if (!arguments.length) missing('url');
    urls.set(this, parseAddress(input, base));
  }
  static parse(input, base = undefined) {
    if (!arguments.length) missing('url');
    try { return new URL(input, base); }
    catch (e) { if (e.code === 'ERR_INVALID_URL') return null; throw e; }
  }
  static canParse(input, base = undefined) {
    if (!arguments.length) missing('url');
    return URL.parse(input, base) !== null;
  }
  static createObjectURL(blob) {
    if (!(blob instanceof globalThis.Blob)) throw invalidType('obj', 'Blob', blob);
    const crypto = R.builtins.crypto || globalThis.crypto;
    if (!crypto?.randomUUID) return R.unsupported('URL.createObjectURL (crypto.randomUUID)');
    const id = 'blob:nodedata:' + crypto.randomUUID();
    R.objectURLs.set(id, blob);
    return id;
  }
  static revokeObjectURL(id) {
    if (!arguments.length) missing('url');
    R.objectURLs.delete(String(id));
  }
  toString() { return serialize(urlState(this, 'method')); }
  get href() { return serialize(urlState(this, 'method')); }
  set href(value) {
    urlState(this);
    const state = parseAddress(value);
    urls.set(this, state);
    updateLinked(this);
  }
  get origin() {
    const state = urlState(this);
    if (state.protocol === 'blob:') {
      const inner = URL.parse(state.pathname);
      return inner && /^(https?|file):$/.test(inner.protocol) ? inner.origin : 'null';
    }
    return U.defaultPort(state.protocol) ? state.protocol + '//' + this.host : 'null';
  }
  get protocol() { return urlState(this).protocol; }
  set protocol(value) {
    const state = urlState(this);
    const protocol = cleanURL(value).split(':', 1)[0].toLowerCase() + ':';
    if (!/^[a-z][a-z0-9+.-]*:$/.test(protocol) || U.special(protocol) !== U.special(state.protocol)) return;
    if (protocol === 'file:' && (state.username || state.password || state.port)) return;
    if (state.protocol === 'file:' && !state.hostname) return;
    state.protocol = protocol;
    if (state.port === U.defaultPort(protocol)) state.port = '';
  }
  get username() { return urlState(this).username; }
  set username(value) {
    const state = urlState(this);
    if (allowCredentials(state)) state.username = U.encode(usv(value), 'user');
  }
  get password() { return urlState(this).password; }
  set password(value) {
    const state = urlState(this);
    if (allowCredentials(state)) state.password = U.encode(usv(value), 'user');
  }
  get host() {
    const { hostname, port } = urlState(this);
    return hostname + (port ? ':' + port : '');
  }
  set host(value) { setHost(this, value, false); }
  get hostname() { return urlState(this).hostname; }
  set hostname(value) { setHost(this, value, true); }
  get port() { return urlState(this).port; }
  set port(value) {
    const state = urlState(this);
    if (!allowCredentials(state)) return;
    const raw = usv(value);
    const text = cleanURL(raw);
    if (!raw) state.port = '';
    else {
      const digits = /^\d+/.exec(text)?.[0];
      if (digits && +digits <= 65535) {
        state.port = String(+digits) === U.defaultPort(state.protocol) ? '' : String(+digits);
      }
    }
  }
  get pathname() { return urlState(this).pathname; }
  set pathname(value) {
    const state = urlState(this);
    if (!state.opaque) {
      const path = cleanURL(value);
      state.pathname = !path && !state.slashes ? '/' : U.urlPath(path, state.protocol);
    }
  }
  get search() {
    const s = urlState(this, 'method').query;
    return s.length > 1 ? s : '';
  }
  set search(value) {
    const state = urlState(this);
    const text = cleanURL(value);
    state.query = text ? '?' + U.encode(text.replace(/^\?/, ''), U.special(state.protocol) ? 'special' : 'query') : '';
    updateLinked(this);
  }
  get searchParams() {
    if (!linked.has(this)) {
      const search = new URLSearchParams(urlState(this, '#searchParams').query);
      params.get(search).owner = this;
      linked.set(this, search);
    }
    return linked.get(this);
  }
  get hash() {
    const hash = urlState(this).fragment;
    return hash.length > 1 ? hash : '';
  }
  set hash(value) {
    const text = cleanURL(value);
    urlState(this).fragment = text ? '#' + U.encode(text.replace(/^#/, ''), 'fragment') : '';
  }
  toJSON() { return serialize(urlState(this, 'method')); }
  [customInspect](depth, opts, render) {
    const name = constructorOf(Object.getPrototypeOf(this))?.name || 'URL';
    if (depth < 0) {
      const label = name === 'URL' ? name : name + ' [URL]';
      return Reflect.ownKeys(this).length ? '[' + label + ']' : label + ' {}';
    }
    const fields = {};
    for (const key of ['href', 'origin', 'protocol', 'username', 'password', 'host', 'hostname',
                       'port', 'pathname', 'search', 'searchParams', 'hash']) fields[key] = this[key];
    if (opts.showHidden) fields[urlContextKey] = new URLContext(urlState(this));
    return name + ' ' + render(fields, { ...opts, depth });
  }
}
for (const name of ['parse', 'canParse', 'createObjectURL', 'revokeObjectURL']) {
  Object.defineProperty(URL, name, { enumerable: true });
}
for (const constructor of [URL, URLSearchParams]) {
  for (const name of Object.getOwnPropertyNames(constructor.prototype)) {
    if (name !== 'constructor') Object.defineProperty(constructor.prototype, name, { enumerable: true });
  }
  Object.defineProperty(constructor.prototype, Symbol.toStringTag, { value: constructor.name, configurable: true });
  Object.defineProperty(globalThis, constructor.name, { value: constructor, writable: true, configurable: true });
}

function domainToASCII(value) {
  if (!arguments.length) missing('domain');
  return U.urlDomain(usv(value), false);
}
function domainToUnicode(value) {
  if (!arguments.length) missing('domain');
  return U.urlDomain(usv(value), true);
}
function pathToFileURL(input, options) {
  requireString(input, 'path');
  const windows = !!options?.windows;
  const path = windows ? R.builtins.path.win32 : R.builtins.path.posix;
  let host = '', value = input;
  if (windows) {
    value = value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
    const unc = /^\\\\([^\\]+)(\\.*)$/.exec(value);
    if (unc) {
      host = domainToASCII(cleanURL(unc[1]));
      if (!host) throw invalidURL(unc[1]);
      value = unc[2];
    } else if (value.startsWith('\\\\')) {
      throw coded(new TypeError('UNC path requires a hostname and resource path'), 'ERR_INVALID_ARG_VALUE');
    }
  }
  let resolved = path.resolve(value);
  if (windows) {
    resolved = resolved.replace(/\\/g, '/');
    if (resolved.startsWith('//') && !host) {
      const slash = resolved.indexOf('/', 2);
      host = domainToASCII(resolved.slice(2, slash));
      resolved = resolved.slice(slash);
    }
    if (!resolved.startsWith('/')) resolved = '/' + resolved;
  }
  if ((input.endsWith('/') || windows && input.endsWith('\\')) &&
      (!resolved.endsWith('/') || windows && /^\/[a-z]:\/$/i.test(resolved))) resolved += '/';
  return new URL('file://' + host + U.encode(resolved, 'file'));
}
function filePath(input, options, bytes) {
  const url = typeof input === 'string' ? new URL(input) : input;
  if (!urls.has(url)) throw invalidType('path', 'string or URL', input);
  if (url.protocol !== 'file:') throw coded(new TypeError('The URL must be of scheme file'), 'ERR_INVALID_URL_SCHEME');
  const windows = !!options?.windows;
  const { hostname, pathname } = url;
  if (!windows && hostname) throw coded(new TypeError(
    'File URL host must be "localhost" or empty on linux'), 'ERR_INVALID_FILE_URL_HOST');
  if (!bytes && (/%2f/i.test(pathname) || windows && /%5c/i.test(pathname))) {
    throw Object.assign(coded(new TypeError('File URL path must not include encoded /' +
      (windows ? ' or \\ characters' : ' characters')), 'ERR_INVALID_FILE_URL_PATH'), { input: url });
  }
  let path = windows ? pathname.replace(/\//g, '\\') : pathname;
  if (bytes) path = Buffer.from(U.unescape(path, false, true));
  else path = decodeURIComponent(path);
  if (!windows) return path;
  if (hostname) {
    const prefix = '\\\\' + domainToUnicode(hostname);
    return bytes ? Buffer.concat([Buffer.from(prefix), path]) : prefix + path;
  }
  if (!/^[\\/][a-z]:/i.test(bytes ? path.toString('latin1', 0, 3) : path)) {
    throw Object.assign(coded(new TypeError('File URL path must be absolute'), 'ERR_INVALID_FILE_URL_PATH'),
      { input: url });
  }
  return path.slice(1);
}
function fileURLToPath(input, options = undefined) { return filePath(input, options, false); }
function fileURLToPathBuffer(input, options = undefined) { return filePath(input, options, true); }
function urlToHttpOptions(url) {
  if (!url || typeof url !== 'object') throw invalidType('url', 'object', url);
  const { protocol, hostname, hash, search, pathname, href, port, username, password } = url;
  const options = Object.assign(Object.create(null), url, {
    protocol, hostname: typeof hostname === 'string' && hostname.startsWith('[') ? hostname.slice(1, -1) : hostname,
    hash, search, pathname, path: (pathname || '') + (search || ''), href
  });
  if (port !== '') options.port = Number(port);
  if (username || password) options.auth = decodeURIComponent(username) + ':' + decodeURIComponent(password);
  return options;
}

// Url is the mutable legacy record used by HTTP middleware, not a WHATWG URL.
// An unqualified request target such as //foo/path remains a path by default.
function Url() {
  for (const key of [
    'protocol', 'slashes', 'auth', 'host', 'port', 'hostname', 'hash',
    'search', 'query', 'pathname', 'path', 'href'
  ]) this[key] = null;
}
let warnedLegacy = false;
function urlParse(input, parseQueryString, slashesDenoteHost) {
  if (!warnedLegacy) {
    const caller = getCallSites(12).find(frame => frame.scriptName !== 'node.mbt:bootstrap');
    if (caller && !/(?:^|[\\/])node_modules[\\/]/.test(caller.scriptName)) {
      warnedLegacy = true;
      if (!process.noDeprecation) process.emitWarning(
        '`url.parse()` behavior is not standardized and prone to errors that have security implications. ' +
        'Use the WHATWG URL API instead. CVEs are not issued for `url.parse()` vulnerabilities.',
        'DeprecationWarning', 'DEP0169');
    }
  }
  if (input instanceof Url) return input;
  return new Url().parse(input, parseQueryString, slashesDenoteHost);
}
Url.prototype.parse = function parse(input, parseQueryString, slashesDenoteHost) {
  requireString(input, 'url');
  const [scheme, slashes, authority, auth, host, path, search, hash] = U.legacyParts(input, !!slashesDenoteHost);
  this.protocol = scheme || null;
  this.slashes = !!slashes || null;
  this.auth = auth ? decodeURIComponent(auth) : null;
  if (authority) {
    this.host = host;
    this.parseHost();
    const bracketed = this.hostname.startsWith('[') && this.hostname.endsWith(']');
    if (bracketed) {
      this.host = this.hostname.toLowerCase();
      this.hostname = this.host.slice(1, -1);
    } else {
      if (this.hostname.includes(':')) throw coded(new TypeError('Invalid port'), 'ERR_INVALID_ARG_VALUE');
      if (this.hostname.length > 255) this.hostname = '';
      else if (this.hostname) this.hostname = U.domain(this.hostname.toLowerCase(), false);
      this.host = this.hostname;
    }
    if (this.port) this.host += ':' + this.port;
  }
  this.hash = hash || null;
  this.search = search || null;
  this.query = parseQueryString ? queryParse(search.slice(1)) : search ? search.slice(1) : null;
  this.pathname = path || null;
  this.path = path + search || null;
  this.href = this.format();
  return this;
};
Url.prototype.parseHost = function parseHost() {
  const text = this.host || '';
  const suffix = /:(\d*)$/.exec(text);
  this.port = suffix?.[1] || null;
  this.hostname = suffix ? text.slice(0, suffix.index) : text;
};
Url.prototype.format = function formatUrl() {
  const protocol = this.protocol ? String(this.protocol).replace(/:?$/, ':') : '';
  const auth = this.auth ? encodeURIComponent(this.auth).replace(/%3A/gi, ':') + '@' : '';
  let host = this.host || '';
  if (!host && this.hostname) {
    host = this.hostname.includes(':') && !this.hostname.startsWith('[') ? '[' + this.hostname + ']' : this.hostname;
    if (this.port) host += ':' + this.port;
  }
  let path = (this.pathname || '').replace(/\?/g, '%3F').replace(/#/g, '%23');
  if (this.slashes || U.special(protocol) && host) {
    host = '//' + auth + host;
    if (path && !path.startsWith('/')) path = '/' + path;
  } else if (protocol === 'file:') host = '//';
  else if (host) host = auth + host;
  let search = this.search || (this.query && typeof this.query === 'object' ? queryStringify(this.query) : '');
  search = search.replace(/#/g, '%23');
  if (search && !search.startsWith('?')) search = '?' + search;
  const hash = this.hash ? '#' + this.hash.replace(/^#/, '') : '';
  return protocol + host + path + search + hash;
};
Url.prototype.resolveObject = function resolveObject(target) {
  const dest = typeof target === 'string' ? urlParse(target, false, true) : target;
  const result = Object.assign(new Url(), this);
  result.hash = dest.hash;
  if (dest.protocol && dest.protocol !== this.protocol) {
    if (!U.special(dest.protocol)) return dest;
    Object.assign(result, dest, { slashes: dest.slashes || this.slashes });
    if (!result.host && dest.protocol !== 'file:') {
      [result.host, result.pathname] = U.legacyAddress(dest.pathname || '', true);
      result.hostname = result.host;
    }
    result.host ||= '';
  } else if (dest.slashes && !dest.protocol) {
    Object.assign(result, dest, { protocol: this.protocol });
    if (result.hostname && U.special(result.protocol) && !result.pathname) result.pathname = '/';
  } else if (dest.pathname || dest.host || dest.slashes) {
    if (this.protocol && !U.special(this.protocol)) {
      // In a mailto: or other opaque URL the legacy host is a path component.
      const source = dest.protocol || dest.slashes ? '' : (this.host || '') + (this.pathname || '');
      const path = U.legacyPath(source, (dest.host || '') + (dest.pathname || ''), false, true);
      let [address, tail] = U.legacyAddress(path, false);
      const at = address.lastIndexOf('@');
      if (dest.protocol) result.auth = dest.auth;
      if (at >= 0) {
        result.auth = address.slice(0, at);
        address = address.slice(at + 1);
      }
      result.slashes = dest.slashes || this.slashes;
      result.hostname = result.host = address;
      result.port = null;
      result.pathname = tail || null;
    } else {
      if (dest.host || dest.slashes) {
        if (dest.host !== this.host || dest.auth) result.auth = dest.auth;
        result.host = dest.host;
        result.hostname = dest.hostname;
        result.port = dest.port;
        result.slashes = dest.slashes || this.slashes;
      }
      result.pathname = U.legacyPath(dest.host ? '' : this.pathname || '', dest.pathname || '',
        !!result.host, false) || null;
    }
    result.search = dest.search;
    result.query = dest.query;
  } else if (dest.search !== null) {
    result.search = dest.search;
    result.query = dest.query;
  }
  result.path = (result.pathname || '') + (result.search || '') || null;
  result.href = result.format();
  return result;
};
Url.prototype.resolve = function resolve(target) { return this.resolveObject(target).format(); };
function urlFormat(value, options) {
  if (typeof value === 'string') value = urlParse(value);
  if (!value || typeof value !== 'object') throw invalidType('urlObject', 'object', value);
  if (!urls.has(value)) return Url.prototype.format.call(value);
  if (options == null) return serialize(urlState(value));
  if (typeof options !== 'object') throw invalidType('options', 'object', options);
  return serialize(urlState(value), {
    auth: options.auth === undefined || !!options.auth,
    search: options.search === undefined || !!options.search,
    fragment: options.fragment === undefined || !!options.fragment,
    unicode: !!options.unicode
  });
}
R.builtins.url = {
  Url, parse: urlParse, format: urlFormat, URL, URLSearchParams, domainToASCII,
  domainToUnicode, fileURLToPath, fileURLToPathBuffer, pathToFileURL, urlToHttpOptions,
  resolve: function urlResolve(from, to) { return urlParse(from, false, true).resolve(to); },
  resolveObject: function urlResolveObject(from, to) {
    return from ? urlParse(from, false, true).resolveObject(to) : to;
  }
};

// URLPattern uses Web IDL dictionary order for property access and for the
// result records. The component grammar, token boundaries and regexp source
// are shared MoonBit code. Only regexp evaluation needs the guest JS engine.
const patternStates = new WeakMap();
const patternComponents = ['protocol', 'username', 'password', 'hostname', 'port', 'pathname', 'search', 'hash'];
const patternKeys = [...patternComponents].sort();
const invalidPattern = () => coded(new TypeError('Failed to construct URLPattern'), 'ERR_INVALID_URL_PATTERN');
function patternType(message) { return coded(new TypeError(message), 'ERR_INVALID_ARG_TYPE'); }
function patternInput(input) {
  if (input == null) return {};
  if (typeof input === 'string') return usv(input);
  if (typeof input !== 'object' && typeof input !== 'function') {
    throw patternType('Input must be an object or a string');
  }
  const init = {};
  for (const key of ['baseURL', ...patternKeys]) {
    const value = input[key];
    if (value !== undefined) init[key] = usv(value);
  }
  return init;
}
function urlComponents(url) {
  return {
    protocol: url.protocol.slice(0, -1), username: url.username, password: url.password,
    hostname: url.hostname, port: url.port, pathname: url.pathname,
    search: url.search.slice(1), hash: url.hash.slice(1)
  };
}
function baseComponents(init, pattern) {
  const parts = Object.create(null);
  if (init.baseURL !== undefined) {
    const url = URL.parse(init.baseURL);
    if (!url) return null;
    const base = urlComponents(url);
    // Each explicitly supplied component ends inheritance at that point.
    // A pattern never inherits credentials from its base URL.
    for (const key of ['protocol', 'hostname', 'port', 'pathname', 'search', 'hash']) {
      if (init[key] !== undefined) break;
      parts[key] = pattern ? U.pattern.escape(base[key], false) : base[key];
    }
    if (!pattern && init.protocol === undefined && init.hostname === undefined &&
        init.port === undefined && init.username === undefined) {
      parts.username = base.username;
      if (init.password === undefined) parts.password = base.password;
    }
    const path = init.pathname;
    if (path !== undefined && !urlState(url).opaque && !path.startsWith('/') &&
        !(pattern && /^(?:\\\/|\{\\?\/)/.test(path))) {
      const directory = base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1);
      init = { ...init, pathname: (pattern ? U.pattern.escape(directory, false) : directory) + path };
    }
  }
  for (const key of patternComponents) {
    if (init[key] !== undefined) parts[key] = init[key];
    parts[key] ??= pattern ? '*' : '';
  }
  if (parts.port && U.defaultPort(parts.protocol + ':') === parts.port) parts.port = '';
  parts.protocol = parts.protocol.replace(/:$/, '');
  parts.search = parts.search.replace(/^\?/, '');
  parts.hash = parts.hash.replace(/^#/, '');
  return parts;
}
function canonicalInput(init) {
  const parts = baseComponents(init, false);
  if (!parts) return null;
  if (parts.protocol && !/^[a-z][a-z0-9+.-]*$/i.test(parts.protocol)) return null;
  parts.protocol = parts.protocol.toLowerCase();
  if (parts.hostname) {
    parts.hostname = U.urlDomain(parts.hostname, false);
    if (!parts.hostname) return null;
  }
  if (parts.port) {
    const prefix = /^\d+/.exec(cleanURL(parts.port));
    if (!prefix || Number(prefix[0]) > 65535) return null;
    parts.port = String(Number(prefix[0]));
    if (parts.port === U.defaultPort(parts.protocol + ':')) parts.port = '';
  }
  parts.username = U.encode(parts.username, 'user');
  parts.password = U.encode(parts.password, 'user');
  const scheme = (parts.protocol || 'https') + ':';
  if (parts.pathname && U.special(scheme)) {
    const absolute = parts.pathname.startsWith('/');
    const path = U.urlPath(absolute ? parts.pathname : '/-' + parts.pathname, scheme);
    parts.pathname = absolute ? path : path.slice(path.startsWith('/-') ? 2 : 1);
  } else parts.pathname = U.encode(parts.pathname, 'opaque');
  parts.search = U.encode(parts.search, 'special');
  parts.hash = U.encode(parts.hash, 'fragment');
  return parts;
}
function compilePattern(init, ignoreCase) {
  const parts = baseComponents(init, true);
  if (!parts) throw invalidPattern();
  const state = Object.create(null);
  state.hasRegExpGroups = false;
  for (const key of patternComponents) {
    const value = parts[key];
    let type = key;
    if (key === 'hostname' && /^(?:\[|\\\[|\{\\?\[)/.test(value)) type = 'ipv6';
    if (key === 'pathname' && !['http', 'https', 'ws', 'wss', 'file', 'ftp'].some(s => state.protocol.re.test(s))) {
      type = 'opaque';
    }
    const names = [];
    const ok = U.pattern.compile(type, value, name => names.push(name), (canonical, source, custom) => {
      let re;
      try { re = new RegExp(source, ignoreCase ? 'iv' : 'v'); }
      catch { throw invalidPattern(); }
      state[key] = { canonical, names, re };
      if (custom) state.hasRegExpGroups = true;
    });
    if (!ok) throw invalidPattern();
  }
  return state;
}
function URLPattern(input = {}, baseURL, options) {
  if (!new.target) {
    throw coded(new TypeError("Class constructor URLPattern cannot be invoked without 'new'"),
      'ERR_CONSTRUCT_CALL_REQUIRED');
  }
  input = patternInput(input);
  if (arguments.length < 3 && (baseURL == null || typeof baseURL === 'object')) {
    options = baseURL;
    baseURL = undefined;
  } else {
    if (baseURL != null && typeof baseURL !== 'string') {
      throw patternType('second argument must be a string or object');
    }
    baseURL = usv(baseURL);
  }
  if (options != null && typeof options !== 'object') throw patternType('options must be an object');
  const ignoreCase = !!options?.ignoreCase;
  let init;
  if (typeof input === 'string') {
    init = { baseURL };
    if (!U.pattern.split(input, baseURL !== undefined, (key, value) => { init[key] = value; })) {
      throw invalidPattern();
    }
  } else {
    if (baseURL !== undefined) throw invalidPattern();
    init = input;
  }
  patternStates.set(this, compilePattern(init, ignoreCase));
}
function patternState(instance) {
  const state = patternStates.get(instance);
  if (!state) throw new TypeError('Illegal invocation');
  return state;
}
function matchPattern(instance, input, baseURL, testOnly) {
  const state = patternState(instance);
  input = patternInput(input);
  if (baseURL !== undefined) {
    if (baseURL !== null && typeof baseURL !== 'string') throw patternType('baseURL must be a string');
    baseURL = usv(baseURL);
  }
  let parts;
  if (typeof input === 'string') {
    const url = URL.parse(input, baseURL);
    if (url) parts = urlComponents(url);
  } else {
    if (baseURL !== undefined) {
      throw coded(new TypeError('baseURL is not allowed with a dictionary input'), 'ERR_OPERATION_FAILED');
    }
    parts = canonicalInput(input);
  }
  if (!parts) return testOnly ? false : null;
  const result = {};
  for (const key of patternKeys) {
    if (!testOnly && key === 'password') result.inputs = baseURL === undefined ? [input] : [input, baseURL];
    const { re, names } = state[key];
    const match = re.exec(parts[key]);
    if (!match) return testOnly ? false : null;
    if (!testOnly) {
      const groups = {};
      // Preserve capture positions when materializing the result record.
      // A parameter can be named "__proto__" or another inherited key.
      for (let i = names.length - 1; i >= 0; --i) {
        Object.defineProperty(groups, names[i],
          { value: match[i + 1], writable: true, enumerable: true, configurable: true });
      }
      result[key] = { groups, input: parts[key] };
    }
  }
  return testOnly ? true : result;
}
for (const name of [...patternComponents, 'hasRegExpGroups']) {
  Object.defineProperty(URLPattern.prototype, name, {
    configurable: true, enumerable: true,
    get() {
      const state = patternState(this);
      return name === 'hasRegExpGroups' ? state.hasRegExpGroups : state[name].canonical;
    }
  });
}
Object.assign(URLPattern.prototype, {
  exec(input = {}, baseURL) { return matchPattern(this, input, baseURL, false); },
  test(input = {}, baseURL) { return matchPattern(this, input, baseURL, true); }
});
Object.defineProperty(URLPattern.prototype, Symbol.toStringTag, { value: 'URLPattern', configurable: true });
Object.defineProperty(globalThis, 'URLPattern', { value: URLPattern, configurable: true, writable: true });
R.builtins.url.URLPattern = URLPattern;

// Metadata helpers shared by code using util directly and the Web adapters.
// The native environment parser crosses a UTF-8 boundary. On well-formed
// strings its byte ordering is scalar ordering, including supplementary keys.
function compareEnvKeys(a, b) {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length;) {
    const point = a.codePointAt(i);
    const delta = point - b.codePointAt(i);
    if (delta) return delta;
    i += point > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}
function parseEnv(input) {
  requireString(input, 'content');
  const values = new Map();
  U.parseEnv(input.toWellFormed(), (key, value) => values.set(key, value));
  const result = Object.create(null);
  for (const key of Array.from(values.keys()).sort(compareEnvKeys)) result[key] = values.get(key);
  return result;
}
function mimeCheck(value, part, source = value) {
  const parameter = part === 'parameter value';
  const invalid = U.invalidMime(value, parameter);
  if ((!value && !parameter) || invalid >= 0) {
    const suffix = invalid >= 0 ? ' at ' + invalid : '';
    throw coded(new TypeError(`The MIME syntax for a ${part} in "${source}" is invalid${suffix}`),
      'ERR_INVALID_MIME_SYNTAX');
  }
  return parameter ? value : value.toLowerCase();
}
class MIMEParams {
  #items = new Map();
  delete(key) { this.#items.delete(String(key).toLowerCase()); }
  get(key) { return this.#items.get(String(key).toLowerCase()) ?? null; }
  has(key) { return this.#items.has(String(key).toLowerCase()); }
  set(name, value) {
    this.#items.set(mimeCheck(String(name), 'parameter name'), mimeCheck(String(value), 'parameter value'));
  }
  entries() { return this.#items.entries(); }
  keys() { return this.#items.keys(); }
  values() { return this.#items.values(); }
  toString() { return Array.from(this, ([k, v]) => k + '=' + U.mimeValue(v)).join(';'); }
  toJSON() { return this.toString(); }
}
Object.defineProperty(MIMEParams.prototype, Symbol.iterator,
  { value: MIMEParams.prototype.entries, writable: true, configurable: true });
class MIMEType {
  #type;
  #subtype;
  #params = new MIMEParams();
  constructor(input) {
    const text = String(input).replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
    const slash = text.indexOf('/');
    const semicolon = text.indexOf(';', slash + 1);
    const end = semicolon === -1 ? text.length : semicolon;
    this.#type = mimeCheck(slash < 0 ? '' : text.slice(0, slash), 'type', text);
    this.#subtype = mimeCheck(text.slice(slash + 1, end).replace(/[\t\n\r ]+$/, ''), 'subtype', text);
    if (semicolon !== -1) U.mimeParams(text.slice(semicolon + 1), (name, value) => {
      if (!this.#params.has(name)) this.#params.set(name, value);
    });
  }
  static parse(input) {
    try { return new MIMEType(input); }
    catch (e) { if (e.code === 'ERR_INVALID_MIME_SYNTAX') return null; throw e; }
  }
  get type() { return this.#type; }
  set type(value) { this.#type = mimeCheck(String(value), 'type'); }
  get subtype() { return this.#subtype; }
  set subtype(value) { this.#subtype = mimeCheck(String(value), 'subtype'); }
  get essence() { return this.#type + '/' + this.#subtype; }
  get params() { return this.#params; }
  toString() {
    const suffix = this.#params.toString();
    return this.essence + (suffix ? ';' + suffix : '');
  }
  toJSON() { return this.toString(); }
}

// Source Map v3. Keep the decoded index inside MoonBit, and preserve the
// payload's JS shape and source strings for callers inspecting the map.
function cloneMapPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw invalidType('payload', 'object', payload);
  }
  const copy = { ...payload };
  for (const key of Object.keys(copy)) {
    if (Array.isArray(copy[key])) copy[key] = [...copy[key]];
  }
  return copy;
}
class SourceMap {
  #payload;
  #parts;
  #index = U.sourceIndex();
  #lineLengths;
  constructor(payload, { lineLengths } = {}) {
    this.#payload = cloneMapPayload(payload);
    if (Array.isArray(lineLengths) && lineLengths.length) this.#lineLengths = lineLengths;
    const sections = this.#payload.sections ?? [{ map:this.#payload, offset:{ line:0, column:0 } }];
    this.#parts = [];
    for (const { map, offset } of sections) {
      if (map.mappings == null) throw new TypeError('String.prototype.charAt called on null or undefined');
      const section = this.#parts.push({ sources:[...map.sources], names:map.names && [...map.names] }) - 1;
      U.decodeMappings(this.#index, section, offset.line | 0, offset.column | 0, String(map.mappings));
    }
  }
  get payload() { return cloneMapPayload(this.#payload); }
  get lineLengths() { return this.#lineLengths?.slice(); }
  findEntry(lineOffset, columnOffset) {
    const point = U.lookupMapping(this.#index, Math.trunc(lineOffset), Math.trunc(columnOffset));
    if (!point.length) return {};
    const part = this.#parts[point[2]];
    return { generatedLine:point[0], generatedColumn:point[1], originalSource:part?.sources[point[3]],
      originalLine:part && point[4], originalColumn:part && point[5], name:part?.names?.[point[6]] };
  }
  findOrigin(lineNumber, columnNumber) {
    const entry = this.findEntry(lineNumber - 1, columnNumber - 1);
    if (entry.originalSource === undefined) return {};
    return { name:entry.name, fileName:entry.originalSource,
      lineNumber:entry.originalLine + (lineNumber - entry.generatedLine),
      columnNumber:entry.originalColumn + (columnNumber - entry.generatedColumn) };
  }
}
let sourceMapSupport;
function getSourceMapsSupport() { return sourceMapSupport; }
function setSourceMapsSupport(enabled, options = {}) {
  if (typeof enabled !== 'boolean') throw invalidType('enabled', 'boolean', enabled);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalidType('options', 'object', options);
  const { nodeModules = false, generatedCode = false } = options;
  if (typeof nodeModules !== 'boolean') throw invalidType('options.nodeModules', 'boolean', nodeModules);
  if (typeof generatedCode !== 'boolean') throw invalidType('options.generatedCode', 'boolean', generatedCode);
  sourceMapSupport = Object.freeze({ __proto__:null, enabled, nodeModules, generatedCode });
}
setSourceMapsSupport(false);
process.setSourceMapsEnabled = function setSourceMapsEnabled(enabled) {
  setSourceMapsSupport(enabled, { nodeModules:enabled, generatedCode:enabled });
};
Object.defineProperty(process, 'sourceMapsEnabled', {
  get() { return sourceMapSupport.enabled; }, enumerable:true, configurable:true
});

// Cache only references and line lengths during compilation. The first
// lookup decodes the payload. HTTP and other remote URIs are never fetched.
const mapCache = new Map();
const generatedMapCache = new Map();
const mapFinalizer = new FinalizationRegistry(({ keys, token }) => {
  for (const key of keys) if (mapCache.get(key)?.token === token) mapCache.delete(key);
});
const sourceProtocol = /^[a-z][a-z0-9+.-]*:/i;
function sourceKey(file) {
  return sourceProtocol.test(file) ? file : pathToFileURL(file).href;
}
function allowMap(file) {
  return typeof file === 'string' && !file.startsWith('node:') &&
    (sourceMapSupport.nodeModules || !/(?:^|[/\\])node_modules(?:[/\\]|$)/.test(file));
}
R.vmSourceURL = source => source.includes('sourceURL=') ?
  U.sourceDirective(source, 'sourceURL=') || undefined : undefined;
R.sourceMappingURL = source => source.includes('sourceMappingURL=') ?
  U.sourceDirective(source, 'sourceMappingURL=') || undefined : undefined;
R.cacheSourceMap = (file, source, module, generated = false) => {
  if (!sourceMapSupport.enabled || typeof source !== 'string' || !source.includes('sourceMappingURL=')) return;
  try {
    const reference = R.sourceMappingURL(source);
    if (!reference) return;
    const url = source.includes('sourceURL=') && U.sourceDirective(source, 'sourceURL=');
    const hint = url && sourceKey(url);
    if (generated && !hint && !sourceMapSupport.generatedCode) return;
    const filename = generated && hint ? hint : sourceKey(file);
    if (!allowMap(filename)) return;
    const keys = hint && hint !== filename ? [filename, hint] : [filename];
    const entry = { filename, reference, lengths:Array.from(U.lineLengths(source)), token:{} };
    if (generated && hint) {
      generatedMapCache.set(filename, entry);
      return;
    }
    if (module && typeof module === 'object') {
      entry.owner = new WeakRef(module);
      mapFinalizer.register(module, { keys, token:entry.token });
    }
    for (const key of keys) mapCache.set(key, entry);
  } catch { /* Invalid map metadata must not prevent module execution. */ }
};
function resolveMapData(entry) {
  let base = entry.filename;
  const reference = entry.reference;
  let content;
  if (reference.startsWith('data:')) {
    const comma = reference.indexOf(',');
    if (comma < 0) return;
    const parts = reference.slice(5, comma).split(';');
    if (parts[0] !== 'application/json') return;
    const text = reference.slice(comma + 1);
    content = parts.at(-1) === 'base64' ? Buffer.from(text, 'base64').toString('utf8') : text;
  } else {
    if (sourceProtocol.test(reference)) return;
    const file = new URL(reference, base);
    if (file.protocol !== 'file:' || file.hostname) return;
    base = file.href;
    content = R.builtins.fs.readFileSync(fileURLToPath(file), 'utf8');
  }
  const map = JSON.parse(content);
  for (const part of map.sections ? map.sections.map(section => section.map) : [map]) {
    part.sources = part.sources.map(source => {
      const value = (part.sourceRoot || '') + source;
      return R.builtins.path.isAbsolute(value) ? pathToFileURL(value).href : new URL(value, base).href;
    });
    part.sourceRoot = '';
  }
  return new SourceMap(map, { lineLengths:entry.lengths });
}
function findSourceMap(sourceURL) {
  if (!allowMap(sourceURL)) return;
  try {
    const key = sourceKey(sourceURL);
    let entry = mapCache.get(key);
    if (!entry || (entry.owner && !entry.owner.deref())) entry = generatedMapCache.get(key);
    if (!entry) return;
    if (!entry.resolved) {
      entry.resolved = true;
      entry.map = resolveMapData(entry);
    }
    return entry.map;
  } catch { return undefined; }
}
R.sourceMapAPI = { SourceMap, findSourceMap, getSourceMapsSupport, setSourceMapsSupport };

function mappedStackSite(site, caller) {
  try {
    const file = site.getScriptNameOrSourceURL();
    const map = findSourceMap(file);
    if (!map) return site;
    const entry = map.findEntry(site.getLineNumber() - 1, site.getColumnNumber() - 1);
    if (entry.originalSource === undefined) return site;
    const source = entry.originalSource.startsWith('file:') ?
      fileURLToPath(entry.originalSource) : entry.originalSource;
    let name = map.findEntry(site.getEnclosingLineNumber() - 1, site.getEnclosingColumnNumber() - 1).name;
    if (!name && caller?.getFileName() === file) {
      name = map.findEntry(caller.getLineNumber() - 1, caller.getColumnNumber() - 1).name;
    }
    name ||= site.getFunctionName() || site.getMethodName() || '<anonymous>';
    const owner = site.getTypeName();
    if (owner && owner !== 'global') name = owner + '.' + name;
    return (site.isConstructor() ? 'new ' : site.isAsync() ? 'async ' : '') + name +
      ' (' + source + ':' + (entry.originalLine + 1) + ':' + (entry.originalColumn + 1) + ')';
  } catch { return site; }
}


// Keep source coordinates from QuickJS. It reports function names but does
// not disclose the receiver or the function objects of captured frames.
const intrinsicError = Error;
function normalizeFrames(frames) {
  let origin;
  for (let i = frames.length - 1; i >= 0; i--) {
    const frame = frames[i];
    if (['<eval>', '<anonymous>'].includes(frame.functionName)) frame.functionName = '';
    if (frame.evalCall) {
      frame.scriptName = '';
      if (!frame.functionName) frame.functionName = 'eval';
      frame.evalOrigin = frame.sourceURL || origin;
      continue;
    }
    frame.scriptName = frame.scriptName.replace(/^.*\/(\[(?:eval|stdin)\])$/, '$1');
    if (i && frames[i - 1].evalCall) {
      const caller = new CallSite(frame);
      const label = caller.getFunctionName() ? String(caller) : '<anonymous> (' + caller + ')';
      origin = 'eval at ' + label;
    }
  }
  return frames;
}
function collectFrames(boundary, limit) {
  if (H.callSites) return normalizeFrames(H.callSites(boundary, limit));
  const frames = [];
  let found = false;
  for (const line of String(new intrinsicError().stack || '').split('\n')) {
    const match = /^\s*at (?:(.*?) \()?(.+):(\d+):(\d+)\)?$/.exec(line);
    if (!match) continue;
    const name = match[1] || '';
    if (!found) { found = name === boundary.name; continue; }
    if (frames.length >= limit) break;
    frames.push({
      functionName: name === '<anonymous>' || name === '<eval>' ? '' : name,
      scriptName: match[2].replace(/^.*\/(\[(?:eval|stdin)\])$/, '$1'),
      lineNumber: Number(match[3]), columnNumber: Number(match[4])
    });
  }
  return frames;
}
// Like a native synchronous-I/O diagnostic this must work even with a
// user-supplied Error.prepareStackTrace or a zero Error.stackTraceLimit.
// Use the real QuickJS locations, including the user's call site.
let tracingSync = false;
R.printSyncIOTrace = function printSyncIOTrace(method) {
  if (tracingSync) return;
  tracingSync = true;
  try {
    const frames = collectFrames(printSyncIOTrace, 32);
    let start = 0;
    if (method) {
      const api = frames.findIndex(f => f.scriptName === 'node.mbt:bootstrap' && f.functionName === method);
      const outer = frames.findIndex(f => f.scriptName === 'node.mbt:bootstrap' && f.functionName.endsWith('Sync'));
      start = api >= 0 ? api : Math.max(0, outer);
    }
    const lines = frames.slice(start, start + 10).map(frame => {
      const where = (frame.sourceURL || frame.scriptName || '<anonymous>') +
        ':' + frame.lineNumber + ':' + frame.columnNumber;
      return '    at ' + (frame.functionName ? frame.functionName + ' (' + where + ')' : where);
    });
    H.write(2, '(node:' + H.pid + ') WARNING: Detected use of sync API\n' + lines.join('\n') + '\n\n');
  } catch {
    // An unavailable stderr must not turn a successful operation into a failure.
  } finally { tracingSync = false; }
};
// Map displayed internal frames to the original adapter. The raw file
// and call-site getters still identify the actual QuickJS compilation unit.
function adapterLocation(line, column) {
  const sources = R.bootstrapSources;
  let lo = 0, hi = sources?.length ?? 0;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const item = sources[mid];
    if (line < item[0]) hi = mid;
    else if (line > item[1]) lo = mid + 1;
    else return 'node:internal/node.mbt/' + item[2] + ':' + (line - item[0] + 1) + ':' + column;
  }
}
class CallSite {
  #frame;
  constructor(frame) { this.#frame = frame; }
  getFileName() { return this.isEval() ? undefined : this.#frame.scriptName; }
  getScriptNameOrSourceURL() { return this.#frame.sourceURL || this.getFileName(); }
  getLineNumber() { return this.#frame.lineNumber; }
  getColumnNumber() { return this.#frame.columnNumber; }
  getEnclosingLineNumber() { return this.#frame.firstLine; }
  getEnclosingColumnNumber() { return this.#frame.firstColumn; }
  getFunctionName() { return this.#frame.functionName || null; }
  getFunction() { return undefined; }
  getThis() { return undefined; }
  getMethodName() { return this.#frame.methodName ?? null; }
  getTypeName() { return this.#frame.typeName ?? null; }
  getPromiseIndex() { return null; }
  getEvalOrigin() { return this.#frame.evalOrigin; }
  isConstructor() { return this.#frame.constructorCall ?? this.#frame.functionName.startsWith('new '); }
  isEval() { return this.#frame.evalCall ?? (this.#frame.scriptName === '<eval>'); }
  isAsync() { return this.#frame.functionName.startsWith('async '); }
  isNative() { return false; } // Only bytecode frames have source coordinates.
  isPromiseAll() { return false; }
  isToplevel() { return this.#frame.topLevel ?? true; }
  toString() {
    let file = this.getScriptNameOrSourceURL();
    if (!file && this.isEval()) file = (this.getEvalOrigin() ? this.getEvalOrigin() + ', ' : '') + '<anonymous>';
    const mapped = file === 'node.mbt:bootstrap' && adapterLocation(this.getLineNumber(), this.getColumnNumber());
    const line = this.getLineNumber(), column = this.getColumnNumber();
    const location = mapped || (line <= 0 ? file : column <= 0 ? file + ':' + line :
      file + ':' + line + ':' + column);
    let name = this.getFunctionName();
    if (this.isConstructor()) name = 'new ' + (name || '<anonymous>');
    else if (!this.isToplevel()) {
      const owner = this.getTypeName();
      const key = this.getMethodName();
      if (!name) name = key || '<anonymous>';
      if (key && name !== key && !name.endsWith('.' + key) && name !== 'get ' + key && name !== 'set ' + key) {
        name += ' [as ' + key + ']';
      }
      if (owner && !name.includes('.') && !name.startsWith('get ') && !name.startsWith('set ')) name = owner + '.' + name;
    }
    return name ? `${name} (${location})` : location;
  }
}
let preparingStack = false;
function errorDescription(target) {
  if (target instanceof AssertionError) return AssertionError.prototype.toString.call(target);
  if (codedErrors.has(target)) return codedDescription.call(target);
  return intrinsicError.prototype.toString.call(target);
}
function renderStack(target, frames, ErrorType = intrinsicError) {
  if (!frames) return undefined;
  const replFrames = R.replFrames?.(target, frames);
  if (replFrames) {
    frames = replFrames;
    ErrorType = intrinsicError;
  }
  const info = R.vmDiagnostic?.(target, frames);
  const sites = frames.map(frame => new CallSite(frame));
  const hook = ErrorType.prepareStackTrace;
  if (!preparingStack && typeof hook === 'function') {
    preparingStack = true;
    try {
      const value = hook.call(ErrorType, target, sites);
      return info && typeof value === 'string' ? info + value : value;
    }
    finally { preparingStack = false; }
  }
  const name = errorDescription(target);
  const display = sourceMapSupport.enabled ?
    sites.map((site, index) => mappedStackSite(site, sites[index + 1])) : sites;
  return (info || '') + [name, ...display].join('\n    at ');
}
function captureStackTrace(target, constructorOpt) {
  captureError(target, constructorOpt, intrinsicError, captureStackTrace);
}
function captureError(target, constructorOpt, ErrorType, boundary) {
  if (target === null || !['object', 'function'].includes(typeof target)) {
    throw new TypeError('invalid_argument');
  }
  const traceLimit = Object.getOwnPropertyDescriptor(ErrorType, 'stackTraceLimit')?.value;
  const limit = typeof traceLimit === 'number' && traceLimit > 0 ?
    Math.min(0xffffffff, Math.trunc(traceLimit)) : 0;
  const skip = typeof constructorOpt === 'function' ? constructorOpt : boundary;
  const frames = typeof traceLimit === 'number' ? collectFrames(skip, limit) : null;
  let prepared = false, result;
  // The prepareStackTrace hook and target message can change after capture.
  // Read them only once, on the first access to .stack.
  Object.defineProperty(target, 'stack', {
    configurable: true,
    get() {
      if (prepared) return result;
      result = renderStack(target, frames, ErrorType);
      prepared = true;
      return result;
    },
    set(value) { prepared = true; result = value; }
  });
}
if (typeof intrinsicError.captureStackTrace !== 'function') {
  intrinsicError.stackTraceLimit = 10;
  Object.defineProperty(intrinsicError, 'captureStackTrace', {
    value: captureStackTrace, writable: true, configurable: true
  });
}
function generatedMetadata(source) {
  try {
    const alias = U.sourceDirective(source, 'sourceURL=');
    if (!alias || alias.includes('\0') || alias.startsWith('node.mbt:')) return;
    // A sourceURL labels frames. It does not replace the import referrer,
    // and inspecting it never loads source code from the supplied location.
    R.cacheSourceMap(alias, source, null, true);
    return alias;
  } catch { return undefined; }
}
R.installVmStack = (realm) => {
  const ErrorType = realm.global.Error;
  ErrorType.stackTraceLimit = 10;
  function captureStackTrace(target, constructorOpt) {
    captureError(target, constructorOpt, ErrorType, captureStackTrace);
  }
  Object.defineProperty(ErrorType, 'captureStackTrace', {
    value: captureStackTrace, writable: true, configurable: true
  });
  realm.setStackRenderer(ErrorType,
    (target, frames) => renderStack(target, normalizeFrames(frames), ErrorType), generatedMetadata);
};
H.setStackRenderer?.(intrinsicError, (target, frames) => renderStack(target, normalizeFrames(frames)), generatedMetadata);

// QuickJS reports script names rather than V8 script IDs. Assign IDs to
// scripts on first observation and reuse them for subsequent call sites.
const scriptIds = new Map();
function getCallSites(frameCount = 10, options = {}) {
  if (typeof frameCount === 'object' && arguments.length === 1) {
    options = frameCount;
    frameCount = 10;
  }
  if (typeof frameCount !== 'number') throw invalidType('frameCount', 'number', frameCount);
  if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 200) {
    const range = Number.isInteger(frameCount) ? '>= 1 && <= 200' : 'an integer';
    throw coded(new RangeError(
      `The value of "frameCount" is out of range. It must be ${range}. Received ${frameCount}`), 'ERR_OUT_OF_RANGE');
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalidType('options', 'object', options);
  if (options.sourceMap !== undefined && typeof options.sourceMap !== 'boolean') {
    throw invalidType('options.sourceMap', 'boolean', options.sourceMap);
  }
  const useMaps = options.sourceMap ?? process.execArgv.includes('--enable-source-maps');
  const frames = [];
  for (const frame of collectFrames(getCallSites, frameCount)) {
    const { scriptName, functionName, lineNumber, columnNumber } = frame;
    if (useMaps) {
      const entry = findSourceMap(scriptName)?.findEntry(lineNumber - 1, columnNumber - 1);
      if (entry?.originalSource) {
        frames.push({ __proto__:null, functionName:entry.name || functionName,
          scriptName:entry.originalSource, lineNumber:entry.originalLine + 1,
          column:entry.originalColumn + 1, columnNumber:entry.originalColumn + 1 });
        continue;
      }
    }
    if (!scriptIds.has(scriptName)) scriptIds.set(scriptName, String(scriptIds.size + 1));
    frames.push(Object.assign(Object.create(null), {
      functionName, scriptId: scriptIds.get(scriptName), scriptName,
      lineNumber, columnNumber, column: columnNumber
    }));
  }
  return frames;
}
let systemErrors;
function getSystemErrorMap() {
  if (typeof H.systemErrors !== 'function') return R.unsupported('util.getSystemErrorMap');
  const entries = H.systemErrors();
  return new Map(entries.map(([code, name, message]) => [code, [name, message]]));
}
function systemError(err, index) {
  if (typeof err !== 'number') throw invalidType('err', 'number', err);
  if (!Number.isSafeInteger(err) || err >= 0) throw coded(
    new RangeError(`The value of "err" is out of range. It must be a negative integer. Received ${err}`),
    'ERR_OUT_OF_RANGE');
  systemErrors ??= getSystemErrorMap();
  return systemErrors.get(err)?.[index] ?? 'Unknown system error ' + err;
}
function convertProcessSignalToExitCode(signalCode) {
  const signals = R.builtins.os?.constants?.signals;
  if (!signals) return R.unsupported('util.convertProcessSignalToExitCode');
  if (typeof signalCode !== 'string' || !owns(signals, signalCode)) {
    const valid = Object.keys(signals).map(name => "'" + name + "'").join(', ');
    throw coded(new TypeError(
      `The argument 'signalCode' must be one of: ${valid}. Received ${inspect(signalCode)}`),
      'ERR_INVALID_ARG_VALUE');
  }
  return 128 + signals[signalCode];
}
function markPromiseAsHandled(value) {
  if (!types.isPromise(value)) throw invalidType('promise', 'Promise', value);
  if (H.markPromiseHandled) return H.markPromiseHandled(value);
  Promise.prototype.then.call(value, undefined, () => undefined);
}
const { kWeakHandler, kResistStopPropagation } = R.internalEventTarget;
const resolvePromise = Promise.resolve.bind(Promise);
const createDeferred = Promise.withResolvers.bind(Promise);
async function aborted(signal, resource) {
  if (!R.isAbortSignal(signal))
    throw coded(new TypeError('signal is not of type AbortSignal.'), 'ERR_INVALID_ARG_TYPE');
  if (resource == null || !['object', 'function'].includes(typeof resource)) throw invalidType('resource', 'object', resource);
  if (signal.aborted) return resolvePromise();
  const { promise, resolve } = createDeferred();
  // The resource keeps the handler alive. EventTarget removes the weak
  // registration when either the signal or the resource is collected.
  signal.addEventListener('abort', resolve, {
    __proto__: null, [kWeakHandler]: resource, once: true, [kResistStopPropagation]: true,
  });
  return promise;
}
Object.assign(util, {
  parseEnv, MIMEType, MIMEParams, getCallSites, getSystemErrorMap,
  getSystemErrorName: function getSystemErrorName(err) { return systemError(err, 0); },
  getSystemErrorMessage: function getSystemErrorMessage(err) { return systemError(err, 1); },
  convertProcessSignalToExitCode, markPromiseAsHandled, aborted
});

// The scheduler and guest Promise objects stay in JS. MoonBit controls
// admission, cancellation windows and release of rate and concurrency slots.
const limiter = U.limit;
function checkLimitNumber(value, name, min, max = Number.MAX_SAFE_INTEGER, infinity = false) {
  if (typeof value !== 'number') throw invalidType(name, 'number', value);
  if (infinity && value === Infinity) return;
  if (!Number.isInteger(value) || value < min || value > max) {
    const requirement = Number.isInteger(value) ? `>= ${min} && <= ${max}` : 'an integer';
    throw coded(new RangeError(`The value of "${name}" is out of range. It must be ${requirement}. Received ${value}`),
      'ERR_OUT_OF_RANGE');
  }
}
function limitAbort(cause, message = 'The operation was aborted') {
  return Object.assign(new Error(message, { cause }), { name: 'AbortError', code: 'ABORT_ERR' });
}
function limitOptions(options, flags) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalidType('options', 'object', options);
  for (const key of flags) {
    if (options[key] !== undefined && typeof options[key] !== 'boolean') throw invalidType('options.' + key, 'boolean', options[key]);
  }
  const { signal } = options;
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw coded(new TypeError('The "options.signal" property must be an instance of AbortSignal. Received ' +
      received(signal)), 'ERR_INVALID_ARG_TYPE');
  }
  if (signal?.aborted) throw limitAbort(signal.reason);
  return signal;
}
function callableInfo(fn, wrapper) {
  Object.defineProperties(wrapper, {
    name: { value: fn.name, configurable: true },
    length: { value: fn.length, configurable: true }
  });
}
function debounce(fn, wait, options = {}) {
  requireFunction(fn, 'fn');
  checkLimitNumber(wait, 'wait', 0, R.timeoutMax);
  const signal = limitOptions(options, ['leading', 'rejectOnCancel']);
  const state = limiter.debounce(!!options.leading, !!options.rejectOnCancel);
  let timer, pending = [], args, referenced = true;
  function invoke(calls, input) {
    try {
      const result = Reflect.apply(fn, debounced, input);
      for (const call of calls) call.resolve(result);
    } catch (error) {
      for (const call of calls) call.reject(error);
    }
  }
  function close(flush) {
    if (signal?.aborted) return cancel(signal.reason);
    if (flush && !pending.length) return;
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!limiter.close(state, flush)) return;
    const calls = pending, input = args;
    pending = [];
    args = undefined;
    invoke(calls, input);
  }
  function cancel(reason) {
    if (timer) clearTimeout(timer);
    timer = undefined;
    limiter.close(state, false);
    const error = limitAbort(reason);
    for (const call of pending) call.reject(error);
    pending = [];
    args = undefined;
  }
  function debounced(...input) {
    if (signal?.aborted) return Promise.reject(limitAbort(signal.reason));
    const call = Promise.withResolvers();
    const action = limiter.offer(state);
    if (timer) timer.refresh();
    else {
      timer = setTimeout(() => close(false), wait);
      if (!referenced) timer.unref();
    }
    if (action === 'invoke') invoke([call], input);
    else {
      if (pending.length) {
        const previous = pending.at(-1);
        // Only the last promise announces an unhandled failure for a batch.
        markPromiseAsHandled(previous.promise);
        if (action === 'replace') {
          previous.reject(limitAbort(undefined, 'The debounced call was superseded'));
          pending.pop();
        }
      }
      args = input;
      pending.push(call);
    }
    return call.promise;
  }
  callableInfo(fn, debounced);
  Object.assign(debounced, {
    cancel,
    flush() { close(true); },
    ref() { referenced = true; timer?.ref(); return debounced; },
    unref() { referenced = false; timer?.unref(); return debounced; }
  });
  Object.defineProperties(debounced, {
    pending: { get: () => pending.at(-1)?.promise ?? null },
    pendingCount: { get: () => pending.length }
  });
  signal?.addEventListener('abort', () => cancel(signal.reason), { once: true });
  return debounced;
}

function throttle(fn, limit, interval, options = {}) {
  requireFunction(fn, 'fn');
  checkLimitNumber(limit, 'limit', 1);
  checkLimitNumber(interval, 'interval', 0, R.timeoutMax);
  const signal = limitOptions(options, ['strict']);
  const { concurrency = Infinity, maxPending = Infinity, overflow = 'queue' } = options;
  checkLimitNumber(concurrency, 'options.concurrency', 1, Number.MAX_SAFE_INTEGER, true);
  checkLimitNumber(maxPending, 'options.maxPending', 0, Number.MAX_SAFE_INTEGER, true);
  if (!['queue', 'drop'].includes(overflow)) {
    throw coded(new TypeError("The property 'options.overflow' must be one of: 'queue', 'drop'. Received " +
      inspect(overflow)), 'ERR_INVALID_ARG_VALUE');
  }
  const state = limiter.throttle(limit, interval, !!options.strict, concurrency, overflow === 'drop' ? 0 : maxPending);
  let queue = [], head = 0, timer, referenced = true, draining = false;
  const time = () => Math.floor(H.now());
  function cancel(reason) {
    if (timer) clearTimeout(timer);
    timer = undefined;
    limiter.reset(state);
    const error = limitAbort(reason);
    for (let i = head; i < queue.length; ++i) queue[i].reject(error);
    queue = [];
    head = 0;
  }
  function invoke(call, now) {
    limiter.begin(state, now);
    function finish(settle, result) {
      limiter.finish(state);
      settle(result);
      drain();
    }
    let value;
    try { value = Reflect.apply(fn, throttled, call.args); }
    catch (error) { finish(call.reject, error); return; }
    Promise.resolve(value).then(value => finish(call.resolve, value), error => finish(call.reject, error));
  }
  function drain() {
    if (draining || timer || head === queue.length) return;
    draining = true;
    try {
      while (head < queue.length) {
        if (signal?.aborted) return cancel(signal.reason);
        const now = time();
        const wait = limiter.wait(state, now);
        if (wait < 0) return;
        if (wait > 0) {
          timer = setTimeout(() => { timer = undefined; drain(); }, wait);
          if (!referenced) timer.unref();
          return;
        }
        const call = queue[head];
        queue[head++] = undefined;
        if (head === queue.length) { queue = []; head = 0; }
        else if (head > 64 && head * 2 >= queue.length) { queue = queue.slice(head); head = 0; }
        invoke(call, now);
      }
    } finally { draining = false; }
  }
  function throttled(...args) {
    if (signal?.aborted) return Promise.reject(limitAbort(signal.reason));
    const now = time();
    const action = limiter.admit(state, now, queue.length - head);
    const call = Promise.withResolvers();
    if (action === 'drop') {
      markPromiseAsHandled(call.promise);
      call.reject(coded(new Error('The call was dropped by the throttled function'), 'ERR_THROTTLED'));
    } else {
      call.args = args;
      if (action === 'invoke') invoke(call, now);
      else { queue.push(call); drain(); }
    }
    return call.promise;
  }
  callableInfo(fn, throttled);
  Object.assign(throttled, {
    cancel,
    hasImmediateCapacity() { return !signal?.aborted && head === queue.length && limiter.wait(state, time()) === 0; },
    ref() { referenced = true; timer?.ref(); return throttled; },
    unref() { referenced = false; timer?.unref(); return throttled; }
  });
  Object.defineProperties(throttled, {
    pending: { get: () => queue.at(-1)?.promise ?? null },
    pendingCount: { get: () => queue.length - head },
    activeCount: { get: () => limiter.running(state) }
  });
  signal?.addEventListener('abort', () => cancel(signal.reason), { once: true });
  return throttled;
}
Object.assign(util, { debounce, throttle });


// Transfer capability belongs to the signal object, not its prototype.
// A transfer can be repeated. Each clone gets its own one-way notification
// channel and an independent signal, with no references across JS realms.
const transferSignals = new WeakSet();
function transferableAbortSignal(signal) {
  if (!(signal instanceof AbortSignal)) {
    throw coded(new TypeError('The "signal" argument must be an instance of AbortSignal. Received ' +
      received(signal)), 'ERR_INVALID_ARG_TYPE');
  }
  transferSignals.add(signal);
  return signal;
}
function transferableAbortController() {
  const controller = new AbortController();
  transferableAbortSignal(controller.signal);
  return controller;
}
R.isTransferableSignal = value => transferSignals.has(value);
R.prepareSignal = signal => {
  if (signal.aborted) {
    return { already: true, reason: signal.reason, port: undefined, commit() {}, rollback() {} };
  }
  const { port1, port2 } = new R.builtins.worker_threads.MessageChannel();
  port1.unref();
  port2.unref();
  function send() {
    try { port1.postMessage(signal.reason); }
    finally { port1.close(); }
  }
  return {
    already: false, reason: undefined, port: port2,
    commit() {
      // Cloning the rest of the object graph can invoke a guest getter
      // that aborts the signal before the channel has been transferred.
      if (signal.aborted) { send(); return; }
      signal.addEventListener('abort', send, { once: true });
      port1.once('close', () => signal.removeEventListener('abort', send));
    },
    rollback() {
      signal.removeEventListener('abort', send);
      port1.close();
      port2.close();
    }
  };
};
R.receiveSignal = ({ port, already, reason }) => {
  const controller = transferableAbortController();
  if (already) controller.abort(reason);
  else {
    port.once('message', reason => {
      try { controller.abort(reason); }
      finally { port.close(); }
    });
    port.unref();
  }
  return controller.signal;
};

function _errnoException(errno = undefined, syscall, original) {
  const code = systemError(errno, 0);
  const error = new Error(syscall + ' ' + code + (original ? ' ' + original : ''));
  Object.assign(error, { errno, code, syscall });
  Error.captureStackTrace(error, _errnoException);
  return error;
}
function _exceptionWithHostPort(errno = undefined, syscall, address, port, additional) {
  const endpoint = (address || '') + (port ? ':' + port : '');
  const error = _errnoException(errno, syscall, endpoint + (additional ? ' - Local (' + additional + ')' : ''));
  error.address = address;
  if (port) error.port = port;
  Error.captureStackTrace(error, _exceptionWithHostPort);
  return error;
}
Object.assign(util, { transferableAbortSignal, transferableAbortController, _errnoException, _exceptionWithHostPort });

// Only the loader's --expose-internals branch publishes these helpers.
// Do not hand out engine pointers or raw proxy targets.
const experimentalFeatures = new Set();
function emitExperimentalWarning(feature, prefix = '') {
  if (experimentalFeatures.has(feature)) return;
  experimentalFeatures.add(feature);
  process.emitWarning(prefix + feature + ' is an experimental feature and might change at any time',
    'ExperimentalWarning');
}
function sleep(msec) {
  if (typeof msec !== 'number') throw invalidType('msec', 'number', msec);
  if (!Number.isInteger(msec) || msec < 0 || msec > 0xffffffff) {
    const range = Number.isInteger(msec) ? '>= 0 && <= 4294967295' : 'an integer';
    throw coded(new RangeError(`The value of "msec" is out of range. It must be ${range}. Received ${msec}`),
      'ERR_OUT_OF_RANGE');
  }
  if (msec > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, msec);
}
Object.assign(R.internalUtil, { sleep, emitExperimentalWarning });

function previewEntries(value) {
  if (!H.previewEntries || types.isWeakMap(value) || types.isWeakSet(value))
    return R.unsupported('internalBinding(util).previewEntries');
  const data = H.previewEntries(value);
  if (data === undefined) return undefined;
  const [entries, pairs] = data;
  const values = pairs ? entries.flat(1) : entries;
  return arguments.length > 1 ? [values, pairs] : values;
}
function getOwnNonIndexProperties(value, filter = 0) {
  if (types.isProxy(value)) return R.unsupported('internalBinding(util).getOwnNonIndexProperties(Proxy)');
  const keys = types.isTypedArray(value) && H.viewKeys ?
    H.viewKeys(value, !(filter & 16), !!(filter & 2)) : Reflect.ownKeys(value);
  return keys.filter(key => {
    if (typeof key === 'string') {
      if (filter & 8 || String(key >>> 0) === key && (key >>> 0) < 0xffffffff) return false;
    } else if (filter & 16) return false;
    if (!(filter & 7)) return true;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    return (!(filter & 1) || desc.writable) && (!(filter & 2) || desc.enumerable) &&
      (!(filter & 4) || desc.configurable);
  });
}
// Only the immediate user call site matters. A dependency can invoke an
// application callback and vice versa. Avoid user stack formatting hooks.
R.isInsideNodeModules = function isInsideNodeModules() {
  const caller = collectFrames(isInsideNodeModules, 12).find(frame =>
    frame.scriptName && frame.scriptName !== 'node.mbt:bootstrap');
  return !!caller && /(?:^|[/\\])node_modules[/\\]/.test(caller.scriptName);
};
R.utilBinding = {
  previewEntries, markPromiseAsHandled, getOwnNonIndexProperties, parseEnv, sleep, getCallSites,
  constants: {
    kPending: 0, kFulfilled: 1, kRejected: 2,
    kExiting: 0, kExitCode: 1, kHasExitCode: 2,
    ALL_PROPERTIES: 0, ONLY_WRITABLE: 1, ONLY_ENUMERABLE: 2, ONLY_CONFIGURABLE: 4,
    SKIP_STRINGS: 8, SKIP_SYMBOLS: 16, kDisallowCloneAndTransfer: 0, kTransferable: 1, kCloneable: 2,
  },
  getPromiseDetails(value) {
    if (!types.isPromise(value)) return undefined;
    if (!H.promiseState || !H.promiseResult) return R.unsupported('internalBinding(util).getPromiseDetails');
    const state = H.promiseState(value);
    return state === 'pending' ? [0] : [state === 'rejected' ? 2 : 1, H.promiseResult(value)];
  },
  getConstructorName(value) {
    if (types.isProxy(value)) return R.unsupported('internalBinding(util).getConstructorName(Proxy)');
    return H.constructorName?.(value) || constructorOf(Object.getPrototypeOf(value))?.name || objectKind(value);
  },
  isInsideNodeModules: R.isInsideNodeModules,
  getProxyDetails(value) {
    if (types.isProxy(value)) return R.unsupported('internalBinding(util).getProxyDetails');
    return undefined;
  }
};
for (const name of ['isAnyArrayBuffer', 'isArrayBuffer', 'isArrayBufferView', 'isAsyncFunction',
                    'isDataView', 'isDate', 'isExternal', 'isMap', 'isMapIterator', 'isNativeError',
                    'isPromise', 'isRegExp', 'isSet', 'isSetIterator', 'isTypedArray', 'isUint8Array']) {
  R.utilBinding[name] = types[name];
}
for (const name of ['arrayBufferViewHasBuffer', 'constructSharedArrayBuffer', 'defineLazyProperties',
                    'getCallerLocation', 'getExternalValue', 'getSharedArrayBufferGrowable', 'guessHandleType']) {
  R.utilBinding[name] = () => R.unsupported('internalBinding(util).' + name);
}
for (const name of ['privateSymbols', 'shouldAbortOnUncaughtToggle']) {
  Object.defineProperty(R.utilBinding, name, {
    enumerable: true, get() { return R.unsupported('internalBinding(util).' + name); }
  });
}
