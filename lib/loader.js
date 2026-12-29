// Only CommonJS modules are wrapped. ECMAScript modules go to the engine's
// module compiler, which maintains live bindings and a distinct module map.
const { path } = R.builtins;
const own = (object, name) => Object.prototype.hasOwnProperty.call(object, name);
const cache = Object.create(null);
const hooks = R.loaderHooks;
const asyncLoader = R.asyncLoader;
const hasESMHooks = () => hooks.active || asyncLoader?.active;
const hookCache = new WeakMap();
const parentOrigins = new WeakMap();
const sourceOverrides = new Map();
const moduleHints = new Map();
class ResolveCache extends Map {
  get(key, parent) {
    const entry = super.get(parent);
    return entry ? entry.get(key) : undefined;
  }
  set(key, parent, value) {
    let entry = super.get(parent);
    if (!entry) {
      entry = new Map();
      super.set(parent, entry);
    }
    entry.set(key, value);
    return this;
  }
}
const resolutionCache = new ResolveCache();
const compatInternals = new Map();
R.compatDsh = false;
R.compatTraceFile = null;
R.compatTrace = entry => {
  if (!R.compatTraceFile) return;
  try {
    R.builtins.fs.appendFileSync(R.compatTraceFile, JSON.stringify(entry) + '\n');
  } catch {}
};
const loadedBuiltins = new Set();
process.moduleLoadList = [];
function useBuiltin(name) {
  const id = name.replace(/^node:/, '');
  const result = R.builtins[id];
  if (result === undefined && !own(R.builtins, id))
    throw error('ERR_UNKNOWN_BUILTIN_MODULE', 'No such built-in module: node:' + id);
  if (!loadedBuiltins.has(id)) {
    loadedBuiltins.add(id);
    process.moduleLoadList.push('NativeModule ' + id);
  }
  return result;
}
const extensions = Object.create(null);
let main;

function error(code, message, Ctor = Error) {
  const instance = new Ctor(message);
  return R.codedError ? R.codedError(instance, code) : Object.assign(instance, {code});
}
function validID(id) {
  if (typeof id !== 'string') throw R.invalidArgType('id', 'string', id);
  if (!id) throw error('ERR_INVALID_ARG_VALUE',
    "The argument 'id' must be a non-empty string. Received ''", TypeError);
}
const prefixed = new Set(['test', 'test/reporters', 'sqlite', 'sea', 'vfs']);
function builtin(id) {
  return typeof id === 'string' && !prefixed.has(id) &&
    own(R.builtins, id.startsWith('node:') ? id.slice(5) : id);
}
process.getBuiltinModule = function(id) {
  if (typeof id !== 'string') throw R.invalidArgType('id', 'string', id);
  if (builtin(id)) return useBuiltin(id);
};
function resolve(id, parent, esm = false, meta = false, conditions,
                 { paths, parentMod, isMain = false } = { __proto__: null }) {
  validID(id);
  if (builtin(id)) return esm ? 'node:' + id.replace(/^node:/, '') : id;
  if (id.startsWith('node:'))
    throw error('ERR_UNKNOWN_BUILTIN_MODULE', 'No such built-in module: ' + id);
  try {
    let condList;
    if (conditions !== undefined) {
      if (Array.isArray(conditions)) condList = conditions.filter(v => typeof v === 'string');
      else if (conditions instanceof Set) condList = Array.from(conditions).filter(v => typeof v === 'string');
      else throw error('ERR_INVALID_ARG_VALUE', "The argument 'conditions' must be an array", TypeError);
    }
    if (paths !== undefined) {
      const relative = /^\.{1,2}(?:\/|$)/.test(id);
      if (!esm && !meta && !R.compatDsh && (relative || id.startsWith('/'))) {
        // Self-resolution consults the importer's package before a path
        // lookup. A mounted provider can observe this even for ./file.
        if (parentMod?.filename && ownedLayer(parent)) nearestPackage(parent);
        const dir = relative ? path.dirname(parent) : '';
        const key = id + '\0' + dir;
        const cached = Module._pathCache[key];
        if (cached) return cached;
        if (relative && ownedLayer(dir) && !path.normalize(id).startsWith('..') &&
            R.cjsKind(dir) !== 2)
          throw error('MODULE_NOT_FOUND', "Cannot find module '" + id + "'");
        const result = R.resolveWithPaths(id, parent, esm, meta, condList, paths, isMain);
        if (result) Module._pathCache[key] = result;
        return result;
      }
      return R.resolveWithPaths(id, parent, esm, meta, condList, paths, isMain);
    }
    if (condList === undefined) return R.resolve(id, parent, esm, meta, isMain);
    return R.resolveScoped(id, parent, esm, meta, condList, isMain);
  } catch (err) {
    if (err.code?.startsWith('ERR_')) R.codedError?.(err, err.code);
    if (err.code === 'MODULE_NOT_FOUND' && err.path === undefined)
      addRequireStack(err, parentMod || cache[parent]);
    if (err.code === 'ERR_INVALID_PACKAGE_CONFIG' && !err.message.endsWith('.')) {
      if (esm && !id.startsWith('/') && !id.startsWith('.') && !id.startsWith('#'))
        err.message += ' while importing "' + id + '" from ' + parent;
      err.message += '.';
    }
    if (typeof err.url === 'string' && err.url.startsWith('/'))
      err.url = pathToFileURL(err.url).href;
    throw err;
  }
}
function addRequireStack(err, parent) {
  const stack = [];
  const seen = new Set();
  for (let m = parent; m && !seen.has(m); m = moduleParents.has(m) ? moduleParents.get(m) : m.parent) {
    seen.add(m);
    const origin = m.id === 'internal/preload' ? m.id : m.filename;
    if (origin && !stack.includes(origin)) stack.push(origin);
  }
  err.requireStack = stack;
  if (stack.length) err.message += '\nRequire stack:\n- ' + stack.join('\n- ');
  return err;
}
function searchPaths(from) {
  const paths = [];
  const root = R.resolutionRoot?.(from);
  for (let p = path.resolve(from); ; p = path.dirname(p)) {
    if (path.basename(p) !== 'node_modules') paths.push(path.join(p, 'node_modules'));
    if (p === root || p === '/') break;
  }
  return paths;
}
const requireContext = { Module, hooks, resolveCJS, prefixed, defineField, extensions, cache };
function makeRequire(parent) {
  return R.makeRequireFor(parent, main, requireContext);
}
function defineField(object, key, value) {
  Object.defineProperty(object, key, {value, configurable:true, writable:true, enumerable:true});
}
const moduleParents = new WeakMap();
let warnedParent = false;
function warnParent() {
  if (!R.pendingDeprecation || warnedParent) return;
  warnedParent = true;
  process.emitWarning('module.parent is deprecated due to accuracy issues. Please use ' +
    'require.main to find program entry point instead.', 'DeprecationWarning', 'DEP0144');
}
function Module(id = '', parent) {
  this.id = id;
  this.path = path.dirname(id);
  defineField(this, 'exports', {});
  this.filename = id;
  this.loaded = false;
  this.children = [];
  moduleParents.set(this, parent);
  this.paths = Module._nodeModulePaths(this.path);
  if (parent) parent.children.push(this);
}
Object.defineProperty(Module.prototype, 'parent', {
  get: function deprecated() { warnParent(); return moduleParents.get(this); },
  set: function deprecated(value) { warnParent(); moduleParents.set(this, value); },
});
// Keep the resolver's host access separate from public fs wrappers. A
// reserved but unowned name must never fall through to the host filesystem.
function mountFor(file) {
  return R.virtualRoute?.(file);
}
function ownedLayer(file) {
  const hit = mountFor(file);
  return hit?.volume && !hit.reserved ? hit.volume : undefined;
}
R.resolutionRoot = file => {
  const hit = mountFor(file);
  if (hit) return hit.volume?.mountPoint ?? R.builtins.vfs?.vfsBase();
};
function moduleKind(file) {
  const hit = mountFor(file);
  if (!hit) return H.kind(file);
  if (hit.reserved || !hit.volume) return 0;
  try {
    const stats = hit.volume.statSync(file);
    return stats.isDirectory() ? 2 : 1;
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ELOOP') return 0;
    throw err;
  }
}
function virtualOperation(hit, file, op, ...args) {
  if (!hit.volume || hit.reserved || (op === 'realpathSync' && !hit.volume.existsSync(file))) {
    // The virtual router represents an entirely detached hierarchy as
    // ENOTDIR. With other volumes still mounted, this name is unowned.
    if (!hit.volume) return R.builtins.fs[op](file, ...args);
    const syscall = op === 'readFileSync' ? 'open' : 'realpath';
    const err = new Error("ENOENT: no such file or directory, " + syscall + " '" + file + "'");
    throw Object.assign(err, {code:'ENOENT',errno:-2,syscall,path:file});
  }
  return hit.volume[op](file, ...args);
}
function moduleReadFile(file, options) {
  const hit = mountFor(file);
  if (hit) return virtualOperation(hit, file, 'readFileSync', options);
  return R.builtins.fs.readFileSync(file, options);
}
R.moduleKind = moduleKind;
R.moduleRealpath = file => {
  const hit = mountFor(file);
  if (hit) return virtualOperation(hit, file, 'realpathSync');
  if (R.moduleStat) return R.builtins.fs.realpathSync(file);
  return H.realpath(file);
};
const nativeText = R.readText;
R.readText = file => {
  if (R.moduleStat && file !== '-') return moduleReadFile(file, 'utf8');
  const hit = mountFor(file);
  return hit ? virtualOperation(hit, file, 'readFileSync', 'utf8') : nativeText(file);
};
// The ESM and package readers request bytes from virtual providers.
// In contrast the CommonJS source reader passes an explicit encoding.
function readModuleText(file) {
  const hit = mountFor(file);
  if (!hit) return R.readText(file);
  const data = virtualOperation(hit, file, 'readFileSync');
  return typeof data === 'string' ? data : Buffer.from(data).toString();
}
// The resolver has already located a manifest. A read error must not
// let package resolution continue past its exports or module type.
R.readPackageText = file => {
  try { return readModuleText(file); }
  catch (cause) {
    if (typeof cause.errno !== 'number' || cause.errno >= 0) throw cause;
    const message = R.builtins.util.getSystemErrorMessage(cause.errno);
    throw error('ERR_INVALID_PACKAGE_CONFIG', 'Cannot read package config ' + file + ': ' + message + '.');
  }
};
// Only successful CommonJS stat probes are reused while executing a
// top-level wrapper. Manifest reads and ESM lookups have separate rules.
let requireDepth = 0;
let statCache;
function cachedKind(filename) {
  const known = statCache?.get(filename);
  if (known !== undefined) return known;
  const kind = moduleKind(filename);
  if (kind) statCache?.set(filename, kind);
  return kind;
}
R.cjsKind = file => R.moduleStat ? R.moduleStat(file) : cachedKind(file);
function stat(filename) {
  const kind = cachedKind(filename);
  if (kind === 2) return 1;
  if (kind === 1) return 0;
  if (mountFor(filename)) return -2;
  try {
    const info = R.builtins.fs.statSync(filename);
    return info.isDirectory() ? 1 : 0;
  } catch (err) { return err.errno ?? -2; }
}
let moduleStat = stat;
Object.defineProperty(Module, '_stat', {
  configurable: true,
  get() { return moduleStat; },
  set(value) {
    R.internalUtil.emitExperimentalWarning('Module._stat');
    moduleStat = value;
    R.moduleStat = value === stat ? undefined : file => {
      const result = moduleStat(file);
      return result < 0 ? 0 : result === 1 ? 2 : 1;
    };
  },
});
Module.Module = Module;
Module._cache = cache;
Module._pathCache = Object.create(null);
Module._extensions = extensions;
R.extensionNames = () => Object.keys(Module._extensions);
Module._nodeModulePaths = searchPaths;
let globalPaths = [];
Module._initPaths = function() {
  const { NODE_PATH, HOME } = process.env;
  const paths = NODE_PATH ? NODE_PATH.split(path.delimiter).filter(Boolean) : [];
  if (HOME) paths.push(path.resolve(HOME, '.node_modules'), path.resolve(HOME, '.node_libraries'));
  paths.push(path.resolve(path.dirname(process.execPath), '..', 'lib', 'node'));
  globalPaths = paths;
  // Mutating the published array does not change the internal search path.
  Module.globalPaths = paths.slice();
};
function lookupName(id) {
  if (id == null) throw new TypeError('String.prototype.startsWith called on null or undefined');
  if (typeof id === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
  return `${id}`;
}
Module._resolveLookupPaths = function(id, parent) {
  id = lookupName(id);
  if (builtin(id)) return null;
  if (/^\.{1,2}(?:\/|$)/.test(id))
    return [parent?.id && parent.filename ? path.dirname(parent.filename) : '.'];
  return Array.isArray(parent?.paths) ? parent.paths.concat(globalPaths) : globalPaths.slice();
};
let runFile;
Module.runMain = function executeUserEntryPoint(entry = process.argv[1]) {
  runFile(entry);
};
Module.isBuiltin = ({ isBuiltin(id) { return builtin(id); } }).isBuiltin;
const builtinNamespaces = new Map();
function builtinTable(name) {
  const value = useBuiltin(name);
  // --expose-internals makes private modules importable, but does not
  // turn their properties into named public builtin exports.
  if (name.startsWith('node:internal/') || name.startsWith('internal/')) return { default: value };
  const result = builtinExports(value);
  if (name.startsWith('node:') && value !== null &&
      (typeof value === 'object' || typeof value === 'function'))
    builtinNamespaces.set(name, value);
  return result;
}
if (H.syncExports) Module.syncBuiltinESMExports = function syncBuiltinESMExports() {
  for (const [name, value] of builtinNamespaces) H.syncExports(name, value);
};
Module.registerHooks = hooks.registerHooks;
if (asyncLoader) Module.register = asyncLoader.register;
Object.assign(Module, R.sourceMapAPI);
if (R.typeScript.strip) Module.stripTypeScriptTypes = R.typeScript.strip;
Object.defineProperty(Module, 'builtinModules', { enumerable: true, get: () => Object.keys(R.builtins).map(id => prefixed.has(id) ? 'node:' + id : id).sort() });
Module._resolveFilename = function(id, parent, isMain, options, conditions = undefined) {
  if (typeof id !== 'string') {
    lookupName(id);
    throw R.invalidArgType('path', 'string', id);
  }
  if (!id || id.includes('\0') || (id.startsWith('node:') && !builtin(id))) {
    const err = new Error("Cannot find module '" + id + "'");
    err.code = 'MODULE_NOT_FOUND';
    throw addRequireStack(err, parent);
  }
  // The importer (not an optional search directory) determines which
  // dependency table applies. A mapped lookup has no global fallback.
  if (R.packageMapPath && !builtin(id) && !/^(?:#|\/|\.{1,2}(?:\/|$))/.test(id)) {
    const from = parent?.id === 'internal/preload' ? path.resolve('.') + '/' : parent?.filename;
    if (from) return resolve(id, from, false, false, conditions ?? options?.conditions,
                             { parentMod: parent, isMain }) || false;
  }
  if (options?.paths !== undefined && !Array.isArray(options.paths))
    throw error('ERR_INVALID_ARG_VALUE', 'options.paths must be an array', TypeError);
  const effConditions = conditions !== undefined ? conditions : options?.conditions;
  if (Array.isArray(options?.paths) && !builtin(id)) {
    let failure;
    for (const dir of options.paths) {
      try {
        // options.paths contains starting directories. Do not introduce
        // another node_modules component below an existing one.
        return resolve(id, path.resolve(dir, '__resolve__.js'), false, false, effConditions,
                       { paths: searchPaths(dir).concat(globalPaths), parentMod: parent, isMain });
      }
      catch (e) { failure = e; }
    }
    if (failure) throw failure;
    return resolve(id, parent?.filename || path.resolve('_'), false, false, effConditions,
                   { paths: [], parentMod: parent, isMain });
  }
  const parentPaths = Array.isArray(parent?.paths) ? parent.paths.concat(globalPaths) :
    searchPaths(path.dirname(parent?.filename || path.resolve('_'))).concat(globalPaths);
  return resolve(id, parent?.filename || path.resolve('_'), false, false, effConditions,
                 { paths: parentPaths, parentMod: parent, isMain });
};
function asURL(file) {
  if (!file) return file;
  if (builtin(file)) return 'node:' + file.replace(/^node:/, '');
  return file.startsWith('/') ? pathToFileURL(file).href : file;
}
function fromURL(url) {
  if (url.startsWith('node:')) return url.slice(5);
  if (url.startsWith('file:')) return filenameOf(new URL(url));
  return url;
}
function resolveCJS(id, parent, opts, isMain = false, resolveOnly = false) {
  validID(id);
  const parentURL = isMain ? undefined : parentOrigins.get(parent) ?? asURL(parent?.filename);
  const result = hooks.resolve(id, parentURL, undefined, false, (key, ctx) => {
    const from = ctx.parentURL && ctx.parentURL !== parentURL ?
      {filename:fromURL(ctx.parentURL)} : parent;
    const file = Module._resolveFilename(key, from, isMain, opts, ctx.conditions).toString();
    return {url:asURL(file), format:!resolveOnly && file.startsWith('node:') ? 'builtin' : undefined};
  });
  return {id, file:fromURL(result.url), url:result.url, format:result.format,
          importAttributes:result.importAttributes};
}
Module.createRequire = function createRequire(filename) {
  let origin;
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) {
    const input = filename;
    try {
      if (typeof input !== 'string' && !(input instanceof URL)) throw new TypeError();
      filename = R.builtins.url.fileURLToPath(input);
      origin = new URL(input).href;
    } catch {
      let description = R.builtins.util.inspect(input);
      if (description.length > 128) description = description.slice(0, 128) + '...';
      throw error('ERR_INVALID_ARG_VALUE',
        "The argument 'filename' must be a file URL object, file URL string, or absolute path string. Received " +
        description, TypeError);
    }
  }
  const parent = new Module(filename.endsWith('/') ? filename + 'index.js' : filename);
  if (origin) parentOrigins.set(parent, origin);
  return makeRequire(parent);
};
const requireTrace = R.builtins.diagnostics_channel?.tracingChannel('module.require');
const importTrace = R.builtins.diagnostics_channel?.tracingChannel('module.import');
Module.prototype.require = function(id) {
  validID(id);
  requireDepth++;
  try {
    if (!requireTrace?.hasSubscribers) return Module._load(id, this);
    return requireTrace.traceSync(Module._load, { parentFilename: this.filename, id }, Module, id, this);
  } finally {
    requireDepth--;
  }
};
Module.wrapper = ['(function (exports, require, module, __filename, __dirname) { ', '\n});'];
Module.wrap = source => Module.wrapper[0] + source + Module.wrapper[1];
function strip(source) { return source.replace(/^\uFEFF/, '').replace(/^#![^\r\n]*/, ''); }
// CommonJS parsing is synchronous. Notify listeners before handing the
// parse failure back to require(); the warning printer controls filtering.
function commonJSDiagnostic(err, source, filename) {
  let message;
  if (err.message === 'unsupported keyword: export') message = "Unexpected token 'export'";
  else if (err.message === 'import.meta only valid in module code')
    message = "Cannot use 'import.meta' outside a module";
  else if (err.message === "expecting '('" && /^\s*import\s*['"\w{*]/m.test(source))
    message = 'Cannot use import statement outside a module';
  else if (err.message === "expecting ';'" && /^\s*await\s+\S/m.test(source))
    message = 'await is only valid in async functions and the top level bodies of modules';
  if (message) {
    err.message = message;
    const warning = new Error('Failed to load the ES module: ' + filename +
      '. Make sure to set "type": "module" in the nearest package.json file or use the .mjs extension.');
    warning.name = 'Warning';
    Error.captureStackTrace?.(warning, commonJSDiagnostic);
    process.emit('warning', warning);
  } else if (err.message.startsWith("unexpected token in expression: '")) {
    err.message = 'Unexpected token ' + err.message.slice('unexpected token in expression: '.length);
  }
}
Module.prototype._compile = function(source, filename) {
  R.cacheSourceMap?.(filename, source, this);
  let fn;
  try {
    const body = strip(source);
    const wrapped = Module.wrap(body);
    const prefix = typeof Module.wrapper?.[0] === 'string' ? Module.wrapper[0] : '';
    const width = wrapped.startsWith(prefix) && !/[\r\n]/.test(prefix) ? prefix.length : 0;
    fn = H.eval(wrapped, filename, false, width);
  }
  catch (err) {
    if (err instanceof SyntaxError) commonJSDiagnostic(err, source, filename);
    throw err;
  }
  const localRequire = customCommonJS.has(this) ? createLoaderRequire(this) : makeRequire(this);
  const root = requireDepth === 0;
  if (root) statCache = new Map();
  try {
    fn.call(this.exports, this.exports, localRequire, this, filename, path.dirname(filename));
  } finally {
    if (root) statCache = undefined;
  }
};
// ESM linking reads the source before evaluation. Keep the snapshot on
// the module record so user-installed extension handlers still run.
const cjsTranslations = new WeakMap();
extensions['.js'] = (m, file) => {
  // The package type is observed before a provider is asked for .js text.
  if (file.endsWith('.js') && !R.compatDsh && ownedLayer(file)) nearestPackage(file);
  const source = cjsTranslations.get(m)?.source ?? R.readText(file);
  // A require() can retry ambiguous syntax as ESM even when automatic
  // detection is off for the entry point and import().
  if (isModule(file, source, m === main ? R.detectModule : R.requireModule))
    m.exports = requireModule(file, asURL(file), source, m);
  else m._compile(source, file);
};
extensions['.json'] = (m, file) => {
  m.exports = parseJSON(R.readText(file), file);
};
extensions['.node'] = (m, file) => {
  if (!R.loadAddon) R.unsupported('native addons');
  return R.loadAddon(m, file);
};
Module.prototype.load = function(filename) {
  this.filename = filename;
  this.path = path.dirname(filename);
  this.paths = Module._nodeModulePaths(this.path);
  // The first registered suffix is the longest match. A leading
  // dot is part of the basename, so .foo.bar only considers .bar.
  let loader;
  const name = path.basename(filename);
  for (let pos = name.indexOf('.', 1); pos >= 0; pos = name.indexOf('.', pos + 1)) {
    loader = Module._extensions[name.slice(pos)];
    if (loader) break;
  }
  const ts = !loader && typedFormat(filename);
  if (ts) compileLoaded(this, filename, {url:asURL(filename), format:ts, source:R.readText(filename)});
  else (loader || extensions['.js'])(this, filename);
  this.loaded = true;
};
function typedFormat(file) {
  return R.stripTypes && file.endsWith('ts') ? R.typeScript.format(file, R.format(file)) : '';
}
function lowerTyped(file, loaded) {
  if (!['typescript', 'module-typescript', 'commonjs-typescript'].includes(loaded.format))
    return loaded;
  const source = R.typeScript.module(loaded.source, file, loaded.url);
  let format = loaded.format.split('-')[0];
  if (format === 'typescript') format = isModule(file, source) ? 'module' : 'commonjs';
  return {...loaded, format, source, typedSource:true};
}
function denyRequireModule(file, mod, source) {
  const parent = moduleParents.get(mod)?.filename;
  const origin = parent ? ' from ' + parent : '';
  let message = 'require() of ES Module ' + file + origin + ' not supported.';
  const dynamic = 'dynamic import() which is available in all CommonJS modules';
  if (file.endsWith('.mjs')) {
    message += '\nInstead change the require of ' + file + ' to a ' + dynamic + '.';
  } else if (file.endsWith('.js')) {
    const pkg = nearestPackage(file);
    if (pkg.data.type === 'module') {
      const base = path.basename(file);
      const name = parent && path.basename(parent) === base ? file : base;
      if (hasModuleSyntax(file, source)) {
        message += '\nInstead change the require of ' + name + ' in ' + parent + ' to a ' + dynamic + '.';
      } else {
        message += '\n' + name + ' is treated as an ES module file as it is a .js file whose nearest ' +
          'parent package.json contains "type": "module" which declares all .js files in that package ' +
          'scope as ES modules.\nInstead either rename ' + name + ' to end in .cjs, change the requiring ' +
          'code to use ' + dynamic + ', or change "type": "module" to "type": "commonjs" in ' +
          pkg.path + ' to treat all .js files as CommonJS (using .mjs for all ES modules instead).\n';
      }
    }
  }
  throw error('ERR_REQUIRE_ESM', message);
}
// A CommonJS source supplied by an asynchronous hook opts its local
// require into the ESM hook chain. A nullish file source retains normal
// CommonJS loading, including require.cache, extensions and resolve.paths.
const customCommonJS = new WeakSet();
const loaderBuiltins = new Map();
function createLoaderRequire(parent) {
  const parentURL = parentOrigins.get(parent);
  function viaHooks(id, resolveOnly) {
    validID(id);
    let specifier = id;
    const attributes = {};
    if (resolveOnly) {
      // require.resolve first consults the synchronous CJS chain with
      // the original name. Pass its result to the asynchronous chain,
      // without calling the synchronous hooks a second time.
      if (!id.startsWith('node:')) {
        const resolved = resolveCJS(id, parent, undefined, false, true);
        if (id !== resolved.file) specifier = resolved.url;
      }
    } else if (!id.startsWith('node:') && !builtin(id)) {
      const file = Module._resolveFilename(id, parent);
      if (file.endsWith('.node')) return { addon: file };
      if (file.endsWith('.json')) attributes.type = 'json';
      specifier = asURL(file);
    }
    const result = esmLoader.resolveSync(parentURL, { specifier, attributes }, resolveOnly);
    return { ...result, importAttributes: result.importAttributes ?? attributes };
  }
  function require(id) {
    const { url, addon, format, importAttributes } = viaHooks(id, false);
    if (addon) return loadFile(addon, parent);
    const file = fromURL(url);
    if (loaderBuiltins.has(url)) return loaderBuiltins.get(url);
    if (!url.startsWith('node:') && own(cache, file)) return loadFile(file, parent);
    const loaded = hooks.load(url, format, importAttributes, true, asyncLoader.load);
    if (loaded.format === 'builtin') {
      const value = useBuiltin(url);
      loaderBuiltins.set(url, value);
      return value;
    }
    if (loaded.format === 'commonjs' && loaded.source == null) return loadFile(file, parent);
    return loadFile(file, parent, false, { ...loaded, url, custom: true });
  }
  require.resolve = function resolve(id) {
    const { url } = viaHooks(id, true);
    return url.startsWith('file:') ? fromURL(url) : url;
  };
  defineField(require, 'main', main);
  return require;
}
function compileLoaded(mod, file, loaded) {
  if (!R.requireModule && loaded.format === 'module-typescript') denyRequireModule(file, mod, loaded.source);
  const {format, source, url} = lowerTyped(file, loaded);
  if (format === 'json') mod.exports = parseJSON(source, file);
  else if (format === 'addon') extensions['.node'](mod, file);
  else if (format === 'module' ||
           (format == null && isModule(file, source, mod === main ? R.detectModule : R.requireModule))) {
    mod.exports = requireModule(file, url, source, mod);
  } else if (format === 'commonjs' || format == null) {
    if (loaded.custom) customCommonJS.add(mod);
    mod._compile(source, file);
  } else throw error('ERR_UNKNOWN_MODULE_FORMAT', 'Unknown module format: ' + format, RangeError);
  mod.loaded = true;
}
const dshCompatAllowedInternals = new Set([
  'internal/modules/cjs/loader',
  'internal/modules/esm/loader',
  'internal/modules/helpers',
  'internal/modules/esm/utils',
  'internal/modules/esm/resolve',
  'internal/bootstrap/realm',
  'internal/modules/package_json_reader',
  'internal/modules/esm/module_map',
]);

function normalizePackageConfig(pkg) {
  // Package keys are data, never inherited accessors on Object.prototype.
  pkg = { __proto__: null, ...pkg };
  const normField = v => v !== null && (typeof v === 'string' || typeof v === 'object') ? v : undefined;
  return {
    __proto__: null,
    ...(typeof pkg.name === 'string' ? { name: pkg.name } : {}),
    ...(typeof pkg.main === 'string' ? { main: pkg.main } : {}),
    type: pkg.type === 'module' || pkg.type === 'commonjs' ? pkg.type : 'none',
    exports: normField(pkg.exports),
    imports: normField(pkg.imports),
  };
}
function serializePackageField(v) {
  return v === undefined ? undefined : typeof v === 'string' ? v : JSON.stringify(v);
}
function deserializePackageField(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') return raw;
  const t = raw.trim();
  if (t.startsWith('{') || t.startsWith('[')) {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  return raw;
}
function rawReadPackageJSON(manifestPath, fresh = false) {
  const raw = R.nativeReadPackage(path.dirname(manifestPath), fresh);
  if (!raw) return undefined;
  const data = normalizePackageConfig(JSON.parse(raw));
  return [
    data.name,
    data.main,
    data.type,
    serializePackageField(data.imports),
    serializePackageField(data.exports),
    manifestPath,
  ];
}
function rawGetPackageScopeConfig(url) {
  const filePath = typeof url === 'string' && url.startsWith('file:') ? fileURLToPath(url) : String(url);
  let dir = path.dirname(filePath);
  const root = R.resolutionRoot(filePath);
  const hit = mountFor(filePath);
  if (hit && !ownedLayer(filePath)) return path.join(dir, 'package.json');
  while (true) {
    const manifest = path.join(dir, 'package.json');
    if (path.basename(dir) === 'node_modules') return manifest;
    // ESM scope checks read the current provider, independently of the
    // directory-to-package cache used by CommonJS.
    const tuple = rawReadPackageJSON(manifest, !!hit);
    if (tuple !== undefined) return tuple;
    const parent = path.dirname(dir);
    if (parent === dir || dir === root) return manifest;
    dir = parent;
  }
}
function rawGetPackageType(url) {
  const res = rawGetPackageScopeConfig(url);
  return Array.isArray(res) ? res[2] : 'none';
}
const modulesBinding = R.modulesBinding = {
  getNearestParentPackageJSON(file) {
    const result = rawGetNearestParentPackageJSON(file);
    return result && rawReadPackageJSON(result.path);
  },
  readPackageJSON: rawReadPackageJSON,
  getPackageScopeConfig: rawGetPackageScopeConfig,
  getPackageType: rawGetPackageType,
};
function rawGetNearestParentPackageJSON(filePath) {
  let dir = path.dirname(filePath.endsWith('/') ? filePath + '.' : filePath);
  const root = R.resolutionRoot(filePath);
  if (root && !ownedLayer(filePath)) return undefined;
  while (true) {
    const parent = path.dirname(dir);
    if (path.basename(dir) === 'node_modules' || parent === dir) return undefined;
    const raw = R.nativeReadPackage(dir);
    if (raw) {
      return {
        data: normalizePackageConfig(JSON.parse(raw)),
        exists: true,
        path: path.join(dir, 'package.json'),
      };
    }
    if (dir === root) return undefined;
    dir = parent;
  }
}
// A package specifier asks for its package root, including subpaths that
// exports does not expose. A file URL asks for the closest enclosing
// package of the resolved file. Neither operation invokes user hooks.
Module.findPackageJSON = function findPackageJSON(specifier, base = 'data:') {
  if (arguments.length === 0)
    throw error('ERR_MISSING_ARGS', 'The "specifier" argument must be specified', TypeError);
  try { specifier = `${specifier}`; }
  catch { throw R.invalidArgType('specifier', 'string', specifier); }
  if (!(base instanceof URL)) {
    if (typeof base !== 'string') throw R.invalidArgType('base', 'string', base);
    base = path.isAbsolute(base) ? pathToFileURL(base) : new URL(base);
  }
  try {
    return defaultPackageJSON(specifier, base);
  } catch (err) {
    if (err.code === 'ERR_INVALID_PACKAGE_CONFIG' && !err.message.endsWith('.')) err.message += '.';
    if (err.code?.startsWith('ERR_')) R.codedError?.(err, err.code);
    throw err;
  }
};
function defaultPackageJSON(specifier, base) {
  const importer = () => fileURLToPath(base).replace(/\/$/, '') || '/';
  if (specifier && !/^\.{1,2}(?:\/|$)/.test(specifier) && !specifier.startsWith('/') && !URL.canParse(specifier)) {
    const parts = specifier.split('/');
    const scoped = specifier.startsWith('@');
    const name = parts.slice(0, scoped ? 2 : 1).join('/');
    if (name.startsWith('.') || (scoped && parts.length < 2) || /[%\\]/.test(name))
      throw error('ERR_INVALID_MODULE_SPECIFIER',
        'Invalid module "' + specifier + '" is not a valid package name imported from ' + importer(), TypeError);
    const directoryURL = new URL('./', base);
    const scope = rawGetPackageScopeConfig(base.href);
    if (Array.isArray(scope) && scope[0] === name && scope[4] != null) return scope[5];
    let dir = fileURLToPath(directoryURL);
    const root = R.resolutionRoot(dir);
    for (;;) {
      const filename = fileURLToPath(new URL('./node_modules/' + name + '/package.json', pathToFileURL(dir + '/')));
      if (moduleKind(path.dirname(filename)) === 2) return filename;
      const parent = path.dirname(dir);
      if (parent === dir || path.resolve(dir) === root) break;
      dir = parent;
    }
    throw error('ERR_MODULE_NOT_FOUND', "Cannot find package '" + name + "' imported from " + importer());
  }
  if (!URL.canParse(specifier, base)) {
    throw error('ERR_UNSUPPORTED_RESOLVE_REQUEST',
      'Failed to resolve module specifier "' + specifier + '" from "' + base.href +
      '": Invalid relative URL or base scheme is not hierarchical.', TypeError);
  }
  // An empty specifier reaches the ESM package resolver. In particular
  // node_modules itself may have a main, exports map or index module.
  const target = specifier ? new URL(specifier, base) :
    new URL(resolvedTargetURL(R.resolve(specifier, importer(), true)));
  if (/%2f|%5c/i.test(target.pathname))
    throw error('ERR_INVALID_MODULE_SPECIFIER', 'Invalid module "' + target.pathname +
      '" must not include encoded "/" or "\\" characters imported from ' + importer(), TypeError);
  let file = fileURLToPath(target);
  const kind = moduleKind(file);
  if (kind === 1) {
    if (!R.preserveSymlinks) file = R.moduleRealpath(file);
  } else if (kind !== 2 && !file.endsWith('/')) {
    const missing = error('ERR_MODULE_NOT_FOUND', "Cannot find module '" + file + "' imported from " + importer());
    missing.url = target.href;
    throw missing;
  }
  return nearestPackage(file).path;
}
function packageResult(tuple, fallback) {
  if (!Array.isArray(tuple)) return { __proto__:null, exists:false, type:'none', pjsonPath:tuple ?? fallback };
  const result = { __proto__:null, exists:true, type:tuple[2], pjsonPath:tuple[5] };
  if (tuple[0] !== undefined) result.name = tuple[0];
  if (tuple[1] !== undefined) result.main = tuple[1];
  if (tuple[3] !== undefined) result.imports = deserializePackageField(tuple[3]);
  if (tuple[4] !== undefined) result.exports = deserializePackageField(tuple[4]);
  return result;
}
// Resolve a directory once. All files within the same package share
// one deserialized config, including lookups with a trailing slash.
const packageByDir = new Map();
const packageByFile = new Map();
function nearestPackage(file) {
  const dir = path.dirname(file.endsWith('/') ? file + '.' : file);
  if (!packageByDir.has(dir)) {
    const raw = modulesBinding.getNearestParentPackageJSON(file);
    const manifest = raw?.[5];
    if (manifest && !packageByFile.has(manifest)) {
      const {exists, pjsonPath, ...fields} = packageResult(raw);
      packageByFile.set(manifest, { __proto__: null, data:{__proto__:null,...fields}, exists, path:pjsonPath });
    }
    packageByDir.set(dir, manifest);
  }
  const filename = packageByDir.get(dir);
  return filename ? packageByFile.get(filename) :
    {__proto__:null, data:{__proto__:null, type:'none'}, exists:false, path:file};
}
const packageJsonReader = {
  read(file) { return packageResult(rawReadPackageJSON(file), file); },
  getNearestParentPackageJSON: nearestPackage,
  getPackageType(url) { return rawGetPackageType(String(url)); },
  getPackageScopeConfig(url) { return packageResult(rawGetPackageScopeConfig(String(url))); },
};
const loaderMethods = {
  getResolutionRoot: R.resolutionRoot,
  internalModuleStat: stat,
  readFileSync: moduleReadFile,
  realpathSync: R.moduleRealpath,
  readPackageJSON: rawReadPackageJSON,
  getNearestParentPackageJSON: file => modulesBinding.getNearestParentPackageJSON(file),
  getPackageScopeConfig: rawGetPackageScopeConfig,
  getPackageType(url) {
    const tuple = rawGetPackageScopeConfig(String(url));
    return Array.isArray(tuple) ? tuple[2] : undefined;
  },
};
R.setPackageOverride(manifestPath => {
  if (!R.compatDsh || modulesBinding.readPackageJSON === rawReadPackageJSON) return '';
  const tuple = modulesBinding.readPackageJSON(manifestPath);
  if (tuple === undefined) return 'NONE';
  const obj = {};
  if (tuple[0] !== undefined) obj.name = tuple[0];
  if (tuple[1] !== undefined) obj.main = tuple[1];
  if (tuple[2] === 'module' || tuple[2] === 'commonjs') obj.type = tuple[2];
  const imports = deserializePackageField(tuple[3]);
  if (imports !== undefined) obj.imports = imports;
  const exports_ = deserializePackageField(tuple[4]);
  if (exports_ !== undefined) obj.exports = exports_;
  return 'JSON:' + JSON.stringify(obj);
});

function compatForSource(file, loaded) {
  return (!loaded || loaded[hooks.defaultLoad]) ? matchDshRequireBuiltin(file) : null;
}
function matchDshRequireBuiltin(file) {
  if (!R.compatDsh || typeof file !== 'string' || !file.endsWith('.js')) return null;
  let realFile;
  try { realFile = H.realpath(file); } catch { return null; }
  if (path.basename(realFile) !== 'index.js') return null;
  const libDir = path.dirname(realFile);
  if (path.basename(libDir) !== 'lib') return null;
  const pkgRoot = path.dirname(libDir);
  const manifestPath = path.join(pkgRoot, 'package.json');
  if (H.kind(manifestPath) !== 1) return null;
  let pkg;
  try { pkg = JSON.parse(R.readText(manifestPath).replace(/^\uFEFF/, '')); } catch { return null; }
  if (!pkg || typeof pkg !== 'object') return null;
  if (pkg.name !== 'node-addon-require-builtin' || pkg.version !== '0.1.10') return null;
  const mainNorm = typeof pkg.main === 'string' ? pkg.main.replace(/^\.\//, '') : '';
  if (mainNorm !== 'lib/index.js') return null;
  const dotExport = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports['.'] : undefined;
  const reqExport = typeof dotExport === 'string' ? dotExport : dotExport?.require ?? dotExport?.default;
  if (typeof reqExport !== 'string' || reqExport.replace(/^\.\//, '') !== 'lib/index.js') return null;
  if (pkg.dependencies?.['node-addon-native-custom-loader'] !== '0.1.10') return null;
  if (pkg.optionalDependencies?.['node-addon-require-builtin-linux-x64-gnu'] !== '0.1.10') return null;
  return { name: pkg.name, version: pkg.version, root: pkgRoot, entry: realFile };
}

function getCompatInternal(id) {
  if (compatInternals.has(id)) return compatInternals.get(id);
  let mod;
  switch (id) {
    case 'internal/modules/cjs/loader':
      mod = { Module };
      break;
    case 'internal/modules/esm/loader':
      mod = { getOrInitializeCascadedLoader: () => esmLoader };
      break;
    case 'internal/modules/helpers':
      mod = { getCjsConditions: () => new Set(hooks.conditions(false)), loaderMethods };
      break;
    case 'internal/modules/esm/utils':
      mod = { getDefaultConditions: () => hooks.conditions(true) };
      break;
    case 'internal/modules/esm/resolve':
      mod = {
        defaultResolve(specifier, context = {}) {
          const from = context?.parentURL ?? pathToFileURL('./').href;
          const conds = context?.conditions !== undefined ? Array.from(context.conditions) : undefined;
          if (typeof from !== 'string' && !(from instanceof URL))
            throw R.invalidArgType('parentURL', 'string or an instance of URL', from);
          return resolveESMInfo(String(specifier), String(from), false,
            { ...context, conditions: conds });
        },
      };
      break;
    case 'internal/bootstrap/realm':
      mod = {
        internalBinding(name) {
          if (name === 'modules') return modulesBinding;
          throw error('ERR_UNKNOWN_BUILTIN_MODULE', 'No such binding: ' + name);
        },
      };
      break;
    case 'internal/modules/package_json_reader':
      mod = packageJsonReader;
      break;
    case 'internal/modules/esm/module_map':
      mod = { ResolveCache };
      break;
    default:
      throw error('ERR_UNKNOWN_BUILTIN_MODULE', 'No such built-in module: ' + id);
  }
  compatInternals.set(id, mod);
  return mod;
}

function createDshRequireBuiltinExports(compat) {
  function isAllowedInternalId(moduleId) {
    return typeof moduleId === 'string' && dshCompatAllowedInternals.has(moduleId);
  }
  function requireBuiltin(moduleId) {
    const allowed = isAllowedInternalId(moduleId);
    R.compatTrace?.({
      event: 'require_builtin',
      id: String(moduleId),
      allowed,
      package: compat.name,
      version: compat.version,
      nativeLoaded: false,
    });
    if (!allowed) {
      throw error('ERR_UNKNOWN_BUILTIN_MODULE', 'No such built-in module: ' + moduleId);
    }
    return getCompatInternal(moduleId);
  }
  function getBindingInfo() {
    return {
      mode: 'node-mbt-compat',
      product: 'require-builtin',
      backend: 'node-mbt',
      compat: 'dsh',
      package: compat.name,
      version: compat.version,
      root: compat.root,
      entry: compat.entry,
      nativeLoaded: false,
    };
  }
  const api = { requireBuiltin, isAllowedInternalId, getBindingInfo };
  api.default = { requireBuiltin, isAllowedInternalId, getBindingInfo };
  return api;
}

const circularExportsProto = new Proxy(Object.prototype, {
  get(target, prop, receiver) {
    if (prop in target || prop === '__esModule') {
      return Reflect.get(target, prop, receiver);
    }
    process.emitWarning(
      `Accessing non-existent property '${String(prop)}' of module exports inside circular dependency`
    );
    return undefined;
  }
});

function getExportsForCircularRequire(mod) {
  if (mod.exports &&
      !mod.loaded &&
      !R.builtins.util?.types?.isProxy?.(mod.exports) &&
      Object.getPrototypeOf(mod.exports) === Object.prototype &&
      !mod.exports.__esModule && Object.isExtensible(mod.exports)) {
    Object.setPrototypeOf(mod.exports, circularExportsProto);
  }
  return mod.exports;
}

function loadFile(file, parent, isMain = false, loaded) {
  let mod, translation;
  if (own(cache, file)) {
    mod = cache[file];
    if (requiringESM.has(mod)) throw requireCycle(file, moduleParents.get(mod));
    if (parent && !parent.children.includes(mod)) parent.children.push(mod);
    if (mod.loaded) return mod.exports;
    translation = cjsTranslations.get(mod);
    if (!translation?.pending) return getExportsForCircularRequire(mod);
    // The first require() may arrive from a sibling before this module's
    // synthetic evaluation callback. Later visits are ordinary CJS cycles.
    translation.pending = false;
    loaded ??= translation.loaded;
  } else {
    mod = new Module(file, parent);
  }
  if (loaded?.url) parentOrigins.set(mod, loaded.url);
  if (isMain) {
    main = process.mainModule = mod;
    // CommonJS reached as the ESM entry keeps its absolute module id,
    // including when no hook supplied an explicit load result.
    if (!esmMain || (loaded?.url ?? translation?.entryURL) !== esmMain) mod.id = '.';
  }
  // A cycle must see the partially initialized exports. A failed load must
  // leave the next require free to try again, including the parent's edge.
  cache[file] = mod;
  try {
    const compat = translation ? translation.compat : compatForSource(file, loaded);
    if (compat) {
      R.compatTrace?.({
        event: 'compat_selected',
        package: compat.name,
        version: compat.version,
        root: compat.root,
        entry: compat.entry,
        resolved: file,
        nativeLoaded: false,
      });
      mod.exports = translation?.api ?? createDshRequireBuiltinExports(compat);
      mod.loaded = true;
      return mod.exports;
    }
    if (loaded) compileLoaded(mod, file, loaded);
    else mod.load(file);
    if (mod.exports && typeof mod.exports === 'object' &&
        !R.builtins.util?.types?.isProxy?.(mod.exports) &&
        Object.getPrototypeOf(mod.exports) === circularExportsProto &&
        Object.isExtensible(mod.exports)) {
      Object.setPrototypeOf(mod.exports, Object.prototype);
    }
    return mod.exports;
  } catch (err) {
    delete cache[file];
    if (parent) {
      const index = parent.children.indexOf(mod);
      if (index >= 0) parent.children.splice(index, 1);
    }
    throw err;
  } finally {
    if (translation) translation.source = translation.loaded = undefined;
  }
}
// A replacement occupies a distinct module-cache slot. Restoring a mock
// leaves the application's already initialized modules and live bindings intact.
const mockRegistry = new Map();
const cjsMockPaths = new Map();
const lookupCJSMock = url => cjsMockPaths.get(url)?.at(-1);
const mockPayloads = new Map();
let mockSerial = 0;
R.registerModuleMock = (id, parentURL, bindings, cache) => {
  let url;
  try { url = resolveModule(id, parentURL, false); }
  catch (err) {
    if (err.code !== 'ERR_MODULE_NOT_FOUND' && err.code !== 'ERR_UNSUPPORTED_DIR_IMPORT') throw err;
    try { url = asURL(Module._resolveFilename(id, {filename:fromURL(parentURL)})); }
    catch { throw err; }
  }
  if (mockRegistry.has(url))
    throw error('ERR_INVALID_STATE', "Invalid state: Cannot mock '" + id + "'. The module is already mocked.");
  const entry = {bindings, cache, url, format:defaultFormat(url, true)};
  // A package may choose separate files for its "import" and "require"
  // conditions. Index both for require(), while keeping ESM lookup keyed by
  // the precise URL. Multiple URL variants can share the same file.
  const paths = new Set([url]);
  if (url.startsWith('file:')) {
    paths.add(asURL(fromURL(url)));
    if (parentURL.startsWith('file:')) {
      try {
        const file = Module._resolveFilename(id, {filename:fromURL(parentURL)});
        if (typeof file === 'string' && file.startsWith('/')) paths.add(asURL(file));
      } catch { /* An ESM-only export may have no require target. */ }
    }
  }
  mockRegistry.set(url, entry);
  for (const key of paths) {
    const stack = cjsMockPaths.get(key) ?? [];
    stack.push(entry);
    cjsMockPaths.set(key, stack);
  }
  return () => {
    if (mockRegistry.get(url) !== entry) return;
    mockRegistry.delete(url);
    for (const key of paths) {
      const stack = cjsMockPaths.get(key);
      stack.splice(stack.indexOf(entry), 1);
      if (!stack.length) cjsMockPaths.delete(key);
    }
  };
};
function mockCJS(entry) {
  if (!entry.cache) return R.cjsMockExports(entry.bindings);
  if (!own(entry, 'exports')) entry.exports = R.cjsMockExports(entry.bindings);
  return entry.exports;
}
// Keep successful filename resolutions local to the parent directory.
// A deleted cache entry must be re-resolved and failed loads must never
// mask a subsequent installation of a missing dependency.
const relativeResolutions = new Map();
R.purgeModules = root => {
  const prefix = root + '/';
  const base = pathToFileURL(root).href;
  const inside = name => typeof name === 'string' && (
    name === root || name.startsWith(prefix) || name === base || name.startsWith(base + '/'));
  H.retireLayer?.(base);
  R.clearPackageCache(root);
  if (statCache) for (const file of statCache.keys()) if (inside(file)) statCache.delete(file);
  for (const key of Object.keys(cache)) if (inside(key)) delete cache[key];
  for (const key of Object.keys(Module._pathCache))
    if (inside(Module._pathCache[key])) delete Module._pathCache[key];
  for (const [dir, bucket] of relativeResolutions) {
    if (!inside(dir)) {
      for (const [key, file] of bucket) if (inside(file)) bucket.delete(key);
      if (bucket.size) continue;
    }
    relativeResolutions.delete(dir);
  }
  // A resolved URL cached by an external importer survives. Loading it
  // again must consult the newly mounted volume or report its absence.
  for (const parent of resolutionCache.keys())
    if (inside(parent)) resolutionCache.delete(parent);
  for (const entries of [moduleHints, sourceOverrides, loadingSources, packageByDir, packageByFile])
    for (const key of entries.keys()) if (inside(key)) entries.delete(key);
};
Module._load = function(id, parent, isMain, options = undefined) {
  if (options?.shouldSkipModuleHooks && options.resolved)
    return loadFile(options.resolved.filename, parent, isMain);
  if (!hooks.active || options?.shouldSkipModuleHooks) {
    // The opt-in dsh bridge installs and disposes filename interceptors
    // at runtime. Its requests must reach the active resolver each time.
    // The ordinary Node path keeps its directory-relative resolution cache.
    const dir = R.compatDsh ? undefined : parent?.path;
    const known = relativeResolutions.get(dir);
    const prior = known?.get(id);
    if (prior && own(cache, prior)) {
      const mock = mockRegistry.size && lookupCJSMock(asURL(prior));
      return mock ? mockCJS(mock) : loadFile(prior, parent, isMain);
    }
    if (prior) known.delete(id);
    if (typeof id === 'string' && id.startsWith('node:') && !builtin(id))
      throw error('ERR_UNKNOWN_BUILTIN_MODULE', 'No such built-in module: ' + id);
    const file = Module._resolveFilename(id, parent, isMain).toString();
    const mock = mockRegistry.size && lookupCJSMock(asURL(file));
    if (mock) return mockCJS(mock);
    if (builtin(file)) {
      if (!file.startsWith('node:') && own(cache, file)) return cache[file].exports;
      return useBuiltin(file);
    }
    // A filename hit does not install a second mapping for a new
    // request spelling. Cache only the name that starts the load.
    if (typeof dir !== 'string' || own(cache, file)) return loadFile(file, parent, isMain);
    const bucket = known ?? new Map();
    if (!known) relativeResolutions.set(dir, bucket);
    bucket.set(id, file);
    try { return loadFile(file, parent, isMain); }
    catch (err) {
      bucket.delete(id);
      if (!bucket.size) relativeResolutions.delete(dir);
      throw err;
    }
  }
  const prior = parent && hookCache.get(parent)?.get(id);
  if (prior && own(cache, prior)) {
    const mock = mockRegistry.size && lookupCJSMock(asURL(prior));
    return mock ? mockCJS(mock) : loadFile(prior, parent, isMain);
  }
  const info = resolveCJS(id, parent, undefined, isMain);
  return loadCJS(info, parent, isMain);
};
function loadCJS(info, parent, isMain) {
  const {file, url, importAttributes} = info;
  const mock = lookupCJSMock(url);
  if (mock) return mockCJS(mock);
  if (!url.startsWith('node:') && own(cache, file)) return loadFile(file, parent, isMain);
  const format = info.format ?? defaultFormat(url, false);
  const loaded = hooks.load(url, format, importAttributes, false, defaultCJS);
  if (loaded.format === 'builtin') return useBuiltin(file);
  if (url.startsWith('node:')) {
    const mod = new Module(file, parent);
    compileLoaded(mod, file, {...loaded, url});
    return mod.exports;
  }
  if (parent) {
    if (!hookCache.has(parent)) hookCache.set(parent, new Map());
    hookCache.get(parent).set(info.id, file);
  }
  return loadFile(file, parent, isMain, {...loaded, url});
}
R.builtins.module = Module;
const { pathToFileURL, fileURLToPath } = R.builtins.url;
let esmMain;
const virtual = new Map();
function isModule(file, source, detect = R.detectModule) {
  // CommonJS .js loading also populates the public package reader.
  // The optional compatibility bridge can supply its own manifest.
  const type = file.endsWith('.js') && !R.compatDsh ? nearestPackage(file).data.type : null;
  const format = type ? (type === 'none' ? 'auto' : type) : R.format(file);
  if (format !== 'auto') return format === 'module';
  return detect && hasModuleSyntax(file, source);
}
function hasModuleSyntax(file, source, wrapped = true) {
  // Ambiguous .js files are scripts if the CommonJS wrapper compiles.
  // Do not run the script to decide: guest side effects must happen once.
  source ??= R.readText(file);
  const moduleTokens = /\b(?:import|export|await)\b/.test(source);
  // -e, stdin and worker eval are scripts. Their CommonJS bindings are
  // globals, so a local lexical declaration does not shadow a parameter.
  if (!wrapped) {
    if (!moduleTokens) return false;
    try { H.eval(strip(source), file, true); return false; }
    catch (e) { if (e instanceof SyntaxError) return true; throw e; }
  }
  if (!moduleTokens && !/\b(?:const|let|class)\b/.test(source)) return false;
  const body = strip(source);
  try { H.eval(Module.wrap(body), file, true); return false; }
  catch (e) { if (!(e instanceof SyntaxError)) throw e; }
  if (moduleTokens) return true;
  // A lexical declaration can conflict with a CommonJS wrapper parameter.
  // Reparse without the parameters so destructuring and escaped names work,
  // while an unrelated syntax error still goes through the script path.
  try { H.eval('(function() {\n' + body + '\n})', file, true); return true; }
  catch (e) { if (e instanceof SyntaxError) return false; throw e; }
}
const requireNamespaces = new WeakMap();
const requiringESM = new Set();
function requireCycle(file, parent, inGraph = false) {
  let message = 'Cannot require() ES Module ' + file + ' in a cycle.';
  if (parent?.filename) message += ' (from ' + parent.filename + ')';
  if (inGraph) message += ' A cycle involving require(esm) is not allowed to maintain invariants' +
    ' mandated by the ECMAScript specification. Try making at least part of the dependency in the graph lazily loaded.';
  return error('ERR_REQUIRE_CYCLE_MODULE', message);
}
function requireAsync(file, parent, url) {
  const err = error('ERR_REQUIRE_ASYNC_MODULE',
    'require() cannot be used on an ESM graph with top-level await. Use import() instead.' +
    (R.printRequiredTLA ? '' : ' To see where the top-level await comes from, use --experimental-print-required-tla.') +
    '\nRequired module: ' + file);
  if (parent) {
    addRequireStack(err, parent);
    Object.defineProperty(err, 'requireStack', { enumerable:false });
  }
  if (R.printRequiredTLA) {
    const locations = [];
    const frames = [];
    let previous, lines;
    for (const [name, source, line, column] of H.moduleLocations(url, true)) {
      if (name !== previous) {
        lines = source.split(/\r?\n/);
        previous = name;
      }
      const sourceLine = lines[line - 1];
      locations.push({__proto__:null, url:name, line, column, sourceLine});
      frames.push(fromURL(name) + ':' + line + '\n\n' + sourceLine + '\n' + ' '.repeat(column - 1) + '^\n');
    }
    if (locations.length) {
      Object.defineProperty(err, 'topLevelAwaitLocations', {
        value:locations, writable:true, enumerable:false, configurable:true,
      });
      moduleDiagnostics.set(err, frames.join('\n') + '\n');
    }
  }
  return err;
}
let tracedRequireModule = false;
function traceRequireModule(mod) {
  if (!R.traceRequireModule || tracedRequireModule || mod === main) return;
  const parent = moduleParents.get(mod);
  const owner = parent?.filename || parent?.id;
  if (R.traceRequireModule === 'no-node-modules' &&
      (!owner || /(?:^|\/)node_modules(?:\/|$)/.test(owner))) return;
  let prefix = '';
  if (owner) {
    const from = parent.id === 'internal/preload' ? '--require' :
      owner === '<repl>' ? 'The REPL' : owner === '.' ? 'The entry point' : 'CommonJS module ' + owner;
    prefix = from + ' is loading ES Module ' + (mod.id || mod.filename) + ' using require().\n';
  }
  tracedRequireModule = true;
  process.emitWarning(prefix + 'Support for loading ES Module in require() is an experimental feature' +
    ' and might change at any time', 'ExperimentalWarning', undefined, parent?.require);
}
// The active graph and source override only belong to linking and
// evaluation. Release them before the CJS-facing namespace is created.
function synchronousNamespace(file, url, source, mod) {
  let namespace;
  requiringESM.add(mod);
  if (source !== undefined) sourceOverrides.set(url, source);
  try { namespace = H.requireESM(url); }
  catch (err) {
    if (typeof source === 'string' && err && typeof err === 'object' && !moduleDiagnostics.has(err))
      moduleDiagnostics.set(err, {url, source});
    throw err;
  } finally {
    requiringESM.delete(mod);
    if (source !== undefined) sourceOverrides.delete(url);
  }
  if (namespace === null) throw requireCycle(file, moduleParents.get(mod), true);
  if (namespace === undefined) throw requireAsync(file, moduleParents.get(mod), url);
  return namespace;
}
function requireModule(file, url, source, mod) {
  if (!R.requireModule) denyRequireModule(file, mod, source);
  // Module._load(..., true) can select an ES module (e.g. an external
  // REPL). This is an asynchronous entry point, not a synchronous
  // require() of its exports. Keep its CJS cache slot for later lookups.
  if (mod === main) {
    main = process.mainModule = undefined;
    runEntry(url ?? pathToFileURL(file).href, true);
    return mod.exports;
  }
  traceRequireModule(mod);
  url ??= pathToFileURL(file).href;
  const namespace = synchronousNamespace(file, url, source, mod);
  if (own(namespace, 'module.exports')) return namespace['module.exports'];
  if (!own(namespace, 'default') || own(namespace, '__esModule')) return namespace;
  if (!requireNamespaces.has(namespace)) requireNamespaces.set(namespace, H.requireFacade(url));
  return requireNamespaces.get(namespace);
}
function runEntry(name, throughHooks = false) {
  if (name.startsWith('/')) name = pathToFileURL(name).href;
  esmMain = name;
  // v26.15 evaluates synchronous entry graphs inline. A graph that uses
  // top-level await (or a module passed through --eval) starts as a job.
  if (!throughHooks && !virtual.has(name)) {
    const result = H.requireESM(name, true);
    if (result === null) throw requireCycle(fromURL(name), null, true);
    if (result !== undefined) return;
  }
  R.entryPending = name;
  Promise.resolve().then(() => H.importEntry(name)).then(
    () => { R.entryPending = false; },
    err => {
      R.entryPending = false;
      // Entry failures cross the uncaught-exception boundary directly.
      // Preserve the rejection value even if it has no Error or stack.
      if (!H.fatal) throw err;
      try { if (R.uncaught(err, 'unhandledRejection')) return; }
      catch (failed) { return H.fatal(failed, true); }
      H.fatal(err, false);
    }
  );
}
// Module map keys are URLs. Decoding before separating the query would
// make a literal '#' or '?' in a filename indistinguishable from a suffix.
function moduleURL(name) {
  return name.startsWith('/') ? pathToFileURL(name) : new URL(name);
}
// Only a user import() creates a trace. Static dependencies share the
// engine's resolver but are not additional dynamic import operations.
R.traceDynamicImport = (pending, url, base) => {
  if (!importTrace?.hasSubscribers) return pending;
  const parentURL = base && (base.startsWith('/') || /^(?:data|file):/.test(base))
    ? moduleURL(base).href : pathToFileURL(path.resolve('[eval]')).href;
  return importTrace.tracePromise(() => pending, { parentURL, url });
};
function filenameOf(url) {
  if (/%(?:2f|5c)/i.test(url.pathname))
    throw error('ERR_INVALID_MODULE_SPECIFIER', 'Encoded separator in ' + url.href, TypeError);
  const file = fileURLToPath(url);
  if (file.includes('\0')) throw error('ERR_INVALID_MODULE_SPECIFIER', 'Invalid module name', TypeError);
  return file;
}
// The MoonBit resolver returns a package target's filesystem path followed
// by a NUL and its raw URL suffix. NUL cannot be part of a path, so literal
// '?' or '#' characters decoded from percent escapes stay in the path.
function dropEmptyURLComponents(href) {
  // Node's finalizeResolution assigns search/hash only when non-empty, so
  // trailing '?'/'#' and an empty query before a fragment are not part of
  // the module URL identity.
  const hashAt = href.indexOf('#');
  const queryAt = href.indexOf('?');
  let beforeHash = hashAt >= 0 ? href.slice(0, hashAt) : href;
  let hash = hashAt >= 0 ? href.slice(hashAt) : '';
  if (queryAt >= 0 && (hashAt < 0 || queryAt < hashAt)) {
    const queryEnd = hashAt >= 0 ? hashAt : href.length;
    if (href.slice(queryAt, queryEnd) === '?') beforeHash = href.slice(0, queryAt);
  }
  if (hash === '#') hash = '';
  return beforeHash + hash;
}
function resolvedTargetURL(value) {
  const at = value.indexOf('\0');
  if (at < 0) return pathToFileURL(value).href;
  const base = pathToFileURL(value.slice(0, at)).href;
  return dropEmptyURLComponents(new URL(base + value.slice(at + 1)).href);
}
// Ask the CommonJS resolver for a diagnostic only. This lookup must
// never replace the original exception or run the suggested file.
function suggestCommonJS(err, id, parent) {
  if (err.code !== 'ERR_MODULE_NOT_FOUND' && err.code !== 'ERR_UNSUPPORTED_DIR_IMPORT') return;
  if (!parent.startsWith('/')) return;
  try {
    if (id.startsWith('file://')) id = fileURLToPath(id);
    let found = R.commonJSHint(id, parent);
    if (/^\.{1,2}(?:\/|$)/.test(id)) {
      found = path.relative(path.dirname(pathToFileURL(parent).pathname), pathToFileURL(found).pathname);
      if (!found.startsWith('../')) found = './' + found;
    } else if (!id.startsWith('/') && !id.startsWith('.')) {
      const prefix = id.split('/', 1)[0];
      const marker = '/node_modules/' + prefix + '/';
      const index = found.lastIndexOf(marker);
      found = index < 0 ? pathToFileURL(found).href :
        prefix + '/' + found.slice(index + marker.length).split('/').map(encodeURIComponent).join('/');
    }
    if (found && found !== id) err.message += '\nDid you mean to import ' + JSON.stringify(found) + '?';
  } catch { /* Keep the initial error if the diagnostic lookup fails. */ }
}
function resolveModule(id, base, meta, conditions, isMain = false) {
  if (id.startsWith('/') && id === base && moduleKind(id) === 1) return pathToFileURL(id).href;
  if (virtual.has(id)) return id;
  if (id.startsWith('node:')) return meta ? id : resolve(id, base, true);
  if (builtin(id)) return 'node:' + id;
  if (/^[a-z][\w+.-]*:/i.test(id) && !/^file:/i.test(id)) {
    // A custom load hook can handle a protocol unknown to the default
    // loader. Resolution only checks that the URL is well formed.
    return new URL(id).href;
  }
  // Resolve relative URLs before consulting the filesystem. A loader can
  // provide both the parent and its dependencies under its own scheme.
  const parent = !meta && base.startsWith('/') ? pathToFileURL(base).href : base;
  const unsupported = () => error('ERR_UNSUPPORTED_RESOLVE_REQUEST',
    'Failed to resolve module specifier "' + id + '" from "' + parent +
    '": Invalid relative URL or base scheme is not hierarchical.', TypeError);
  if (/^file:/i.test(id) || /^(?:\.{1,2}\/|\/)/.test(id) || id === '.' || id === '..') {
    let url;
    try { url = new URL(id, parent); }
    catch (err) {
      if (!/^file:/i.test(id)) throw unsupported();
      url = new URL(id);
    }
    if (url.protocol !== 'file:') return url.href;
    const origin = /^file:/i.test(parent) ? fileURLToPath(parent) : parent;
    if (/%(?:2f|5c)/i.test(url.pathname))
      throw error('ERR_INVALID_MODULE_SPECIFIER', 'Invalid module "' + url.pathname +
        '" must not include encoded "/" or "\\" characters imported from ' + origin, TypeError);
    let file;
    try { file = filenameOf(url); }
    catch (err) {
      err.input = url.href;
      err.module = isMain ? undefined : parent;
      throw err;
    }
    if (meta && moduleKind(file) !== 1) return url.href;
    let target;
    try { target = resolve(file, origin, true, meta, conditions, { isMain }); }
    catch (err) {
      if (err.code === 'ERR_MODULE_NOT_FOUND' || err.code === 'ERR_UNSUPPORTED_DIR_IMPORT') {
        err.url = url.href;
        suggestCommonJS(err, id, origin);
      }
      throw err;
    }
    const canonical = pathToFileURL(target);
    return dropEmptyURLComponents(
      canonical.href + url.href.slice(('file://' + url.host + url.pathname).length),
    );
  }
  if (/^data:/i.test(parent)) throw unsupported();
  if (!/^file:/i.test(parent))
    throw Object.assign(error('ERR_INVALID_URL', 'Invalid URL', TypeError), { input: parent });
  const origin = filenameOf(new URL(parent));
  try {
    const target = resolve(id, origin, true, meta, conditions, { isMain });
    return target.startsWith('node:') ? target : resolvedTargetURL(target);
  } catch (err) {
    suggestCommonJS(err, id, origin);
    throw err;
  }
}
function defaultFormat(url, esm, attrs) {
  if (esm && R.importText && attrs?.type === 'text' && /^(?:file|data):/.test(url)) return 'text';
  if (url.startsWith('node:')) return esm ? undefined : 'builtin';
  if (url.startsWith('data:')) return dataFormat(url);
  if (!url.startsWith('file:')) return undefined;
  const file = filenameOf(new URL(url));
  if (file.endsWith('.wasm')) return 'wasm';
  const ts = typedFormat(file);
  if (ts) return ts;
  if (!['.mjs','.cjs','.js','.json','.node',''].includes(path.extname(file))) return undefined;
  const kind = R.format(file);
  return kind === 'auto' ? (esm ? null : undefined) : kind;
}
// The internal format API takes parsed URLs. An escaped dot is literal
// URL data, not the extension separator of the decoded filename.
function makeFormatAPI() {
  const extensionFormatMap = {
    __proto__: null, '.cjs': 'commonjs', '.js': 'module', '.json': 'json',
    '.mjs': 'module', '.wasm': 'wasm',
  };
  function initializeExtensionFormatMap() {
    extensionFormatMap['.node'] = 'addon';
    if (R.stripTypes) {
      extensionFormatMap['.ts'] = 'module-typescript';
      extensionFormatMap['.mts'] = 'module-typescript';
      extensionFormatMap['.cts'] = 'commonjs-typescript';
    }
  }
  function extname(url) {
    const name = url.pathname;
    const dot = name.lastIndexOf('.');
    return dot > name.lastIndexOf('/') + 1 ? name.slice(dot) : '';
  }
  function detect(url, context, ignoreErrors) {
    const attrs = context?.importAttributes;
    if (R.importText && attrs?.type === 'text') return 'text';
    if (url.protocol === 'node:') return 'builtin';
    if (url.protocol === 'data:') return dataFormat(url.href);
    if (url.protocol !== 'file:') return null;
    const ext = extname(url);
    if (ext === '.js' || ext === '' || (ext === '.ts' && R.stripTypes)) {
      const file = filenameOf(url);
      const type = rawGetPackageType(url.href);
      if (type === 'module' || type === 'commonjs') return type + (ext === '.ts' ? '-typescript' : '');
      if (context?.source == null) return null;
      let source = typeof context.source === 'string' ? context.source : new TextDecoder().decode(context.source);
      if (ext === '.ts') source = R.typeScript.module(source, file, url.href);
      const format = hasModuleSyntax(file, source, false) ? 'module' : 'commonjs';
      return format + (ext === '.ts' ? '-typescript' : '');
    }
    if (own(extensionFormatMap, ext)) return extensionFormatMap[ext];
    if (!ignoreErrors) throw error('ERR_UNKNOWN_FILE_EXTENSION',
      'Unknown file extension "' + ext + '" for ' + filenameOf(url), TypeError);
  }
  initializeExtensionFormatMap();
  return {
    defaultGetFormat(url, context) { return detect(url, context, false); },
    defaultGetFormatWithoutErrors(url, context) { return detect(url, context, true); },
    extensionFormatMap, extname, initializeExtensionFormatMap,
  };
}
let esmFormats;
// A resolution hint is distinct from the eventual load format. For
// instance a data URL can be reinterpreted by the next load hook, and
// an explicit node: specifier may be supplied by a custom loader.
function resolveESMInfo(key, from, meta, context) {
  if (key.startsWith('node:')) return { __proto__: null, url: key };
  const url = resolveModule(key, from, meta, context.conditions, context.parentURL === undefined);
  if (url.startsWith('data:')) return { __proto__: null, url };
  const formats = esmFormats ??= makeFormatAPI();
  const format = formats.defaultGetFormatWithoutErrors(new URL(url), context);
  return { __proto__: null, url, format };
}
function defaultCJS(url, context) {
  if (url.startsWith('node:')) return {source:null, format:'builtin'};
  const file = fromURL(url);
  const format = context.format ?? defaultFormat(url, false);
  if (format === 'addon') return {source:null, format};
  return {source:format === 'wasm' ? R.builtins.fs.readFileSync(file) : R.readText(file), format};
}
function baseResolveSync(parentURL, request, ...rest) {
  const specifier = request?.specifier;
  const attrs = request?.attributes ?? Object.create(null);
  const skipSyncHooks = rest.length > 0 && Boolean(rest[0]);
  const fallbackBase = parentURL ?? pathToFileURL(path.resolve('[eval]')).href;
  function fallback(key, ctx) {
    if (asyncLoader?.active) return asyncLoader.resolve(key, ctx);
    const from = ctx.parentURL ?? fallbackBase;
    const fields = ctx.importAttributes || {};
    const slot = JSON.stringify([key, Object.keys(fields).sort().map(k => [k, fields[k]])]);
    const known = resolutionCache.get(slot, from);
    if (known) return known;
    const result = resolveESMInfo(key, from, false, ctx);
    resolutionCache.set(slot, from, result);
    return result;
  }
  if (hooks.active && !skipSyncHooks) {
    return hooks.resolve(specifier, parentURL, attrs, true, fallback);
  }
  return fallback(specifier, { parentURL, importAttributes: attrs });
}

const esmLoader = {
  resolveSync: baseResolveSync,
  async import(specifier, parentURL, attributes) {
    const attrs = attributes ?? Object.create(null);
    const resolved = this.resolveSync(parentURL, { specifier, attributes: attrs });
    if (hasESMHooks()) moduleHints.set(resolved.url, resolved);
    return H.importEntry(resolved.url);
  },
  getOrCreateModuleJob() {
    throw error('ERR_UNSUPPORTED_OPERATION', 'getOrCreateModuleJob is not supported in node.mbt compat mode');
  },
};

function resolveImport(id, base, attributes, meta = false, isMain = false) {
  const parent = isMain ? undefined : meta ? base : asURL(base);
  const attrs = attributes ?? Object.create(null);
  if (!meta) {
    const result = esmLoader.resolveSync(parent, { specifier: id, attributes: attrs });
    if (hasESMHooks()) moduleHints.set(result.url, result);
    return result.url;
  }
  if (esmLoader.resolveSync !== baseResolveSync &&
      (!/^[a-z][\w+.-]*:/i.test(id) || /^file:/i.test(id))) {
    try {
      return esmLoader.resolveSync(parent, { specifier: id, attributes: attrs }).url;
    } catch (err) {
      if (err?.code === 'ERR_MODULE_NOT_FOUND' &&
          (/^file:/i.test(id) || /^(?:\.{1,2}\/|\/)/.test(id))) {
        return resolveModule(id, base, true);
      }
      throw err;
    }
  }
  function metaFallback(key, ctx) {
    if (asyncLoader?.active) return asyncLoader.resolve(key, ctx);
    const from = ctx.parentURL ?? base;
    const fields = ctx.importAttributes || {};
    const slot = JSON.stringify([key, Object.keys(fields).sort().map(k => [k, fields[k]])]);
    const known = resolutionCache.get(slot, from);
    if (known) return known;
    const result = resolveESMInfo(key, from, true, ctx);
    const { url } = result;
    if (url.startsWith('file:') && moduleKind(fromURL(url)) === 1)
      resolutionCache.set(slot, from, result);
    return result;
  }
  if (!hooks.active) return metaFallback(id, { parentURL: parent, importAttributes: attrs }).url;
  const result = hooks.resolve(id, parent, attrs, true, metaFallback);
  return result.url;
}
// The hooks execute asynchronously on their own thread. The importing
// thread waits for resolve and load before import() returns. Only module
// evaluation is deferred, so this cannot reenter QuickJS evaluation.
const loadingSources = new Map();
let preparedEntry;
async function importWithLoader(base, id, attributes) {
  const parentURL = asURL(base);
  const local = asyncLoader.local;
  let resolved, loaded, importAttributes, key;
  try {
    // A hook can itself import modules. Dispatch on the current loader
    // thread in that case; a nested blocking request would deadlock.
    const request = { parentURL, importAttributes: attributes ?? {} };
    resolved = local ? await local({ name: 'resolve', key: id, ...request }) :
      asyncLoader.resolve(id, request);
    const { url, format } = resolved;
    importAttributes = resolved.importAttributes ?? attributes ?? {};
    if (!H.hasModule(url, false, typeKey(importAttributes)) && !virtual.has(url)) {
      key = JSON.stringify([url, importAttributes.type]);
      if (!loadingSources.has(key)) {
        const context = { format, importAttributes };
        loadingSources.set(key, local ? local({ name: 'load', key: url, ...context }) :
          asyncLoader.load(url, context));
      }
      loaded = loadingSources.get(key);
      if (local) {
        try { loaded = await loaded; }
        catch (err) { loadingSources.delete(key); throw err; }
      }
    }
  } catch (err) {
    if (err?.code === 'ERR_ASYNC_LOADER_REQUEST_NEVER_SETTLED') return new Promise(() => {});
    throw err;
  }
  await undefined;
  const { url, format } = resolved;
  if (key) loadingSources.delete(key);
  const prior = preparedEntry;
  preparedEntry = url;
  moduleHints.set(url, { format, importAttributes, loaded });
  try { return H.importEntry(url); }
  finally {
    moduleHints.delete(url);
    preparedEntry = prior;
  }
}
R.dispatchAsyncImport = (resolve, reject, base, id, attributes) => {
  if ((!asyncLoader?.active && !asyncLoader?.local) || hooks.active || mockRegistry.size) return false;
  importWithLoader(base, id, attributes).then(resolve, reject);
  return true;
};
R.esmResolve = (id, base, attrs) => {
  // JS_LoadModule receives the canonical name for an already resolved
  // entry. Calling user hooks twice would redirect the entry again.
  if (id === base && (id === preparedEntry || id === R.entryPending || id === esmMain)) return id;
  const url = resolveImport(id, base, attrs);
  if (requiringESM.size && H.hasModule(url, true, R.esmImportType(url, attrs)))
    throw error('ERR_REQUIRE_CYCLE_MODULE',
      'Cannot import Module ' + id + ' in a cycle. (from ' + fromURL(base) + ')');
  if (requiringESM.size && url.startsWith('file:')) {
    const hit = cache[fromURL(url)];
    if (hit && !hit.loaded && !requiringESM.has(hit) && !cjsTranslations.get(hit)?.pending)
      throw error('ERR_REQUIRE_CYCLE_MODULE',
        'Cannot import CommonJS Module ' + id + ' in a cycle. (from ' + fromURL(base) + ')');
  }
  const mock = mockRegistry.get(url);
  if (!mock) return url;
  const hint = moduleHints.get(url);
  moduleHints.delete(url);
  validateAttributes(url, mock.format === 'json' ? 'json' : 'module', hint?.importAttributes ?? attrs);
  if (mock.cache && mock.name) return mock.name;
  const name = 'node-mbt-mock:' + ++mockSerial;
  mockPayloads.set(name, mock);
  if (mock.cache) mock.name = name;
  return name;
};
R.importMeta = (meta, name) => {
  const url = moduleURL(name);
  if (url.protocol === 'file:') {
    const filename = filenameOf(url);
    meta.dirname = path.dirname(filename);
    meta.filename = filename;
  }
  meta.main = name === esmMain;
  if (!R.loaderThread) {
    meta.resolve = function resolve(specifier, parentURL) {
      if (typeof specifier === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
      const key = String(specifier);
      const parent = R.allowResolveParent ? parentURL ?? url.href : url.href;
      if (typeof parent !== 'string' && !(parent instanceof URL))
        throw R.invalidArgType('parentURL', 'string or an instance of URL', parent);
      try { return resolveImport(key, String(parent), undefined, true); }
      catch (err) {
        if ((err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'ERR_UNSUPPORTED_DIR_IMPORT') &&
            err.url) return err.url;
        throw err;
      }
    };
  }
  meta.url = url.href;
};
// Node uses the resolved import type (including hook overrides) alongside
// the URL as the module map key. The implicit type is JavaScript.
function typeKey(attrs) {
  const type = attrs?.type;
  return type === 'javascript' || type == null ? undefined : type;
}
R.esmImportType = (name, attrs) => typeKey(moduleHints.get(name)?.importAttributes ?? attrs);
R.validateCachedImport = name => { moduleHints.delete(name); };

function validateAttributes(url, format, attributes = Object.create(null)) {
  function unsupported(key) {
    const location = url === undefined ? '' : ' in ' + url;
    throw error('ERR_IMPORT_ATTRIBUTE_UNSUPPORTED', 'Import attribute "' + key +
      '" with value "' + attributes[key] + '" is not supported' + location, TypeError);
  }
  const keys = Object.keys(attributes);
  for (let i = 0; i < keys.length; i++) if (keys[i] !== 'type') unsupported(keys[i]);
  let expected;
  if (format === 'json' || (R.importText && format === 'text')) expected = format;
  else if (!['module', 'commonjs', 'builtin', 'wasm'].includes(format)) return true;
  if (!own(attributes, 'type')) {
    if (expected) throw error('ERR_IMPORT_ATTRIBUTE_MISSING',
      'Module "' + url + '" needs an import attribute of "type: ' + expected + '"', TypeError);
    return true;
  }
  const actual = attributes.type;
  if (typeof actual !== 'string') throw R.invalidArgType('type', 'string', actual);
  if (actual === expected) return true;
  if (actual !== 'json' && !(R.importText && actual === 'text')) unsupported('type');
  throw error('ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE',
    'Module "' + url + '" is not of type "' + actual + '"', TypeError);
}
function textExports(source) {
  R.internalUtil?.emitExperimentalWarning('Text import');
  return { default: typeof source === 'string' ? source : new TextDecoder().decode(source) };
}
function parseJSON(source, location) {
  try { return JSON.parse(source.replace(/^\uFEFF/, '')); }
  catch (e) { e.message = location + ': ' + e.message; throw e; }
}

function dataFormat(url) {
  const mime = /^data:([^/]+\/[^;,]+)(?:;[^,]*)?,/.exec(url)?.[1];
  if (/^\s*(?:text|application)\/javascript\s*$/i.test(mime)) return 'module';
  if (mime === 'application/json') return 'json';
  if (R.importText && /^\s*text\/plain\s*$/i.test(mime)) return 'text';
  return null;
}

function dataPayload(name, attributes, format) {
  const decoded = R.decodeDataURL(name);
  if (!decoded)
    throw Object.assign(error('ERR_INVALID_URL', 'Invalid URL', TypeError), { input: name });
  const source = Buffer.from(decoded.body);
  format ??= R.importText && attributes?.type === 'text' ? 'text' : dataFormat(name);
  validateAttributes(name, format, attributes);
  return { __proto__: null, format, responseURL:name, source };
}
function unknownModuleFormat(name, format) {
  const mime = name.startsWith('data:') ? /^data:([^/]+\/[^;,]+)/.exec(name)?.[1] ?? null : undefined;
  return error('ERR_UNKNOWN_MODULE_FORMAT',
    'Unknown module format: ' + (format ?? mime) + ' for URL ' + name, RangeError);
}
function unsupportedScheme(url) {
  return error('ERR_UNSUPPORTED_ESM_URL_SCHEME',
    'Only URLs with a scheme in: file, data, and node are supported by the default ESM loader. ' +
    "Received protocol '" + new URL(url).protocol + "'");
}
function defaultESM(url, context, asyncHooks = false) {
  const attrs = context.importAttributes ?? Object.create(null);
  let { source, format } = context;
  if (url.startsWith('node:')) {
    source = null;
    format ??= 'builtin';
  } else {
    if (!url.startsWith('data:') && !url.startsWith('file:')) throw unsupportedScheme(url);
    if (format === 'addon') source = null;
    else if (!asyncHooks || format !== 'commonjs') {
      // A hook can redirect to another URL while supplying its source.
      // Don't open a file or decode a data payload when it already has one.
      if (url.startsWith('data:')) {
        if (source == null) return dataPayload(url, attrs, format);
        format ??= R.importText && attrs.type === 'text' ? 'text' : dataFormat(url);
      } else {
        const file = fromURL(url);
        source ??= R.builtins.fs.readFileSync(file);
        format ??= defaultFormat(url, true, attrs);
        if (format === undefined)
          throw error('ERR_UNKNOWN_FILE_EXTENSION', 'Unknown file extension "' + path.extname(file) +
            '" for ' + file, TypeError);
        if (format === null) {
          const code = typeof source === 'string' ? source : new TextDecoder().decode(source);
          format = isModule(file, code) ? 'module' : 'commonjs';
        }
      }
      if (asyncHooks && format === 'commonjs') source = null;
    }
  }
  validateAttributes(url, format, attrs);
  return { __proto__: null, format, responseURL:url, source };
}
function runPreloads(preloads) {
  if (!preloads?.length) return;
  const preload = new Module(path.resolve('internal-preload'));
  preload.id = 'internal/preload';
  for (const id of preloads) Module._load(id, preload);
}
function startLoaderThread() {
  return asyncLoader.serve({
    preload: runPreloads,
    resolve(key, context) {
      const parent = context.parentURL ?? pathToFileURL(path.resolve('[eval]')).href;
      return resolveESMInfo(key, parent, false, context);
    },
    load(url, context) {
      return defaultESM(url, context, true);
    },
    async importHook(url) {
      R.entryPending = url;
      try { return await H.importEntry(url); }
      finally { R.entryPending = false; }
    },
  });
}
function builtinExports(value) {
  const exports = Object.create(null);
  exports.default = value;
  if (value != null && (typeof value === 'object' || typeof value === 'function')) {
    for (const key of Object.keys(value)) {
      if (key !== 'default' && key !== 'module.exports') exports[key] = value[key];
    }
  }
  return exports;
}

// Keep the location out of the public Error object's own properties.
const moduleDiagnostics = new WeakMap();
R.esmPackageHint = url => {
  if (!url.startsWith('file:')) return;
  const file = fromURL(url);
  if (!file.endsWith('.js')) return;
  const scope = nearestPackage(file);
  if (scope?.data.type !== 'module') return;
  return "\nThis file is being treated as an ES module because it has a '.js' file extension and '" +
    scope.path + "' contains \"type\": \"module\". To treat it as a CommonJS script, rename it to use the '.cjs' file extension.";
};
R.moduleDiagnostic = err => {
  const context = moduleDiagnostics.get(err);
  if (!context || typeof context === 'string') return context;
  const { url, source } = context;
  // Never open a path from a guest stack. Only display the source the
  // loader received for this URL, and only when reporting an uncaught error.
  if (typeof err.stack !== 'string') return;
  for (const frame of err.stack.split('\n')) {
    const position = frame.indexOf(url + ':');
    if (position < 0) continue;
    const location = frame.slice(position + url.length + 1).match(/^(\d+):(\d+)\)?$/);
    if (!location) continue;
    const line = Number(location[1]);
    const text = source.split(/\r\n|[\n\r\u2028\u2029]/)[line - 1];
    if (!text) return;
    const prefix = text.slice(0, Number(location[2]) - 1).replace(/[^\t]/g, ' ');
    const unexpected = err instanceof SyntaxError && /^Unexpected identifier '([^']+)'$/.exec(err.message);
    const width = unexpected ? unexpected[1].length : 1;
    return url + ':' + line + '\n' + text + '\n' + prefix + '^'.repeat(width) + '\n\n';
  }
};
R.missingCJSExport = (specifier, key, url, source, line) => {
  if (process.sourceMapsEnabled) return;
  const text = source?.split(/\r\n|[\n\r\u2028\u2029]/)[line - 1];
  const clause = text?.match(/\{[^{}]*\}/)?.[0];
  let message = "Named export '" + key + "' not found. The requested module '" + specifier +
    "' is a CommonJS module, which may not support all module.exports as named exports.\n" +
    "CommonJS modules can always be imported via the default export, for example using:\n\n" +
    "import pkg from '" + specifier + "';\n";
  if (clause) message += 'const ' + clause.replace(/\s+as\s+/g, ': ') + ' = pkg;\n';
  const err = new SyntaxError(message);
  if (text) {
    const index = text.indexOf(key);
    const marker = index < 0 ? '' : ' '.repeat(index) + '^'.repeat(key.length) + '\n';
    moduleDiagnostics.set(err, url + ':' + line + '\n' + text + '\n' + marker);
  }
  throw err;
};

function prepareCommonJS(file, source, loaded) {
  let mod = cache[file];
  const prior = mod && cjsTranslations.get(mod);
  if (prior) return mod;
  const pending = !mod;
  if (pending) cache[file] = mod = new Module(file);
  // The opt-in bridge replaces the entire module. Its exports come from
  // the adapter, not the original file (which would load a native addon).
  const compat = compatForSource(file, loaded);
  const api = compat && createDshRequireBuiltinExports(compat);
  const [direct, requests] = api ? [Object.keys(api), []] : H.cjsExports(source);
  const names = new Set(direct);
  // Publish local names before descending into re-exports. A cycle must
  // see the same record and a partially populated set of declared names.
  cjsTranslations.set(mod, {
    names, pending, compat, api,
    source: pending ? source : undefined,
    loaded: pending ? loaded : undefined,
  });
  for (const id of requests) {
    let info;
    try { info = resolveCJS(id, mod); }
    catch { continue; } // The actual require() may be conditional.
    if (info.url.startsWith('node:')) continue;
    const format = info.format ?? defaultFormat(info.url, false);
    if (format && format !== 'commonjs' && format !== 'commonjs-typescript') continue;
    let forwarded = cjsTranslations.get(cache[info.file]);
    if (!forwarded) {
      const result = hooks.load(info.url, format, info.importAttributes, false, defaultCJS);
      const child = lowerTyped(info.file, { ...result, url:info.url });
      if (child.source == null || (child.format && child.format !== 'commonjs')) continue;
      const target = prepareCommonJS(info.file, child.source, hooks.active || typedFormat(info.file) ? child : undefined);
      forwarded = cjsTranslations.get(target);
    }
    for (const key of forwarded.names) names.add(key);
  }
  return mod;
}

// Linking needs the *declared* CJS names, even for a property that is
// never assigned. Run the wrapper only at evaluation time, then snapshot
// named bindings while preserving the identity of the default export.
function commonJSBindings(name, file, source, loaded) {
  const mod = prepareCommonJS(file, source, loaded);
  const translation = cjsTranslations.get(mod);
  const entries = Object.create(null);
  for (const key of translation.names) entries[key] = undefined;
  entries.default = entries['module.exports'] = undefined;
  return [entries, table => {
    let value = mod.exports;
    if (!mod.loaded) {
      if (cache[file] !== mod) throw error('ERR_INTERNAL_ASSERTION',
        'This is caused by either a bug in Node.js or incorrect usage of Node.js internals.\n' +
        'Please open an issue with this stack trace at https://github.com/nodejs/node/issues\n');
      // Hooks already ran during translation. A patched Module._load may
      // supply exports without ever invoking the underlying loader.
      if (name === esmMain) translation.entryURL = name;
      const options = { __proto__: null, shouldSkipModuleHooks:true };
      if (loaded && hooks.active) {
        options.resolved = { __proto__: null, filename:file, format:loaded.format, url:name };
        options.source = source;
      }
      value = loaded?.custom ? loadFile(file, undefined, name === esmMain, loaded) :
        Module._load(file, undefined, name === esmMain, options);
      if (!mod.loaded) {
        mod.exports = value;
        mod.loaded = true;
        translation.pending = false;
        translation.source = translation.loaded = undefined;
      }
    }
    table.default = table['module.exports'] = value;
    for (const key of translation.names) {
      if (key === 'default' || key === 'module.exports') continue;
      if (value == null) throw new TypeError('Cannot convert undefined or null to object');
      if (!own(value, key)) continue;
      try { table[key] = value[key]; }
      catch { /* A throwing getter leaves the named import undefined. */ }
    }
  }, !loaded?.typedSource];
}
R.esmPayload = (name, attributes) => {
  const payload = payloadFor(name, attributes);
  if (typeof payload === 'string') R.cacheSourceMap?.(name, payload, null, virtual.has(name));
  return payload;
};
function payloadFor(name, attributes) {
  const mock = mockPayloads.get(name);
  if (mock) {
    mockPayloads.delete(name);
    const {format, url, bindings} = mock;
    // CommonJS mocks still have to construct module.exports even for import().
    if (format === 'commonjs' || format === 'commonjs-typescript' ||
        (format === null && !isModule(fromURL(url)))) {
      const value = mockCJS(mock);
      return { ...bindings, default:value, 'module.exports':value };
    }
    return bindings;
  }
  const hint = moduleHints.get(name);
  moduleHints.delete(name);
  if (sourceOverrides.has(name)) return sourceOverrides.get(name);
  if (virtual.has(name)) {
    validateAttributes(name, 'module', attributes);
    return virtual.get(name);
  }
  if (hasESMHooks() || hint) {
    attributes = hint?.importAttributes ?? attributes ?? Object.create(null);
    const format = hint ? hint.format : defaultFormat(name, true, attributes);
    const fallback = hint?.loaded ? () => hint.loaded : asyncLoader?.active ? asyncLoader.load : defaultESM;
    let loaded = hooks.load(name, format, attributes, true, fallback);
    // Async hooks can omit the source for delegated CommonJS. Translators
    // that consume text require a source even when load short-circuited.
    if (loaded.source == null && ['module', 'json', 'text', 'module-typescript'].includes(loaded.format))
      throw error('ERR_INVALID_RETURN_PROPERTY_VALUE',
        'Expected string, array buffer, or typed array to be returned for the "source" from the "load" hook but got ' +
        String(loaded.source) + '.', TypeError);
    loaded = lowerTyped(fromURL(name), {...loaded, url:name});
    const effective = loaded.format;
    if (effective === 'text') return textExports(loaded.source);
    if (effective === 'builtin') return builtinTable(name);
    if (effective === 'json') {
      const url = new URL(name);
      const data = url.protocol === 'file:' && !url.search && !url.hash ?
        loadFile(fromURL(name), null, false, {...loaded, url:name}) : parseJSON(loaded.source, url.protocol === 'file:' ? fromURL(name) : name);
      return {default:data};
    }
    if (effective === 'module') return loaded.source;
    if (effective === 'commonjs') {
      const file = fromURL(name);
      const custom = asyncLoader?.active && loaded.source != null;
      if (loaded.source == null && name.startsWith('file:')) loaded.source = R.readText(file);
      return commonJSBindings(name, file, loaded.source, {...loaded, url:name, custom});
    }
    throw unknownModuleFormat(name, effective);
  }
  if (name.startsWith('data:')) {
    const payload = dataPayload(name, attributes);
    if (payload.format == null) throw unknownModuleFormat(name, payload.format);
    if (payload.format === 'text') return textExports(payload.source);
    if (payload.format === 'json') return {default:parseJSON(payload.source.toString(), name)};
    return payload.source.toString();
  }
  if (name.startsWith('node:')) {
    validateAttributes(name, 'builtin', attributes);
    return builtinTable(name);
  }
  const url = moduleURL(name);
  if (url.protocol !== 'file:') throw unsupportedScheme(url);
  const file = filenameOf(url);
  if (R.importText && attributes?.type === 'text') {
    validateAttributes(name, 'text', attributes);
    return textExports(moduleReadFile(file));
  }
  const ext = path.extname(file);
  const ts = typedFormat(file);
  if (ts) {
    validateAttributes(name, ts, attributes);
    const loaded = lowerTyped(file, {url:name, format:ts, source:readModuleText(file)});
    if (loaded.format === 'module') return loaded.source;
    return commonJSBindings(name, file, loaded.source, loaded);
  }
  if (!['', '.mjs', '.js', '.cjs', '.json'].includes(ext))
    throw error('ERR_UNKNOWN_FILE_EXTENSION', 'Unknown file extension "' + ext + '" for ' + file, TypeError);
  validateAttributes(name, ext === '.json' ? 'json' : 'module', attributes);
  if (ext === '.json') {
    if (url.search || url.hash) return {default:parseJSON(readModuleText(file), file)};
    // ESM loads the source even if the CommonJS JSON object is cached.
    const loaded = ownedLayer(file) ? {url:name, format:'json', source:readModuleText(file)} : undefined;
    return {default:loadFile(file, null, false, loaded)};
  }
  const source = readModuleText(file);
  if (isModule(file, source)) return source;
  return commonJSBindings(name, file, source);
}

// Only command-line evaluation exposes the built-in modules as lazy globals.
// A program reading its source from stdin still has normal module scope.
function exposeEvalBuiltins() {
  for (const name of Module.builtinModules) {
    if (name.startsWith('_') || name.includes('/') || own(globalThis, name)) continue;
    Object.defineProperty(globalThis, name, {
      configurable:true,
      get() { return useBuiltin(name); },
      set(value) {
        Object.defineProperty(globalThis, name, {value, writable:true, enumerable:true, configurable:true});
      },
    });
  }
}
// The option table retains a signed long. The engine gets only the
// low 32 bits, even if the public option value has lost number precision.
// Worker environment options do not go through a second engine parser.
function parseStackLimit(raw, worker) {
  const match = /^[\t-\r ]*([+-]?)([0-9]+)/.exec(raw);
  if (!worker && (!match || match[0].length !== raw.length)) return false;
  const digits = (match?.[2] ?? '').replace(/^0+/, '');
  const magnitude = digits.length > 19 ? 1n << 63n : BigInt(digits || '0');
  const signed = match?.[1] === '-' ? -magnitude : magnitude;
  const value = signed > 0x7fffffffffffffffn ? 0x7fffffffffffffffn :
    signed < -0x8000000000000000n ? -0x8000000000000000n : signed;
  R.stackTraceLimit = Number(value);
  R.exitTraceLimit = Number(BigInt.asIntN(32, value));
  return true;
}
R.start = () => {
  if (!R.workerExecArgv && R.loadStartupEnv) {
    R.loadStartupEnv(H.argv.slice(1));
    R.captureStartupOptions?.();
  }
  R.redirectWarnings = process.env.NODE_REDIRECT_WARNINGS;
  R.pendingDeprecation = process.env.NODE_PENDING_DEPRECATION === '1';
  R.preserveSymlinks = process.env.NODE_PRESERVE_SYMLINKS === '1';
  R.preserveSymlinksMain = process.env.NODE_PRESERVE_SYMLINKS_MAIN === '1';
  const environment = R.workerEnvironmentFlags ?? R.environmentOptions();
  const args = [...environment, ...H.argv.slice(1)];
  const exe = process.execPath;
  let print = false, check = false, interactive = false, source, inputType, vfsLoad;
  let vfsLoads = 0;
  const preloads = [], imports = [], conditions = [], loaders = [];
  let test = false, tracing = false, categories, tracePattern;
  const options = { namePatterns: [], skipPatterns: [], execArgv: [] };
  function parameter(arg) {
    const eq = arg.indexOf('=');
    if (eq !== -1) return arg.slice(eq + 1);
    if (!args.length) {
      console.error('node-mbt: ' + arg + ' requires an argument');
      process.exit(9);
    }
    const value = args.shift();
    process.execArgv.push(value);
    return value;
  }
  while (args.length) {
    const arg = args[0];
    if (arg === '--') { args.shift(); break; }
    if (arg === '-' || !arg.startsWith('-')) break;
    process.execArgv.push(args.shift());
    if (arg === '-v' || arg === '--version') {
      console.log('node.mbt ' + process.versions.node_mbt + ' (QuickJS ' + process.versions.quickjs + ')');
      return;
    }
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node-mbt [options] [script [args...]] | -e code | -p expression | -');
      console.log('  -c, --check                 check syntax without running the script');
      console.log('  -i, --interactive           enter the JavaScript REPL');
      console.log('  -r, --require module        preload a CommonJS module');
      if (R.loadStartupEnv) {
        console.log('  --env-file=file            load environment variables from file');
        console.log('  --env-file-if-exists=file  load variables if file exists');
      }
      if (R.enableVfs) {
        console.log('  --experimental-vfs          enable the virtual file system');
        console.log('  --vfs-load=source           run a mounted directory or archive');
      }
      if (R.installPackageMap) console.log('  --experimental-package-map=file  resolve dependencies from a package map');
      console.log('  --import module             preload an ECMAScript module');
      console.log('  -C, --conditions name       add a package resolution condition');
      console.log('  --input-type=module|commonjs');
    console.log('  --test [files...]           run test files in separate processes');
      console.log('  --test-reporter=spec|tap|dot   --test-name-pattern=pattern');
      return;
    }
    if (arg === '-p' || arg === '--print' || arg.startsWith('--print=')) {
      print = true;
      if (!arg.includes('=') && args.length && !args[0].startsWith('-')) {
        source = parameter(arg);
        if (source.startsWith('\\-')) source = source.slice(1);
      }
      continue;
    }
    if (arg === '-pe' || arg === '-e' || arg === '--eval' || arg.startsWith('--eval=')) {
      if (arg === '-pe') print = true;
      source = parameter(arg);
      continue;
    }
    if (arg === '--input-type' || arg.startsWith('--input-type=')) {
      inputType = parameter(arg);
      if (!['module','commonjs','module-typescript','commonjs-typescript'].includes(inputType))
        throw error('ERR_INPUT_TYPE_NOT_ALLOWED', 'Invalid --input-type');
      continue;
    }
    const key = arg.split('=', 1)[0];
    if (R.isEnvFileOption?.(key.replaceAll('_', '-'))) {
      const missing = arg.includes('=') ? arg.indexOf('=') === arg.length - 1 :
        !args.length || args[0].startsWith('-');
      if (missing) {
        process.stderr.write(exe + ': ' + arg + ' requires an argument\n');
        return process.exit(9);
      }
      parameter(arg);
      continue;
    }
    if (asyncLoader && ['--loader', '--experimental-loader'].includes(key.replaceAll('_', '-'))) {
      const value = parameter(arg);
      loaders.push(value);
      options.execArgv.push(key + '=' + value);
      continue;
    }
    const startArg = process.execArgv.length - 1;
    if (R.networkOption?.(key.replaceAll('_', '-'), arg, parameter)) {
      options.execArgv.push(...process.execArgv.slice(startArg));
      continue;
    }
    if (key === '--unhandled-rejections') {
      const mode = parameter(arg);
      if (!R.rejectionPolicy.valid(mode)) {
        console.error(exe + ': invalid value for --unhandled-rejections');
        process.exit(9);
      }
      R.rejectionMode = mode;
      options.execArgv.push(key + '=' + mode);
      continue;
    }
    if (key === '--require' || key === '-r' || key === '--import' || key === '--conditions' || key === '-C') {
      const value = parameter(arg);
      if (key === '-r' || key === '--require') preloads.push(value);
      else if (key === '--import') imports.push(value);
      else { conditions.push(value); R.condition(value, true); hooks.condition(value); }
      if (arg.includes('=')) options.execArgv.push(arg);
      else options.execArgv.push(arg, value);
      continue;
    }
    if (key === '--stack-size' || key === '--stack_size') {
      const value = parameter(arg);
      const kib = Number(value);
      if (!Number.isInteger(kib) || kib < 64 || kib > 4096)
        throw error('ERR_OUT_OF_RANGE', 'Invalid stack size', RangeError);
      // Worker stacks have a separate native allocation and resource limit.
      if (!H.workerState) H.setStackLimit(kib * 1024);
      options.execArgv.push(key + '=' + value);
      continue;
    }
    if (key === '--max-old-space-size' || key === '--max_old_space_size') {
      const value = parameter(arg);
      const size = Number(value) * 1024 * 1024;
      if (!Number.isSafeInteger(size) || size <= 0) throw error('ERR_OUT_OF_RANGE', 'Invalid heap limit', RangeError);
      H.setHeapLimit(size);
      options.execArgv.push(key + '=' + value);
      continue;
    }
    if (arg === '--expose-gc' || arg === '--expose_gc') {
      R.exposeGC = true;
      Object.defineProperty(globalThis, 'gc', { value: function gc(config = undefined) {
        if (config?.execution === 'async') return new Promise(resolve => setImmediate(() => {
          H.gc();
          resolve();
        }));
        H.gc();
      }, enumerable:true, writable:true, configurable:false });
      options.execArgv.push(arg);
      continue;
    }
    if (key === '--localstorage-file') {
      R.localStorageFile = parameter(arg);
      options.execArgv.push(key + '=' + R.localStorageFile);
      continue;
    }
    if (arg === '--no-webstorage' || arg === '--webstorage') {
      R.webStorageEnabled = arg === '--webstorage';
      options.execArgv.push(arg);
      continue;
    }
    const normalized = key.replaceAll('_', '-');
    if (normalized === '--no-trace-require-module' || normalized === '--no-experimental-package-map') {
      console.error(process.argv0 + ': ' + normalized + ' is an invalid negation because it is not a boolean option');
      return process.exit(9);
    }
    if (normalized === '--trace-require-module' ||
        (R.installPackageMap && normalized === '--experimental-package-map')) {
      if (arg.endsWith('=') && arg.indexOf('=') === arg.length - 1 ||
          (!arg.includes('=') && (!args.length || args[0].startsWith('-')))) {
        console.error(process.argv0 + ': ' + arg + ' requires an argument');
        return process.exit(9);
      }
      const value = parameter(arg);
      if (normalized === '--experimental-package-map') R.packageMapPath = value;
      else R.traceRequireModule = value;
      options.execArgv.push(normalized + '=' + value);
      continue;
    }
    if (normalized === '--title') {
      if (arg === '--title=' || (!arg.includes('=') && (!args.length || args[0].startsWith('-')))) {
        console.error(process.argv0 + ': ' + arg + ' requires an argument');
        return process.exit(9);
      }
      R.startupTitle = parameter(arg);
      options.execArgv.push('--title=' + R.startupTitle);
      continue;
    }
    if (normalized === '--stack-trace-limit') {
      const raw = arg.includes('=') ? parameter(arg) : undefined;
      if (raw === '') {
        console.error(process.argv0 + ': ' + arg + ' requires an argument');
        return process.exit(9);
      }
      if (raw === undefined || !parseStackLimit(raw, R.workerExecArgv !== undefined)) {
        console.error('Error: illegal value for flag ' + arg + ' of type int');
        console.error('Try --help for options');
        console.error(process.argv0 + ': bad option: ' + arg);
        return process.exit(9);
      }
      options.execArgv.push(arg);
      continue;
    }
    if (normalized === '--harmony-import-attributes' || normalized === '--js-source-phase-imports') {
      options.execArgv.push(arg);
      continue;
    }
    const feature = R.featureSwitches.get(normalized);
    if (feature) {
      R[feature] = !normalized.startsWith('--no-');
      options.execArgv.push(arg);
      continue;
    }
    if (['--experimental-eventsource','--no-experimental-eventsource',
         '--experimental-websocket','--no-experimental-websocket'].includes(arg)) {
      const enabled = !arg.startsWith('--no-');
      if (arg.endsWith('eventsource')) R.eventSourceEnabled = enabled;
      else R.webSocketEnabled = enabled;
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--experimental-test-module-mocks') {
      R.enableModuleMocks();
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--trace-events-enabled') {
      tracing = true;
      options.execArgv.push(arg);
      continue;
    }
    if (key === '--trace-event-categories' || key === '--trace-event-file-pattern') {
      const value = parameter(arg);
      if (key === '--trace-event-categories') categories = value;
      else tracePattern = value;
      options.execArgv.push(key + '=' + value);
      continue;
    }
    if (key.replaceAll('_', '-') === '--vfs-load') {
      if (!R.mountVfsSource) R.unsupported(arg);
      if (arg.includes('=') ? arg === key + '=' : !args.length || args[0].startsWith('-')) {
        process.stderr.write(process.argv0 + ': ' + arg + ' requires an argument\n');
        return process.exit(9);
      }
      vfsLoad = parameter(arg);
      vfsLoads++;
      continue;
    }
    if (arg === '--experimental-vfs' || arg === '--no-experimental-vfs') {
      if (!R.enableVfs) R.unsupported(arg);
      R.enableVfs(arg === '--experimental-vfs');
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--experimental-stream-iter') {
      if (!R.enableStreamIter) R.unsupported('--experimental-stream-iter');
      R.enableStreamIter();
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--experimental-strip-types' || arg === '--strip-types') {
      R.stripTypes = true;
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--no-experimental-strip-types' || arg === '--no-strip-types') {
      R.stripTypes = false;
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--no-node-snapshot') {
      // Each QuickJS realm always starts from source.
      options.execArgv.push(arg);
      continue;
    }
    if (key === '--redirect-warnings' || key === '--redirect_warnings') {
      const value = parameter(arg);
      R.redirectWarnings = value;
      options.execArgv.push('--redirect-warnings=' + value);
      continue;
    }
    if (key === '--disable-warning' || key === '--disable_warning') {
      const value = parameter(arg);
      R.warningFilter.add(value);
      options.execArgv.push(key + '=' + value);
      continue;
    }
    if (arg === '--jitless') {
      delete globalThis.WebAssembly;
      R.jitless = true;
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--enable-source-maps' || arg === '--no-enable-source-maps') {
      process.setSourceMapsEnabled(arg === '--enable-source-maps');
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--experimental-strip-private-modules' || arg === '--no-experimental-strip-private-modules') {
      R.stripPrivate = !arg.startsWith('--no-');
      options.execArgv.push(arg);
      continue;
    }
    if (/^--(?:no-)?(?:experimental-)?require-module$/.test(arg)) {
      R.requireModule = !arg.startsWith('--no-');
      R.condition('module-sync', R.requireModule);
      options.execArgv.push(arg);
      continue;
    }
    if (key === '--zero-fill-buffers' || key === '--no-zero-fill-buffers') {
      R.zeroFillBuffers = key === '--zero-fill-buffers';
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--no-addons' || arg === '--addons') {
      R.noAddons = arg === '--no-addons';
      R.condition('node-addons', !R.noAddons);
      hooks.setAddons(!R.noAddons);
      options.execArgv.push(arg);
      continue;
    }
    if (key === '--node-mbt-compat') {
      const value = parameter(arg);
      if (value !== 'dsh') {
        console.error(exe + ': invalid value for --node-mbt-compat: ' + value);
        process.exit(9);
      }
      R.compatDsh = true;
      options.execArgv.push(key + '=' + value);
      continue;
    }
    if (key === '--node-mbt-compat-trace') {
      const value = parameter(arg);
      R.compatTraceFile = value;
      options.execArgv.push(key + '=' + value);
      continue;
    }
    if (arg === '--test') { test = true; continue; }
    if (arg === '-i' || arg === '--interactive') { interactive = true; continue; }
    if (R.testOption?.(options, key, arg, parameter)) continue;
    if (arg === '-c' || arg === '--check') { check = true; continue; }
    if (arg === '--expose-internals') {
      R.exposeInternals = true;
      R.exposeStreams?.();
      R.exposeFs?.();
      R.exposeVfs?.();
      R.builtins['internal/modules/package_json_reader'] = packageJsonReader;
      R.builtins['internal/modules/esm/resolve'] = getCompatInternal('internal/modules/esm/resolve');
      R.builtins['internal/modules/esm/assert'] = { validateAttributes, kImplicitTypeAttribute: 'javascript' };
      R.builtins['internal/modules/helpers'] = getCompatInternal('internal/modules/helpers');
      R.builtins['internal/util'] = R.internalUtil;
      R.builtins['internal/encoding'] = R.internalEncoding;
      R.builtins['internal/webidl'] = R.internalWebIDL;
      if (R.internalInspect) R.builtins['internal/util/inspect'] = R.internalInspect;
      if (R.readlineUtils) R.builtins['internal/readline/utils'] = R.readlineUtils;
      R.builtins['internal/event_target'] = R.internalEventTarget;
      R.builtins['internal/data_url'] = { dataURLProcessor: R.dataURLProcessor };
      R.builtins['internal/worker'] = R.internalWorker;
      R.builtins['internal/navigator'] = R.internalNavigator;
      if (R.internalCryptoUtil) R.builtins['internal/crypto/util'] = R.internalCryptoUtil;
      if (R.testUtils) R.builtins['internal/test_runner/utils'] = R.testUtils;
      if (R.testSnapshot) R.builtins['internal/test_runner/snapshot'] = R.testSnapshot;
      if (R.testTagFilter) R.builtins['internal/test_runner/tag_filter'] = R.testTagFilter;
      R.builtins['internal/timers'] = R.internalTimers;
      R.builtins['internal/async_context_frame'] = R.contextFrame;
      R.builtins['internal/async_hooks'] = R.internalAsyncHooks;
      R.builtins['internal/linkedlist'] = R.timerLinks;
      continue;
    }
    if (/^--(?:no[-_])?trace[-_]sync[-_]io$/.test(key)) {
      R.enableSyncIOTrace = !/^--no[-_]/.test(key);
      options.execArgv.push(arg);
      continue;
    }
    if (/^--(?:no-)?trace-(?:warnings|deprecation)$/.test(arg)) {
      const property = arg.endsWith('warnings') ? 'traceProcessWarnings' : 'traceDeprecation';
      if (arg.startsWith('--no-')) delete process[property];
      else process[property] = true;
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--no-warnings' || arg === '--warnings') { R.noWarnings = arg === '--no-warnings'; options.execArgv.push(arg); continue; }
    if (/^--(?:no[-_])?throw[-_]deprecation$/.test(key)) {
      if (!/^--no[-_]/.test(key)) process.throwDeprecation = true;
      else delete process.throwDeprecation;
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--no-deprecation' || arg === '--deprecation') {
      if (arg === '--no-deprecation') process.noDeprecation = true;
      else delete process.noDeprecation;
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--pending-deprecation' || arg === '--no-pending-deprecation') {
      R.pendingDeprecation = arg === '--pending-deprecation';
      options.execArgv.push(arg); continue;
    }
    console.error('node-mbt: bad option: ' + arg);
    process.exit(9);
  }
  if (R.traceRequireModule && !['all', 'no-node-modules'].includes(R.traceRequireModule)) {
    console.error(process.argv0 + ': invalid value for --trace-require-module');
    return process.exit(9);
  }
  const vfsMain = vfsLoad !== undefined && !R.workerExecArgv;
  if (vfsMain && (!R.builtins.vfs || vfsLoads > 1)) {
    if (!R.builtins.vfs) process.stderr.write(process.argv0 + ': --vfs-load requires --experimental-vfs\n');
    if (vfsLoads > 1) process.stderr.write(process.argv0 + ': --vfs-load may only be given once\n');
    return process.exit(9);
  }
  if (check && source !== undefined) {
    console.error(exe + ': either --check or --eval can be used, not both');
    return process.exit(9);
  }
  if (R.loaderThread) {
    R.noWarnings = R.loaderThread.noWarnings;
    R.preserveSymlinks = R.loaderThread.preserveSymlinks;
    R.preserveSymlinksMain = R.loaderThread.preserveSymlinksMain;
    R.packageMapPath = R.loaderThread.packageMapPath;
    R.importText = R.loaderThread.importText;
    R.sqliteEnabled = R.loaderThread.sqliteEnabled;
  }
  // Hide the public binding only after processing the environment and CLI.
  if (R.sqliteEnabled === false) delete R.builtins.sqlite;
  if (R.packageMapPath) R.installPackageMap(R.packageMapPath, moduleReadFile, error);
  // The shared loader also runs in the read-only browser host, which has
  // no native process warning printer. Install it only on supporting hosts.
  R.installWarnings?.();
  if (environment.length) process.execArgv.splice(0, environment.length);
  if (R.workerExecArgv) process.execArgv = R.workerExecArgv;
  // CLI option errors terminate before an environment can trace its exit.
  R.optionsParsed = true;
  if (!R.workerExecArgv && R.startupTitle) process.title = R.startupTitle;
  R.initialErrorLimit ??= R.exitTraceLimit ?? 10;
  if (R.exitTraceLimit !== undefined || R.workerExecArgv) Error.stackTraceLimit = R.initialErrorLimit;
  if (R.exposeInternals) {
    // Worker eval uses a synthetic -e internally, independent of the caller's
    // CLI invocation. Only inherited options carry the parent invocation.
    R.invocation ??= R.workerExecArgv ? { eval: '', print: false, check: false, interactive: false } :
      { eval: source ?? '', print, check, interactive };
    R.builtins['internal/modules/esm/get_format'] = esmFormats ??= makeFormatAPI();
    R.builtins['internal/options'] = R.internalOptions({
      conditions, preloads, imports, loaders, inputType, invocation: R.invocation, vfsLoad, isolation: options.isolation,
    });
  }
  R.installTracing?.(tracing, categories, tracePattern);
  R.installWebStorage?.();
  R.installWebEvents?.();
  if (R.navigatorEnabled !== false) R.installNavigator?.();
  // Worker inheritance uses the parsed startup arguments, even if a preload
  // later replaces process.execArgv or mutates it in place.
  R.workerStartFlags = process.execArgv.slice();
  if (R.globalSearchPaths) Module._initPaths();
  else Module.globalPaths = [];
  if (R.vmModules) R.installVmModules?.();
  if (R.loaderThread) return startLoaderThread();
  if (R.webWorkerEnabled) R.installWebWorker?.();
  if (R.webWorkerEntry) {
    R.condition('worker', true);
    hooks.condition('worker');
  }
  if (test) {
    if (check || source !== undefined) throw error('ERR_INVALID_ARG_VALUE', '--test requires files or directories');
    options.preloads = preloads;
    options.imports = imports;
    return R.testCLI(args, options);
  }
  R.setupTestFile?.(options);
  // With a mounted entry all positionals belong to the application. Keep
  // those arguments untouched until the preloads have registered providers.
  const inline = vfsMain || !!R.workerEntryURL || source !== undefined || !args.length || args[0] === '-';
  // --entry-url keeps argv[1] exactly as supplied, including percent
  // escapes, query and fragment. --check still takes a filesystem path.
  const entryURL = R.entryURL && !R.workerExecArgv && !check && !inline;
  const entry = inline ? null : entryURL ? args.shift() : path.resolve(args.shift());
  process.argv = inline ? [exe, ...args] : [exe, entry, ...args];
  runFile = executeFile;
  R.loaderPreloads = preloads.slice();
  if (!check) runPreloads(preloads);
  if (entryURL) R.internalUtil?.emitExperimentalWarning('--entry-url');
  if (!check && loaders.length) asyncLoader.registerCLI(loaders, pathToFileURL('./').href);
  if (!check && imports.length) {
    const loadPreloads = async () => {
      try {
        for (const id of imports) {
          R.entryPending = R.esmResolve(id, path.resolve('[preload]'));
          await H.importEntry(R.entryPending);
        }
      } finally {
        R.entryPending = false;
      }
      execute();
    };
    // --entry-url emits its warning before ES module preloads run.
    if (entryURL) return process.nextTick(loadPreloads);
    return loadPreloads();
  } else return execute();
  function execute() {
    if (vfsLoad) {
      const root = R.mountVfsSource(vfsLoad, vfsMain);
      // Resolve a directory entry before choosing an ESM or CommonJS
      // execution path. The entry may be an async ES module.
      if (vfsMain && source === undefined && !check) return Module.runMain(root);
    }
    if (R.webWorkerEntry) return R.runWebWorker((url, source) => {
      virtual.set(url, source);
      return runEntry(url);
    });
    if (R.workerEntryURL) return runEntry(R.workerEntryURL);
    if (!check && inline && (interactive ||
        (!args.length && source === undefined && R.builtins.tty.isatty(0)))) {
      const external = process.env.NODE_REPL_EXTERNAL_MODULE;
      if (external) {
        Module._load(external, undefined, true);
        return;
      }
      if (inputType !== undefined) {
        console.error('Cannot specify --input-type for REPL');
        return process.exit(9);
      }
      console.log('Welcome to node.mbt ' + process.versions.node_mbt + ' (QuickJS ' + process.versions.quickjs + ').');
      console.log('Type ".help" for more information.');
      const session = R.builtins.repl.start({input:process.stdin, output:process.stdout, useGlobal:true,
        terminal:!!process.stdout.isTTY});
      if (source !== undefined) {
        const value = H.eval(strip(source), path.resolve('[eval]'), false);
        if (print) console.log(value);
      }
      session.once('exit', () => process.stdin.pause());
      return;
    }
    if (inline) {
      const isEval = source !== undefined;
      if (isEval) { process._eval = source; exposeEvalBuiltins(); }
      else source = R.readText('-');
      const label = isEval ? (R.workerExecArgv ? '[worker eval]' : '[eval]') : '[stdin]';
      const module = new Module(path.resolve(label));
      module.id = label;
      if (isEval && R.workerExecArgv) module.path = '.';
      if (inputType?.endsWith('-typescript')) {
        if (!R.stripTypes) throw error('ERR_INVALID_TYPESCRIPT_SYNTAX', 'Type stripping is disabled');
        source = R.typeScript.module(source, label);
        inputType = inputType.split('-')[0];
      } else if (!inputType && R.stripTypes && !check) {
        // Inline input is JavaScript first. Only parser rejection may start
        // a second parse. Retrying an evaluated input repeats side effects.
        try {
          // An ESM-only program is valid JavaScript even when the caller
          // disabled automatic selection of ESM for execution below.
          // Inline input has no package scope, even in a type:module directory.
          if (hasModuleSyntax(module.filename, source, false)) H.checkModule(source, module.filename);
          else H.eval(strip(source), module.filename, true);
        } catch (err) {
          if (!(err instanceof SyntaxError)) throw err;
          try { source = R.typeScript.module(source, label); }
          catch (typed) {
            if (typed instanceof SyntaxError) throw err;
            throw typed;
          }
        }
      }
      if (inputType === 'module' || (!inputType && R.detectModule && hasModuleSyntax(module.filename, source, false))) {
        if (print) throw error('ERR_EVAL_ESM_CANNOT_PRINT', 'Cannot print ESM output');
        const url = new URL('[eval1]', pathToFileURL('./')).href;
        virtual.set(url, source);
        if (check) H.checkModule(source, module.filename);
        else runEntry(url);
        return;
      }
      Object.assign(globalThis, { require: makeRequire(module), module, exports: module.exports,
                                 __dirname: '.', __filename: label });
      R.cacheSourceMap?.(module.filename, source, module, true);
      if (inputType === 'commonjs' && /^\s*import\s/m.test(source)) {
        try { H.eval(strip(source), module.filename, true); }
        catch (err) {
          if (err instanceof SyntaxError) throw new SyntaxError('Cannot use import statement outside a module');
          throw err;
        }
      }
      const result = H.eval(strip(source), module.filename, check);
      if (print) console.log(result);
      return;
    }
    // The browser host awaits the CommonJS entry's exported promise before
    // restoring realm globals. Module.runMain deliberately returns undefined.
    if (!check && !R.workerExecArgv && process.platform !== 'browser')
      return Module.runMain(entry);
    return executeFile(entry);
  }
  function executeFile(entry) {
    if (entryURL) {
      if (inputType !== undefined) throw error('ERR_INPUT_TYPE_NOT_ALLOWED',
        '--input-type can only be used with string input via --eval, --print, or STDIN');
      const url = new URL(entry, pathToFileURL('./')).href;
      const resolved = resolveImport(url, undefined, undefined, false, true);
      // The synchronous entry shortcut is only for compiled ESM records.
      // Builtins and CommonJS are synthetic modules in the engine.
      return runEntry(resolved, hasESMHooks() || defaultFormat(resolved, true) !== 'module');
    }
    // A custom loader can synthesize the entry even when no matching
    // filesystem path exists. Give it the original file URL.
    if (!vfsMain && !check && !inputType && asyncLoader?.active && (imports.length || loaders.length)) {
      const url = resolveImport(pathToFileURL(entry).href, path.resolve('_'), undefined, false, true);
      return runEntry(url, true);
    }
    const file = resolve(entry, path.resolve('_'), false, false, undefined, { isMain: true });
    // A file Worker on the CommonJS path has its own wrapper. The input
    // type only participates when the ES module loader handles the entry.
    if (inputType && !vfsMain && (!R.workerExecArgv || imports.length ||
        file.endsWith('.mts') || (!file.endsWith('.cts') && isModule(file))))
      throw error('ERR_INPUT_TYPE_NOT_ALLOWED',
                  '--input-type can only be used with string input via --eval, --print, or STDIN');
    if (hasESMHooks() && !check) {
      // With --import, even a CommonJS entry is reached via the ESM loader.
      if (imports.length || loaders.length || R.format(file) === 'module' || file.endsWith('.mts')) {
        const url = resolveImport(pathToFileURL(file).href, path.resolve('_'), undefined, false, true);
        return runEntry(url, true);
      }
      return Module._load(file, null, true);
    }
    const ts = !check && typedFormat(file);
    if (ts) {
      const url = asURL(file);
      const loaded = lowerTyped(file, {url, format:ts, source:R.readText(file)});
      if (loaded.format === 'commonjs') return loadFile(file, null, true, loaded);
      sourceOverrides.set(url, loaded.source);
      try { return runEntry(url); } finally { sourceOverrides.delete(url); }
    }
    if (isModule(file)) {
      if (check) H.checkModule(R.readText(file), file);
      else runEntry(file);
    } else if (check) H.eval(Module.wrap(strip(R.readText(file))), file, true);
    else return loadFile(file, null, true);
  }
};
