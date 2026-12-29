// A context is a QuickJS realm in this runtime. It is not a security boundary.
// Keep realm handles private; the object passed by the caller retains identity.
const realms = new WeakMap();
const scripts = new WeakMap();
const MainFunction = Function;
const constants = Object.freeze({
  DONT_CONTEXTIFY: Symbol('vm_context_no_contextify'),
  USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol('vm_dynamic_import_main_context_default')
});
function invalid(name) {
  throw Object.assign(new TypeError('Invalid ' + name), {code:'ERR_INVALID_ARG_TYPE'});
}
function options(value) {
  if (typeof value === 'string') return {filename:value};
  if (value != null && typeof value !== 'object') invalid('options');
  return value || {};
}
function checkOptions(opts) {
  if (opts.breakOnSigint) R.unsupported('vm breakOnSigint');
  if (opts.microtaskMode) R.unsupported('vm microtaskMode');
  if (opts.timeout === undefined) return 0;
  if (typeof opts.timeout !== 'number') invalid('options.timeout');
  if (!Number.isInteger(opts.timeout) || opts.timeout < 1 || opts.timeout > 0xffffffff)
    throw Object.assign(new RangeError('Invalid timeout'), {code:'ERR_OUT_OF_RANGE'});
  return opts.timeout;
}
// Zero is reserved for ordinary scripts, including the REPL. The other
// values travel with QuickJS bytecode so saved callbacks keep their policy.
const missing = 1, needsFlag = 2, mainLoader = 3;
function importPolicy(opts) {
  const loader = opts.importModuleDynamically;
  if (loader === undefined) return missing;
  if (loader === constants.USE_MAIN_CONTEXT_DEFAULT_LOADER) return mainLoader;
  if (typeof loader === 'function') return needsFlag;
  throw R.invalidArgType('options.importModuleDynamically', 'function', loader);
}
R.vmBeforeImport = policy => {
  if (policy === mainLoader) {
    R.internalUtil.emitExperimentalWarning('vm.USE_MAIN_CONTEXT_DEFAULT_LOADER');
    return;
  }
  if (policy === needsFlag)
    throw R.codedError(new TypeError('A dynamic import callback was invoked without --experimental-vm-modules'),
                       'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG');
  throw R.codedError(new TypeError('A dynamic import callback was not specified.'),
                     'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING');
};
function update(target, source, records, tracked) {
  const present = new Set(Reflect.ownKeys(source));
  for (const key of [...tracked]) {
    if (!present.has(key) && Reflect.deleteProperty(target, key)) tracked.delete(key);
  }
  for (const key of present) {
    if (records?.has(key) && !tracked.has(key)) continue;
    const desc = Object.getOwnPropertyDescriptor(source, key);
    if (!desc) continue;
    if (!records && 'value' in desc && desc.value === source) desc.value = target;
    if (records) desc.configurable = true;
    const current = Object.getOwnPropertyDescriptor(target, key);
    if (records && desc.value === source && current?.value === target) continue;
    if (current?.configurable === false) {
      if (current.writable && 'value' in desc) Reflect.set(target, key, desc.value);
    } else {
      Reflect.defineProperty(target, key, desc);
    }
    tracked.add(key);
  }
}
function createContext(object = {}, config) {
  const opts = options(config);
  if (importPolicy(opts) === mainLoader) R.unsupported('vm.Context importModuleDynamically');
  return createRealm(object, opts);
}
function createRealm(object = {}, opts) {
  checkOptions(opts);
  const direct = object === constants.DONT_CONTEXTIFY;
  if (!direct && (!object || typeof object !== 'object')) invalid('object');
  if (realms.has(object)) return object;
  const block = opts.codeGeneration?.strings === false || opts.contextCodeGeneration?.strings === false;
  const realm = H.vmCreate(block);
  realm.Function = realm.global.Function;
  for (const name of ['dispose', 'asyncDispose']) {
    if (!realm.global.Symbol[name]) Object.defineProperty(realm.global.Symbol, name, {value: Symbol[name]});
  }
  if (direct) object = realm.global;
  realm.builtins = new Set(Reflect.ownKeys(realm.global));
  realm.tracked = new Set();
  if (!direct) update(realm.global, object, null, realm.tracked);
  realms.set(object, realm);
  return object;
}
function isContext(object) {
  if (!object || typeof object !== 'object') invalid('object');
  return realms.has(object);
}
function run(code, filename, context, opts, policy, compile = false, asynchronous = false,
             strict = false, repl = false) {
  const timeout = checkOptions(opts);
  if (context === undefined) return H.vmEval(code, filename, timeout, compile, asynchronous, strict, repl, policy);
  const realm = realms.get(context);
  if (!realm) throw Object.assign(new TypeError('The object must be a vm.Context'),
                                   {code:'ERR_INVALID_ARG_TYPE'});
  if (policy === mainLoader) R.unsupported('vm.Context importModuleDynamically');
  if (context === realm.global) return realm.run(code, filename, timeout, compile, asynchronous, strict, repl, policy);
  update(realm.global, context, null, realm.tracked);
  try { return realm.run(code, filename, timeout, compile, asynchronous, strict, repl, policy); }
  finally { update(context, realm.global, realm.builtins, realm.tracked); }
}
R.replEval = (code, filename, context, compile, asynchronous, strict) =>
  run(code, filename, context, {}, 0, compile, asynchronous, strict, true);
class Script {
  constructor(code, config) {
    const opts = options(config);
    checkOptions(opts);
    if (opts.cachedData || opts.produceCachedData) R.unsupported('vm.Script cachedData');
    const text = String(code);
    const filename = opts.filename ?? 'evalmachine.<anonymous>';
    if (typeof filename !== 'string') invalid('options.filename');
    const policy = importPolicy(opts);
    H.vmEval(text, filename, 0, true);
    this.sourceMapURL = R.sourceMappingURL?.(text);
    scripts.set(this, {code:text, filename, policy});
  }
  runInContext(context, config) {
    if (!context) invalid('contextifiedObject');
    const {code, filename, policy} = scripts.get(this);
    return run(code, filename, context, options(config), policy);
  }
  runInNewContext(object, config) {
    const opts = options(config);
    return this.runInContext(createRealm(object, opts), opts);
  }
  runInThisContext(config) {
    const {code, filename, policy} = scripts.get(this);
    return run(code, filename, undefined, options(config), policy);
  }
  createCachedData() { R.unsupported('vm.Script.createCachedData'); }
}
function createScript(code, options) { return new Script(code, options); }
function runInThisContext(code, opts) { return new Script(code, opts).runInThisContext(opts); }
function runInNewContext(code, object, opts) { return new Script(code, opts).runInNewContext(object, opts); }
function runInContext(code, context, opts) { return new Script(code, opts).runInContext(context, opts); }
function compileFunction(code, params = [], config) {
  if (typeof code !== 'string') invalid('code');
  if (!Array.isArray(params) || params.some(p => typeof p !== 'string')) invalid('params');
  const opts = options(config);
  checkOptions(opts);
  if (opts.contextExtensions?.length) R.unsupported('vm.compileFunction contextExtensions');
  if (opts.cachedData || opts.produceCachedData) R.unsupported('vm.compileFunction cachedData');
  const filename = opts.filename;
  if (filename !== undefined && typeof filename !== 'string') invalid('options.filename');
  const policy = importPolicy(opts);
  const context = opts.parsingContext;
  const realm = realms.get(context);
  if (context !== undefined && !realm) invalid('options.parsingContext');
  if (realm && policy === mainLoader) R.unsupported('vm.Context importModuleDynamically');
  const ctor = realm ? realm.Function : MainFunction;
  const fn = ctor(...params, code);
  H.vmConfigureFunction(fn, policy, filename);
  Object.defineProperty(fn, 'name', {value:'', configurable:true});
  return fn;
}
R.builtins.vm = {createContext, isContext, createScript, Script, runInContext,
  runInNewContext, runInThisContext, compileFunction, constants};
