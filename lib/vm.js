// A context is a QuickJS realm in this runtime. It is not a security boundary.
// Keep realm handles private; the object passed by the caller retains identity.
const realms = new WeakMap();
const scripts = new WeakMap();
// Only cache entries originating in this runtime can retain a compiled
// program. A foreign byte stream is never deserialized as executable code.
const cachedPrograms = new WeakMap();
const recentPrograms = [];
const constants = Object.freeze({
  DONT_CONTEXTIFY: Symbol('vm_context_no_contextify'),
  USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol('vm_dynamic_import_main_context_default')
});
const noOptions = Object.freeze(Object.create(null));
function expect(value, name, type) {
  if (typeof value !== type || (type === 'object' && (!value || Array.isArray(value))))
    throw R.invalidArgType(name, type, value);
}
function instanceError(name, expected, value) {
  const what = name.includes('.') ? 'property' : 'argument';
  throw R.codedError(new TypeError(`The "${name}" ${what} must be an ${expected}. Received ${R.received(value)}`),
    'ERR_INVALID_ARG_TYPE');
}
function options(value = noOptions) {
  expect(value, 'options', 'object');
  return value;
}
function scriptOptions(value) {
  return typeof value === 'string' ? { filename: value } : value;
}
function integer(value, name, min, max) {
  expect(value, name, 'number');
  if (Number.isInteger(value) && min <= value && value <= max) return;
  const constraint = Number.isInteger(value) ? `>= ${min} && <= ${max}` : 'an integer';
  throw R.codedError(new RangeError(`The value of "${name}" is out of range. It must be ${constraint}. Received ${value}`),
    'ERR_OUT_OF_RANGE');
}
function validateCompile(filename, line, column, cached, produce) {
  expect(filename, 'options.filename', 'string');
  integer(line, 'options.lineOffset', -0x80000000, 0x7fffffff);
  integer(column, 'options.columnOffset', -0x80000000, 0x7fffffff);
  if (cached !== undefined && !ArrayBuffer.isView(cached))
    instanceError('options.cachedData', 'instance of Buffer, TypedArray, or DataView', cached);
  expect(produce, 'options.produceCachedData', 'boolean');
}
function runOptions(opts) {
  const timeout = opts.timeout;
  if (timeout !== undefined) integer(timeout, 'options.timeout', 1, 0xffffffff);
  const { displayErrors = true, breakOnSigint = false } = opts;
  expect(displayErrors, 'options.displayErrors', 'boolean');
  expect(breakOnSigint, 'options.breakOnSigint', 'boolean');
  if (breakOnSigint) R.unsupported('vm breakOnSigint');
  return { timeout: timeout ?? 0, displayErrors };
}
function generation(value, name) {
  if (value === undefined) return;
  expect(value, name, 'object');
  const { strings = true, wasm = true } = value;
  expect(strings, name + '.strings', 'boolean');
  expect(wasm, name + '.wasm', 'boolean');
  return { strings, wasm };
}
// Convenience functions have a distinct set of names for context options.
function newContextOptions(opts) {
  if (!opts) return noOptions;
  const { contextName: name, contextOrigin: origin, microtaskMode } = opts;
  if (name !== undefined) expect(name, 'options.contextName', 'string');
  if (origin !== undefined) expect(origin, 'options.contextOrigin', 'string');
  const codeGeneration = generation(opts.contextCodeGeneration, 'options.contextCodeGeneration');
  if (microtaskMode !== undefined) expect(microtaskMode, 'options.microtaskMode', 'string');
  return { name, origin, codeGeneration, microtaskMode };
}
// Zero is reserved for ordinary scripts, including the REPL. The other
// values travel with QuickJS bytecode so saved callbacks keep their policy.
const missing = 1, needsFlag = 2, mainLoader = 3;
function importPolicy(loader) {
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
function createContext(object = {}, config) {
  const direct = object === constants.DONT_CONTEXTIFY;
  if (!direct && isContext(object)) return object;
  const { name, origin, codeGeneration, microtaskMode, importModuleDynamically } = options(config);
  if (name !== undefined) expect(name, 'options.name', 'string');
  if (origin !== undefined) expect(origin, 'options.origin', 'string');
  const code = generation(codeGeneration, 'options.codeGeneration');
  if (microtaskMode !== undefined && microtaskMode !== 'afterEvaluate') {
    throw R.codedError(new TypeError("The property 'options.microtaskMode' must be one of: " +
      "'afterEvaluate', undefined. Received " + R.builtins.util.inspect(microtaskMode)), 'ERR_INVALID_ARG_VALUE');
  }
  const policy = importPolicy(importModuleDynamically);
  const block = code?.strings === false;
  const loader = R.vmImportDispatcher?.(importModuleDynamically, () => object);
  const realm = H.vmCreate(block, microtaskMode === 'afterEvaluate', policy, loader);
  realm.programs = new WeakMap();
  realm.recent = [];
  R.installVmStack?.(realm);
  R.installVmWasm?.(realm.global, code?.wasm !== false);
  for (const name of ['dispose', 'asyncDispose']) {
    if (!realm.global.Symbol[name]) Object.defineProperty(realm.global.Symbol, name, {value: Symbol[name]});
  }
  // QuickJS-specific errors are not Node global bindings.
  delete realm.global.InternalError;
  delete realm.global[Symbol.toStringTag];
  if (direct) object = realm.global;
  else {
    const tag = H.constructorName(object);
    if (tag && tag !== 'Object') {
      Object.defineProperty(realm.global, Symbol.toStringTag, {value:tag, configurable:true, writable:true});
    }
    realm.global = realm.contextify(object);
  }
  realms.set(object, realm);
  return object;
}
function isContext(object) {
  if (!object || typeof object !== 'object') throw R.invalidArgType('object', 'object', object);
  return realms.has(object);
}
function validateContext(context) {
  if (!isContext(context)) instanceError('contextifiedObject', 'vm.Context', context);
}
// Decorate only engine-captured stacks, lazily. A user-defined .stack
// property, a primitive throw or a hook returning non-text is left alone.
const diagnostics = new WeakMap();
function remember(error, script, location, parser) {
  if (error && typeof error === 'object' && !diagnostics.has(error))
    diagnostics.set(error, {script, location, parser});
}
R.vmDiagnostic = (error, frames) => {
  const detail = diagnostics.get(error);
  if (!detail) return;
  const {script, location, parser} = detail;
  const {code, filename, lineOffset, columnOffset} = script;
  const first = frames[0];
  if (!first || first.scriptName !== filename) return;
  const line = location?.line || first.lineNumber - (parser ? 0 : lineOffset);
  const column = location?.column || first.columnNumber - (!parser && line === 1 ? columnOffset : 0);
  // A compile error is reported before there is an executable frame.
  if (parser) frames.shift();
  const source = code.split(/\r\n?|\n|\u2028|\u2029/, line)[line - 1];
  if (source === undefined || column < 1 || column > source.length + 1) return;
  const indent = source.slice(0, column - 1).replace(/[^\t]/g, ' ');
  return filename + ':' + (line + lineOffset) + '\n' + source + '\n' + indent + '^\n\n';
};
// A private zero-argument call serializes the native QuickJS program.
function snapshot(program) {
  return program.bytes ??= Buffer.from(program.execute());
}
function exportCache(program) {
  const bytes = Buffer.from(snapshot(program));
  cachedPrograms.set(bytes, new WeakRef(program));
  return bytes;
}
function matches(value, program) {
  return snapshot(program).equals(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
}
function prepare(script, realm, cachedData) {
  const {source, filename, policy, lineOffset, columnOffset, body} = script;
  const compile = realm ? realm.compile : H.vmCompile;
  // A hit in the in-memory compilation cache takes precedence over
  // supplied data. Bound the number and size of retained sources, keep
  // contexts independent and exclude functions with extra scope chains.
  const recent = realm ? realm.recent : recentPrograms;
  const cacheable = !script.loader && body <= 1 && source.length + filename.length <= 32768;
  const sameOrigin = p => p.source === source && p.body === body && p.policy === policy && p.loader === script.loader &&
    p.filename === filename && p.lineOffset === lineOffset && p.columnOffset === columnOffset;
  if (cacheable) {
    const slot = recent.findIndex(sameOrigin);
    if (slot !== -1) {
      const [hit] = recent.splice(slot, 1);
      recent.unshift(hit);
      return hit;
    }
  }
  const previous = cachedPrograms.get(cachedData)?.deref();
  const ownData = previous && previous.source === source && previous.body === body &&
    matches(cachedData, previous);
  if (ownData && previous.compile === compile && sameOrigin(previous)) return previous;
  const execute = compile(source, filename, policy, lineOffset, columnOffset, body, script.loader);
  const program = {execute, compile, source, filename, policy, body, lineOffset, columnOffset, loader:script.loader};
  if (cachedData !== undefined) {
    // Recompile for a different filename or realm. Preserve the original
    // program's diagnostics even when both share the exported buffer.
    script.rejected = !ownData && !matches(cachedData, program);
    if (!script.rejected && !ownData) cachedPrograms.set(cachedData, new WeakRef(program));
  }
  if (cacheable) {
    if (recent.length === 32) recent.pop();
    recent.unshift(program);
  }
  return program;
}
function run(script, context, opts) {
  const {timeout, displayErrors} = runOptions(opts);
  const realm = realms.get(context);
  if (context !== undefined && !realm) instanceError('contextifiedObject', 'vm.Context', context);
  let program = script.program;
  if (realm) {
    program = realm.programs.get(script);
    if (!program) {
      program = prepare(script, realm);
      realm.programs.set(script, program);
    }
  }
  const site = displayErrors ? {__proto__:null, line:0, column:0} : undefined;
  try { return program.execute(timeout, site); }
  catch (error) {
    if (site) remember(error, script, site, false);
    throw error;
  }
}
R.replEval = (code, filename, context, compile, asynchronous, strict) => {
  const evaluate = context === undefined ? H.vmRepl : realms.get(context).repl;
  return evaluate(code, filename, compile, asynchronous, strict);
};
class Script {
  constructor(code, config) {
    const text = `${code}`;
    const {
      filename = 'evalmachine.<anonymous>', lineOffset = 0, columnOffset = 0,
      cachedData, produceCachedData = false, importModuleDynamically,
    } = options(scriptOptions(config));
    validateCompile(filename, lineOffset, columnOffset, cachedData, produceCachedData);
    const policy = importPolicy(importModuleDynamically);
    const script = {code:text, source:text, body:-1, filename, policy, lineOffset, columnOffset};
    script.loader = R.vmImportDispatcher?.(importModuleDynamically, () => this);
    try { script.program = prepare(script, undefined, cachedData); }
    catch (error) { remember(error, script, null, true); throw error; }
    if (cachedData !== undefined) this.cachedDataRejected = !!script.rejected;
    if (produceCachedData) {
      this.cachedData = exportCache(script.program);
      this.cachedDataProduced = true;
    }
    this.sourceURL = R.vmSourceURL?.(text);
    this.sourceMapURL = R.sourceMappingURL?.(text);
    scripts.set(this, script);
  }
  runInContext(context, config) {
    validateContext(context);
    return run(scripts.get(this), context, options(config));
  }
  runInNewContext(object, config) {
    const context = createContext(object, newContextOptions(config));
    if (typeof this.runInContext !== 'function') throw new TypeError('this.runInContext is not a function');
    return this.runInContext(context, config);
  }
  runInThisContext(config) {
    return run(scripts.get(this), undefined, options(config));
  }
  createCachedData() { return exportCache(scripts.get(this).program); }
}
function createScript(code, options) { return new Script(code, options); }
function runInThisContext(code, opts) {
  opts = scriptOptions(opts);
  return new Script(code, opts).runInThisContext(opts);
}
function runInNewContext(code, object, opts) {
  opts = scriptOptions(opts);
  const context = createContext(object, newContextOptions(opts));
  const settings = { ...opts };
  return new Script(code, settings).runInNewContext(context, settings);
}
function runInContext(code, context, opts) {
  validateContext(context);
  const settings = { ...scriptOptions(opts) };
  return new Script(code, settings).runInContext(context, settings);
}
function compileFunction(code, params = [], config) {
  expect(code, 'code', 'string');
  const opts = options(config);
  if (!Array.isArray(params)) instanceError('params', 'instance of Array', params);
  const names = [];
  for (let i = 0; i < params.length; i++) {
    const name = params[i];
    expect(name, 'params[' + i + ']', 'string');
    if (!/^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(name))
      throw new SyntaxError('Invalid function parameter');
    names.push(name);
  }
  const {
    filename = '', columnOffset = 0, lineOffset = 0, cachedData, produceCachedData = false,
    parsingContext: context, contextExtensions = [], importModuleDynamically,
  } = opts;
  validateCompile(filename, lineOffset, columnOffset, cachedData, produceCachedData);
  const realm = realms.get(context);
  if (context !== undefined && !realm) instanceError('options.parsingContext', 'instance of Context', context);
  if (!Array.isArray(contextExtensions)) instanceError('options.contextExtensions', 'instance of Array', contextExtensions);
  // Enter the supplied objects as live environments. The receiver in
  // the outer expression is private and cannot be shadowed by a key on an
  // earlier extension. The parser checks the boundary of the function body.
  const extensions = [];
  let prefix = '';
  for (let i = 0; i < contextExtensions.length; i++) {
    const item = contextExtensions[i];
    if (item === null) continue;
    expect(item, 'options.contextExtensions[' + i + ']', 'object');
    prefix += 'with (this[' + extensions.length + ']) ';
    extensions.push(item);
  }
  const policy = importPolicy(importModuleDynamically);
  const source = prefix + '(function (' + names.join(', ') + ') {\n' + code + '\n})';
  const script = {source, code, filename:filename || '<anonymous>', policy, lineOffset, columnOffset,
                  body:prefix.length + 1};
  script.loader = R.vmImportDispatcher?.(importModuleDynamically, () => fn);
  const program = prepare(script, realm, cachedData);
  const fn = program.execute(extensions);
  if (produceCachedData) {
    fn.cachedDataProduced = true;
    fn.cachedData = exportCache(program);
  }
  if (cachedData !== undefined) fn.cachedDataRejected = !!script.rejected;
  return fn;
}
R.installVmModules = () => R.defineVmModules({ realms, expect, options, integer, instanceError, runOptions });
R.builtins.vm = {createContext, isContext, createScript, Script, runInContext,
  runInNewContext, runInThisContext, compileFunction, constants};
