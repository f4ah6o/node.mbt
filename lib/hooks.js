// Leave function values in their JS realm. The MoonBit registry snapshots
// independent resolution and loading chains for each call.
const {add, remove, chain} = R.hookBook;
const entries = new Map(), identity = Symbol('ModuleHooks'), defaultLoad = Symbol('DefaultLoad');
const extras = [];
let addons = true;
function invalid(name, type) {
  throw Object.assign(new TypeError('The "' + name + '" argument must be ' + type + '.'),
                      {code:'ERR_INVALID_ARG_TYPE'});
}
function rejected(name, key, expected, actual) {
  throw Object.assign(new TypeError('Expected ' + expected + ' to be returned for the "' + key +
                                    '" from the "' + name + '" hook' +
                                    (R.received ? ' but got ' + R.received(actual) : '') + '.'),
                      {code:'ERR_INVALID_RETURN_PROPERTY_VALUE'});
}
class ModuleHooks {
  constructor(resolve, load) {
    this.resolve = resolve;
    this.load = load;
    const mask = (resolve ? 1 : 0) | (load ? 2 : 0);
    const id = add(mask);
    Object.defineProperty(this, identity, {value:id});
    if (mask) entries.set(id, this);
    Object.freeze(this);
  }
  deregister() {
    if (entries.get(this[identity]) !== this) return;
    entries.delete(this[identity]);
    remove(this[identity]);
  }
}
Object.defineProperty(ModuleHooks.prototype, Symbol.dispose, {
  value:ModuleHooks.prototype.deregister, writable:true, configurable:true
});
function registerHooks(hooks) {
  const {resolve, load} = hooks;
  if (resolve !== undefined && typeof resolve !== 'function') invalid('hooks.resolve', 'a function');
  if (load !== undefined && typeof load !== 'function') invalid('hooks.load', 'a function');
  return new ModuleHooks(resolve, load);
}
function conditions(esm) {
  const optional = addons ? ['node-addons'] : [];
  const sync = R.requireModule === false ? [] : ['module-sync'];
  return esm ? ['node', 'import', ...sync, ...optional, ...extras] :
               ['require', 'node', ...optional, ...extras, ...sync];
}
function sourceBuffer(source) {
  return source instanceof ArrayBuffer || ArrayBuffer.isView(source) ||
         typeof SharedArrayBuffer === 'function' && source instanceof SharedArrayBuffer;
}
function viewBytes(source) {
  return ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source);
}
function snapshotSource(source) {
  if (sourceBuffer(source)) return {kind:'buffer', bytes:viewBytes(source).slice()};
  return {kind:'value', value:source};
}
function sameSource(snapshot, source) {
  if (snapshot.kind === 'buffer') {
    if (!sourceBuffer(source)) return false;
    const current = viewBytes(source);
    if (current.byteLength !== snapshot.bytes.byteLength) return false;
    for (let i = 0; i < current.byteLength; i++) {
      if (current[i] !== snapshot.bytes[i]) return false;
    }
    return true;
  }
  return !sourceBuffer(source) && source === snapshot.value;
}
function validate(name, key, result) {
  if (name === 'resolve') {
    const {url, format, importAttributes} = result;
    if (typeof url !== 'string') rejected(name, 'url', 'a URL string', url);
    if (format && typeof format !== 'string') rejected(name, 'format', 'a string', format);
    if (importAttributes && typeof importAttributes !== 'object')
      rejected(name, 'importAttributes', 'an object', importAttributes);
    return {__proto__:null, url, format, importAttributes};
  }
  const {source, format} = result;
  const deferredCJS = R.asyncLoader?.active && key.startsWith('file:') &&
                      source == null && format === 'commonjs';
  if (!deferredCJS && !key.startsWith('node:') && typeof source !== 'string' &&
      !sourceBuffer(source) && format !== 'addon')
    rejected(name, 'source', 'a string, an ArrayBuffer, or a TypedArray', source);
  if (format !== undefined && typeof format !== 'string')
    rejected(name, 'format', 'a string', format);
  return result;
}

function run(name, value, context, fallback) {
  const list = Array.from(chain(name === 'resolve' ? 1 : 2), id => entries.get(id)[name]);
  const trackDefaultLoad = name === 'load' && Boolean(R.compatDsh) && list.length > 0;
  let fallbackSnap;
  let fallbackCount = 0;
  // next() can be called without a context, or with only changed fields.
  function dispatch(index, key, changes) {
    if (changes && changes !== context) Object.assign(context, changes);
    let delegated = false;
    const next = (key, more) => { delegated = true; return dispatch(index - 1, key, more); };
    const invoke = list[index];
    const result = invoke ? invoke(key, context, next) : fallback(key, context);
    if (!invoke && trackDefaultLoad) {
      fallbackCount++;
      fallbackSnap = {
        key,
        format: result?.format,
        responseURL: result?.responseURL,
        source: snapshotSource(result?.source),
      };
    }
    if (invoke && !delegated && !result.shortCircuit) rejected(name, 'shortCircuit', 'true', result.shortCircuit);
    // A resolve-only registration does not put the default loader through
    // the load-hook contract (in particular, a data URL can lack a format).
    if (name === 'load' && list.length === 0) return result;
    return validate(name, key, result);
  }
  const result = dispatch(list.length - 1, value);
  const isDefaultLoad = name === 'load' && Boolean(R.compatDsh) && (
    list.length === 0 || (
      fallbackCount === 1 && fallbackSnap !== undefined &&
      fallbackSnap.key === value &&
      result.format === fallbackSnap.format &&
      result.responseURL === fallbackSnap.responseURL &&
      sameSource(fallbackSnap.source, result.source)
    )
  );
  if (name === 'load' && sourceBuffer(result.source) &&
      [undefined, 'module', 'commonjs', 'json', 'text', 'typescript', 'module-typescript',
       'commonjs-typescript'].includes(result.format)) {
    return isDefaultLoad
      ? {...result, source:new TextDecoder().decode(result.source), [defaultLoad]:true}
      : {...result, source:new TextDecoder().decode(result.source)};
  }
  return isDefaultLoad ? {...result, [defaultLoad]:true} : result;
}
R.loaderHooks = {
  registerHooks,
  sourceBuffer,
  defaultLoad,
  get active() { return entries.size !== 0; },
  condition(name) { extras.push(name); },
  setAddons(value) { addons = value; },
  conditions,
  resolve(specifier, parentURL, importAttributes, esm, fallback) {
    return run('resolve', specifier, {parentURL, importAttributes, conditions:conditions(esm)}, fallback);
  },
  load(url, format, importAttributes, esm, fallback) {
    return run('load', url, {format, importAttributes, conditions:conditions(esm)}, fallback);
  },
};
