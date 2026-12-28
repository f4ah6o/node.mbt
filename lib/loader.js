// Only CommonJS modules are wrapped. ECMAScript modules go to the engine's
// module compiler, which maintains live bindings and a distinct module map.
const { path } = R.builtins;
const own = (object, name) => Object.prototype.hasOwnProperty.call(object, name);
const cache = Object.create(null);
const hooks = R.loaderHooks;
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
  if (typeof id !== 'string')
    throw error('ERR_INVALID_ARG_TYPE', 'Module id must be a string', TypeError);
  if (!id) throw error('ERR_INVALID_ARG_VALUE', 'Module id must not be empty', TypeError);
}
const prefixed = new Set(['test', 'test/reporters', 'sqlite', 'sea']);
function builtin(id) {
  return typeof id === 'string' && !prefixed.has(id) &&
    own(R.builtins, id.startsWith('node:') ? id.slice(5) : id);
}
process.getBuiltinModule = function(id) {
  if (typeof id !== 'string') throw error('ERR_INVALID_ARG_TYPE', 'Invalid built-in name', TypeError);
  if (builtin(id)) return useBuiltin(id);
};
function resolve(id, parent, esm = false, meta = false, conditions, searchPaths, parentMod) {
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
    if (searchPaths !== undefined) {
      return R.resolveWithPaths(id, parent, esm, meta, condList, searchPaths);
    }
    if (condList === undefined) return R.resolve(id, parent, esm, meta);
    return R.resolveScoped(id, parent, esm, meta, condList);
  } catch (err) {
    if (err.code?.startsWith('ERR_')) R.codedError?.(err, err.code);
    if (err.code === 'MODULE_NOT_FOUND') {
      const stack = [];
      const seen = new Set();
      for (let m = parentMod || cache[parent]; m && !seen.has(m); m = m.parent) {
        seen.add(m);
        if (m.filename && !stack.includes(m.filename)) stack.push(m.filename);
      }
      err.requireStack = stack;
      if (stack.length) err.message += '\nRequire stack:\n- ' + stack.join('\n- ');
    }
    throw err;
  }
}
function searchPaths(from) {
  const paths = [];
  for (let p = path.resolve(from); ; p = path.dirname(p)) {
    if (path.basename(p) !== 'node_modules') paths.push(path.join(p, 'node_modules'));
    if (p === '/') break;
  }
  return paths;
}
function createRequire(parent) {
  function require(id) { return parent.require(id); }
  require.resolve = (id, options) => {
    if (hooks.active) {
      const {url, file} = resolveCJS(id, parent, options, false, true);
      return url.startsWith('node:') && (id.startsWith('node:') || prefixed.has(file)) ? url : file;
    }
    return Module._resolveFilename(id, parent, false, options);
  };
  require.resolve.paths = id => builtin(id) ? null :
    id.startsWith('.') ? [parent.path] : parent.paths.slice();
  require.cache = cache;
  require.extensions = extensions;
  require.main = main;
  return require;
}
function Module(id = '', parent = null) {
  this.id = id;
  this.path = path.dirname(id);
  this.exports = {};
  this.filename = id;
  this.loaded = false;
  this.children = [];
  this.parent = parent;
  this.paths = Module._nodeModulePaths(this.path);
  if (parent) parent.children.push(this);
}
Module.Module = Module;
Module._cache = cache;
Module._pathCache = Object.create(null);
Module._extensions = extensions;
Module._nodeModulePaths = searchPaths;
Module.isBuiltin = builtin;
Module.registerHooks = hooks.registerHooks;
Object.assign(Module, R.sourceMapAPI);
if (R.typeScript.strip) Module.stripTypeScriptTypes = R.typeScript.strip;
Object.defineProperty(Module, 'builtinModules', { enumerable: true, get: () => Object.keys(R.builtins).map(id => prefixed.has(id) ? 'node:' + id : id).sort() });
Module._resolveFilename = (id, parent, isMain, options, conditions) => {
  if (options?.paths !== undefined && !Array.isArray(options.paths))
    throw error('ERR_INVALID_ARG_VALUE', 'options.paths must be an array', TypeError);
  const effConditions = conditions !== undefined ? conditions : options?.conditions;
  if (Array.isArray(options?.paths) && !builtin(id)) {
    let failure;
    for (const dir of options.paths) {
      try { return resolve(id, path.resolve(dir, '__resolve__.js'), false, false, effConditions, undefined, parent); }
      catch (e) { failure = e; }
    }
    throw failure || error('MODULE_NOT_FOUND', "Cannot find module '" + id + "'");
  }
  const parentPaths = Array.isArray(parent?.paths) ? parent.paths : undefined;
  return resolve(id, parent?.filename || path.resolve('_'), false, false, effConditions, parentPaths, parent);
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
    const file = Module._resolveFilename(key, from, isMain, opts, ctx.conditions);
    return {url:asURL(file), format:!resolveOnly && file.startsWith('node:') ? 'builtin' : undefined};
  });
  return {id, file:fromURL(result.url), url:result.url, format:result.format,
          importAttributes:result.importAttributes};
}
Module.createRequire = filename => {
  let origin;
  if (typeof filename !== 'string' || filename.startsWith('file:')) {
    const url = filename;
    filename = R.builtins.url.fileURLToPath(url);
    origin = new URL(url).href;
  }
  if (!path.isAbsolute(filename)) throw error('ERR_INVALID_ARG_VALUE', 'Expected an absolute path', TypeError);
  const parent = new Module(filename.endsWith('/') ? filename + 'index.js' : filename);
  if (origin) parentOrigins.set(parent, origin);
  return createRequire(parent);
};
const requireTrace = R.builtins.diagnostics_channel?.tracingChannel('module.require');
const importTrace = R.builtins.diagnostics_channel?.tracingChannel('module.import');
Module.prototype.require = function(id) {
  validID(id);
  if (!requireTrace?.hasSubscribers) return Module._load(id, this);
  return requireTrace.traceSync(Module._load, { parentFilename: this.filename, id }, Module, id, this);
};
Module.wrapper = ['(function (exports, require, module, __filename, __dirname) { ', '\n});'];
Module.wrap = source => Module.wrapper[0] + source + Module.wrapper[1];
function strip(source) { return source.replace(/^\uFEFF/, '').replace(/^#![^\r\n]*/, ''); }
Module.prototype._compile = function(source, filename) {
  R.cacheSourceMap?.(filename, source, this);
  let fn;
  try { fn = H.eval(Module.wrap(strip(source)), filename); }
  catch (err) {
    if (err instanceof SyntaxError && /^\s*(?:import\s+|export\s+)/m.test(source) && !R.noWarnings)
      console.error('(node:' + process.pid + ') Warning: Failed to load the ES module: ' + filename +
                    '. Make sure to set "type": "module" in the nearest package.json file or use the .mjs extension.');
    throw err;
  }
  fn.call(this.exports, this.exports, createRequire(this), this, filename, path.dirname(filename));
};
extensions['.js'] = (m, file) => {
  const source = R.readText(file);
  // A require() can retry ambiguous syntax as ESM even when automatic
  // detection is off for the entry point and import().
  if (isModule(file, source, m === main ? R.detectModule : R.requireModule))
    m.exports = requireModule(file, asURL(file), source);
  else m._compile(source, file);
};
extensions['.json'] = (m, file) => {
  try { m.exports = JSON.parse(R.readText(file).replace(/^\uFEFF/, '')); }
  catch (e) { e.message = file + ': ' + e.message; throw e; }
};
extensions['.node'] = (m, file) => {
  if (!R.loadAddon) R.unsupported('native addons');
  return R.loadAddon(m, file);
};
Module.prototype.load = function(filename) {
  this.filename = filename;
  this.path = path.dirname(filename);
  this.paths = Module._nodeModulePaths(this.path);
  const loader = extensions[path.extname(filename)];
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
  return {...loaded, format, source};
}
function denyRequireModule(file) {
  throw R.codedError(new Error('require() of ES Module ' + file + ' not supported.'), 'ERR_REQUIRE_ESM');
}
function compileLoaded(mod, file, loaded) {
  if (!R.requireModule && loaded.format === 'module-typescript') denyRequireModule(file);
  const {format, source, url} = lowerTyped(file, loaded);
  if (format === 'json') mod.exports = parseJSON(source);
  else if (format === 'addon') extensions['.node'](mod, file);
  else if (format === 'module' ||
           (format == null && isModule(file, source, mod === main ? R.detectModule : R.requireModule))) {
    mod.exports = requireModule(file, url, source);
  } else if (format === 'commonjs' || format == null) {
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
  const normField = v => v !== null && (typeof v === 'string' || typeof v === 'object') ? v : undefined;
  return {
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
function rawReadPackageJSON(manifestPath) {
  const raw = R.nativeReadPackage(path.dirname(manifestPath));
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
  while (true) {
    const manifest = path.join(dir, 'package.json');
    if (path.basename(dir) === 'node_modules') return manifest;
    const tuple = rawReadPackageJSON(manifest);
    if (tuple !== undefined) return tuple;
    const parent = path.dirname(dir);
    if (parent === dir) return manifest;
    dir = parent;
  }
}
function rawGetPackageType(url) {
  const res = rawGetPackageScopeConfig(url);
  return Array.isArray(res) ? res[2] : 'none';
}
const modulesBinding = {
  readPackageJSON: rawReadPackageJSON,
  getPackageScopeConfig: rawGetPackageScopeConfig,
  getPackageType: rawGetPackageType,
};
function rawGetNearestParentPackageJSON(filePath) {
  let dir = path.dirname(String(filePath));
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
    dir = parent;
  }
}
const packageJsonReader = {
  getNearestParentPackageJSON: rawGetNearestParentPackageJSON,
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
      mod = { getCjsConditions: () => new Set(hooks.conditions(false)) };
      break;
    case 'internal/modules/esm/utils':
      mod = { getDefaultConditions: () => hooks.conditions(true) };
      break;
    case 'internal/modules/esm/resolve':
      mod = {
        defaultResolve(specifier, context = {}) {
          const from = context?.parentURL ?? pathToFileURL(path.resolve('[eval]')).href;
          const conds = context?.conditions !== undefined ? Array.from(context.conditions) : undefined;
          const url = resolveModule(specifier, from, false, conds);
          return { url, format: defaultFormat(url, true) };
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
      Object.getPrototypeOf(mod.exports) === Object.prototype &&
      Object.isExtensible(mod.exports)) {
    Object.setPrototypeOf(mod.exports, circularExportsProto);
  }
  return mod.exports;
}

function loadFile(file, parent, isMain = false, loaded) {
  if (own(cache, file)) {
    const hit = cache[file];
    if (parent && !parent.children.includes(hit)) parent.children.push(hit);
    return hit.loaded ? hit.exports : getExportsForCircularRequire(hit);
  }
  const mod = new Module(file, parent);
  if (loaded?.url) parentOrigins.set(mod, loaded.url);
  if (isMain) {
    main = process.mainModule = mod;
    if (!esmMain || loaded?.url !== esmMain) mod.id = '.';
  }
  // A cycle must see the partially initialized exports. A failed load must
  // leave the next require free to try again, including the parent's edge.
  cache[file] = mod;
  try {
    const compat = (!loaded || loaded[hooks.defaultLoad]) ? matchDshRequireBuiltin(file) : null;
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
      mod.exports = createDshRequireBuiltinExports(compat);
      mod.loaded = true;
      return mod.exports;
    }
    if (loaded) compileLoaded(mod, file, loaded);
    else mod.load(file);
    if (mod.exports && typeof mod.exports === 'object' &&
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
Module._load = (id, parent, isMain = false) => {
  if (!hooks.active) {
    const file = Module._resolveFilename(id, parent, isMain);
    const mock = mockRegistry.size && lookupCJSMock(asURL(file));
    if (mock) return mockCJS(mock);
    if (builtin(file)) {
      if (!file.startsWith('node:') && own(cache, file)) return cache[file].exports;
      return useBuiltin(file);
    }
    return loadFile(file, parent, isMain);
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
  const format = R.format(file);
  if (format !== 'auto') return format === 'module';
  if (!detect) return false;
  // Ambiguous .js files are scripts if the CommonJS wrapper compiles.
  // Do not run the script to decide: guest side effects must happen once.
  source ??= R.readText(file);
  if (!/\b(?:import|export|await)\b/.test(source)) return false;
  try { H.eval(Module.wrap(strip(source)), file, true); return false; }
  catch (e) { if (e instanceof SyntaxError) return true; throw e; }
}
const requireNamespaces = new WeakMap();
const importingCommonJS = new Set();
function requireModule(file, url = pathToFileURL(file).href, source) {
  if (!R.requireModule) denyRequireModule(file);
  if (importingCommonJS.has(file))
    throw error('ERR_REQUIRE_CYCLE_MODULE', 'Cannot require() ES Module ' + file + ' in a cycle.');
  let namespace;
  if (source !== undefined) sourceOverrides.set(url, source);
  try { namespace = H.requireESM(url); }
  finally { if (source !== undefined) sourceOverrides.delete(url); }
  if (own(namespace, 'module.exports')) return namespace['module.exports'];
  if (!own(namespace, 'default') || own(namespace, '__esModule')) return namespace;
  if (requireNamespaces.has(namespace)) return requireNamespaces.get(namespace);
  const result = Object.create(null);
  Object.defineProperty(result, Symbol.toStringTag, { value: 'Module' });
  Object.defineProperty(result, '__esModule', { value: true, enumerable: true });
  for (const key of Object.keys(namespace)) {
    Object.defineProperty(result, key, { get: () => namespace[key], enumerable: true });
  }
  Object.preventExtensions(result);
  requireNamespaces.set(namespace, result);
  return result;
}
function runEntry(name, throughHooks = false) {
  if (name.startsWith('/')) name = pathToFileURL(name).href;
  esmMain = name;
  // v26.15 evaluates synchronous entry graphs inline. A graph that uses
  // top-level await (or a module passed through --eval) starts as a job.
  if (!throughHooks && !virtual.has(name) && H.requireESM(name, true) !== undefined) return;
  R.entryPending = name;
  Promise.resolve().then(() => H.importEntry(name)).then(
    () => { R.entryPending = false; },
    err => { R.entryPending = false; throw err; }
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
function resolveModule(id, base, meta, conditions) {
  if (id.startsWith('/') && id === base && H.kind(id) === 1) return pathToFileURL(id).href;
  if (virtual.has(id)) return id;
  if (id.startsWith('node:')) return meta ? id : resolve(id, base, true);
  if (builtin(id)) return 'node:' + id;
  if (/^[a-z][\w+.-]*:/i.test(id) && !/^file:/i.test(id)) {
    const url = new URL(id);
    if (meta || url.protocol === 'data:') return url.href;
    throw error('ERR_UNSUPPORTED_ESM_URL_SCHEME', 'Unsupported URL scheme in ' + id);
  }
  const parent = base.startsWith('/') || /^(?:data|file):/.test(base)
    ? moduleURL(base) : pathToFileURL(path.resolve('[eval]'));
  if (/^file:/i.test(id) || /^(?:\.{1,2}\/|\/)/.test(id)) {
    if (parent.protocol === 'data:' && !/^file:/i.test(id))
      throw error('ERR_UNSUPPORTED_RESOLVE_REQUEST', 'No base URL for ' + id, TypeError);
    const url = new URL(id, parent);
    const file = filenameOf(url);
    if (meta && H.kind(file) !== 1) return url.href;
    const target = resolve(file, fileURLToPath(url), true, meta, conditions);
    const canonical = pathToFileURL(target);
    return dropEmptyURLComponents(
      canonical.href + url.href.slice(('file://' + url.host + url.pathname).length),
    );
  }
  if (parent.protocol !== 'file:')
    throw error('ERR_UNSUPPORTED_RESOLVE_REQUEST', 'No package scope for ' + id, TypeError);
  const target = resolve(id, filenameOf(parent), true, meta, conditions);
  return target.startsWith('node:') ? target : resolvedTargetURL(target);
}
function defaultFormat(url, esm) {
  if (url.startsWith('node:')) return esm ? undefined : 'builtin';
  if (url.startsWith('data:')) return undefined;
  if (!url.startsWith('file:')) return undefined;
  const file = filenameOf(new URL(url));
  if (file.endsWith('.wasm')) return 'wasm';
  const ts = typedFormat(file);
  if (ts) return ts;
  if (!['.mjs','.cjs','.js','.json','.node',''].includes(path.extname(file))) return undefined;
  const kind = R.format(file);
  return kind === 'auto' ? (esm ? null : undefined) : kind;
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
    const from = ctx.parentURL ?? fallbackBase;
    const fields = ctx.importAttributes || {};
    const slot = JSON.stringify([key, Object.keys(fields).sort().map(k => [k, fields[k]])]);
    const known = resolutionCache.get(slot, from);
    if (known) return known;
    const url = resolveModule(key, from, false, ctx.conditions);
    const result = { url, format: defaultFormat(url, true) };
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
    if (hooks.active) moduleHints.set(resolved.url, resolved);
    return H.importEntry(resolved.url);
  },
  getOrCreateModuleJob() {
    throw error('ERR_UNSUPPORTED_OPERATION', 'getOrCreateModuleJob is not supported in node.mbt compat mode');
  },
};

function resolveImport(id, base, attributes, meta = false, isMain = false) {
  const parent = isMain ? undefined : asURL(base);
  const attrs = attributes ?? Object.create(null);
  if (!meta) {
    const result = esmLoader.resolveSync(parent, { specifier: id, attributes: attrs });
    if (hooks.active) moduleHints.set(result.url, result);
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
    const from = ctx.parentURL ?? base;
    const fields = ctx.importAttributes || {};
    const slot = JSON.stringify([key, Object.keys(fields).sort().map(k => [k, fields[k]])]);
    const known = resolutionCache.get(slot, from);
    if (known) return known;
    const url = resolveModule(key, from, true, ctx.conditions);
    const result = { url, format: defaultFormat(url, true) };
    if (url.startsWith('file:') && H.kind(fromURL(url)) === 1)
      resolutionCache.set(slot, from, result);
    return result;
  }
  if (!hooks.active) return metaFallback(id, { parentURL: parent, importAttributes: attrs }).url;
  const result = hooks.resolve(id, parent, attrs, true, metaFallback);
  return result.url;
}
R.esmResolve = (id, base, attrs) => {
  // JS_LoadModule receives the canonical name for an already resolved
  // entry. Calling user hooks twice would redirect the entry again.
  if (id === base && (id === R.entryPending || id === esmMain)) return id;
  const url = resolveImport(id, base, attrs);
  const mock = mockRegistry.get(url);
  if (!mock) return url;
  const hint = moduleHints.get(url);
  moduleHints.delete(url);
  validateType(url, hint?.importAttributes ?? attrs, mock.format === 'json', false);
  if (mock.cache && mock.name) return mock.name;
  const name = 'node-mbt-mock:' + ++mockSerial;
  mockPayloads.set(name, mock);
  if (mock.format === 'json') jsonModules.add(name);
  if (mock.cache) mock.name = name;
  return name;
};
R.importMeta = (meta, name) => {
  const url = moduleURL(name);
  meta.url = url.href;
  meta.main = name === esmMain;
  if (url.protocol === 'file:') {
    meta.filename = filenameOf(url);
    meta.dirname = path.dirname(meta.filename);
  }
  meta.resolve = id => resolveImport(String(id), name, undefined, true);
};
function validateType(name, attrs, json, cached) {
  const type = attrs?.type;
  if (cached && (type ?? 'javascript') === (json ? 'json' : 'javascript')) return;
  if (attrs && Object.keys(attrs).some(k => k !== 'type') ||
      type !== undefined && type !== 'json')
    throw error('ERR_IMPORT_ATTRIBUTE_UNSUPPORTED', 'Unsupported import attribute', TypeError);
  if (json && type === undefined)
    throw error('ERR_IMPORT_ATTRIBUTE_MISSING', 'Module "' + name + '" needs an import attribute of "type: json"', TypeError);
  if (!json && type === 'json')
    throw error('ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE', 'Incompatible import attribute', TypeError);
}
const jsonModules = new Set();
R.validateCachedImport = (name, attributes) => {
  const hint = moduleHints.get(name);
  moduleHints.delete(name);
  validateType(name, hint?.importAttributes ?? attributes, jsonModules.has(name), true);
};
function parseJSON(source) { return JSON.parse(source.replace(/^\uFEFF/, '')); }
function dataPayload(name) {
  const payload = moduleURL(name).pathname;
  const comma = payload.indexOf(',');
  const [mime, ...params] = payload.slice(0, comma).toLowerCase().split(';');
  const json = mime === 'application/json';
  if (comma < 0 || !json && !['text/javascript', 'application/javascript'].includes(mime))
    throw error('ERR_UNKNOWN_MODULE_FORMAT', 'Unsupported data URL', RangeError);
  const body = decodeURIComponent(payload.slice(comma + 1));
  const source = params.at(-1) === 'base64' ? Buffer.from(body, 'base64') : Buffer.from(body);
  return {format:json ? 'json' : 'module', source, responseURL:name};
}
function defaultESM(url, context) {
  if (url.startsWith('data:')) return dataPayload(url);
  if (url.startsWith('node:')) return {source:null, format:'builtin', responseURL:url};
  if (!url.startsWith('file:'))
    throw error('ERR_UNSUPPORTED_ESM_URL_SCHEME', 'Unsupported URL scheme in ' + url);
  const file = fromURL(url);
  const source = R.builtins.fs.readFileSync(file);
  const format = context.format ?? defaultFormat(url, true) ??
      (isModule(file, source.toString()) ? 'module' : 'commonjs');
  return {source, format, responseURL:url};
}
function table(value, builtinModule) {
  const exports = Object.create(null);
  exports.default = value;
  if (!builtinModule) exports['module.exports'] = value;
  if (value != null && (typeof value === 'object' || typeof value === 'function')) {
    for (const key of Object.keys(value)) {
      if (key === 'default' || key === 'module.exports' || key.includes('\0')) continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (builtinModule || (desc && 'value' in desc)) exports[key] = value[key];
    }
  }
  return exports;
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
    validateType(name, attributes, false, false);
    return virtual.get(name);
  }
  if (hooks.active || hint) {
    attributes = hint?.importAttributes ?? attributes ?? Object.create(null);
    const format = hint ? hint.format : defaultFormat(name, true);
    let loaded = hooks.load(name, format, attributes, true, defaultESM);
    loaded = lowerTyped(fromURL(name), {...loaded, url:name, format:loaded.format ?? format});
    const effective = loaded.format;
    validateType(name, attributes, effective === 'json', false);
    if (effective === 'builtin') return table(useBuiltin(name), true);
    if (effective === 'json') {
      jsonModules.add(name);
      const url = new URL(name);
      const data = url.protocol === 'file:' && !url.search && !url.hash ?
        loadFile(fromURL(name), null, false, {...loaded, url:name}) : parseJSON(loaded.source);
      return {default:data};
    }
    if (effective === 'module') return loaded.source;
    if (effective === 'commonjs') {
      const file = fromURL(name);
      return table(loadFile(file, null, name === esmMain, {...loaded, url:name}), false);
    }
    throw error('ERR_UNKNOWN_MODULE_FORMAT', 'Unknown module format: ' + effective, RangeError);
  }
  if (name.startsWith('data:')) {
    const payload = dataPayload(name);
    const json = payload.format === 'json';
    validateType(name, attributes, json, false);
    if (!json) return payload.source.toString();
    const data = parseJSON(payload.source.toString());
    jsonModules.add(name);
    return {default:data};
  }
  if (name.startsWith('node:')) {
    validateType(name, attributes, false, false);
    return table(useBuiltin(name), true);
  }
  const url = moduleURL(name);
  const file = filenameOf(url);
  const ext = path.extname(file);
  const ts = typedFormat(file);
  if (ts) {
    validateType(name, attributes, false, false);
    const loaded = lowerTyped(file, {url:name, format:ts, source:R.readText(file)});
    if (loaded.format === 'module') return loaded.source;
    return table(loadFile(file, null, name === esmMain, loaded), false);
  }
  if (!['', '.mjs', '.js', '.cjs', '.json'].includes(ext))
    throw error('ERR_UNKNOWN_FILE_EXTENSION', 'Unknown file extension "' + ext + '" for ' + file, TypeError);
  validateType(name, attributes, ext === '.json', false);
  if (ext === '.json') {
    const data = url.search || url.hash ? parseJSON(R.readText(file)) : loadFile(file, null);
    jsonModules.add(name);
    return {default:data};
  }
  const source = R.readText(file);
  if (isModule(file, source)) return source;
  // The CJS loader must not re-enter the same ESM job via require().
  importingCommonJS.add(file);
  try { return table(loadFile(file, null), false); }
  finally { importingCommonJS.delete(file); }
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
R.start = () => {
  if (!R.workerExecArgv && R.loadStartupEnv) {
    R.loadStartupEnv(H.argv.slice(1));
    R.captureStartupOptions?.();
  }
  R.redirectWarnings = process.env.NODE_REDIRECT_WARNINGS;
  R.pendingDeprecation = process.env.NODE_PENDING_DEPRECATION === '1';
  const environment = R.workerEnvironmentFlags ?? R.environmentOptions();
  const args = [...environment, ...H.argv.slice(1)];
  const exe = process.execPath;
  let print = false, check = false, interactive = false, source, inputType;
  const preloads = [], imports = [], conditions = [];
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
      R.builtins['internal/util'] = R.internalUtil;
      R.builtins['internal/event_target'] = R.internalEventTarget;
      R.builtins['internal/worker'] = R.internalWorker;
      R.builtins['internal/navigator'] = R.internalNavigator;
      if (R.internalCryptoUtil) R.builtins['internal/crypto/util'] = R.internalCryptoUtil;
      if (R.testUtils) R.builtins['internal/test_runner/utils'] = R.testUtils;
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
  if (check && source !== undefined) {
    console.error(exe + ': either --check or --eval can be used, not both');
    return process.exit(9);
  }
  // The shared loader also runs in the read-only browser host, which has
  // no native process warning printer. Install it only on supporting hosts.
  R.installWarnings?.();
  if (environment.length) process.execArgv.splice(0, environment.length);
  if (R.workerExecArgv) process.execArgv = R.workerExecArgv;
  if (R.exposeInternals) {
    // Worker eval uses a synthetic -e internally, independent of the caller's
    // CLI invocation. Only inherited options carry the parent invocation.
    R.invocation ??= R.workerExecArgv ? { eval: '', print: false, check: false, interactive: false } :
      { eval: source ?? '', print, check, interactive };
    R.builtins['internal/options'] = R.internalOptions({
      conditions, preloads, imports, inputType, invocation: R.invocation,
    });
  }
  R.installTracing?.(tracing, categories, tracePattern);
  R.installWebStorage?.();
  R.installWebEvents?.();
  if (R.navigatorEnabled !== false) R.installNavigator?.();
  // Worker inheritance uses the parsed startup arguments, even if a preload
  // later replaces process.execArgv or mutates it in place.
  R.workerStartFlags = process.execArgv.slice();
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
  const inline = !!R.workerEntryURL || source !== undefined || !args.length || args[0] === '-';
  const entry = inline ? null : path.resolve(args.shift());
  process.argv = inline ? [exe, ...args] : [exe, entry, ...args];
  if (!check && preloads.length) {
    const preload = new Module(path.resolve('internal-preload'));
    preload.id = 'internal/preload';
    for (const id of preloads) Module._load(id, preload);
  }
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
    return loadPreloads();
  } else return execute();
  function execute() {
    if (R.webWorkerEntry) return R.runWebWorker((url, source) => {
      virtual.set(url, source);
      return runEntry(url);
    });
    if (R.workerEntryURL) return runEntry(R.workerEntryURL);
    if (!check && inline && (interactive ||
        (!args.length && source === undefined && R.builtins.tty.isatty(0)))) {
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
          if (isModule(module.filename, source, true)) H.checkModule(source, module.filename);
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
      if (inputType === 'module' || (!inputType && isModule(module.filename, source))) {
        if (print) throw error('ERR_EVAL_ESM_CANNOT_PRINT', 'Cannot print ESM output');
        const filename = path.resolve('[eval1]');
        virtual.set(pathToFileURL(filename).href, source);
        if (check) H.checkModule(source, module.filename);
        else runEntry(filename);
        return;
      }
      Object.assign(globalThis, { require: createRequire(module), module, exports: module.exports,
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
    const file = resolve(entry, path.resolve('_'));
    // A file Worker on the CommonJS path has its own wrapper. The input
    // type only participates when the ES module loader handles the entry.
    if (inputType && (!R.workerExecArgv || imports.length ||
        file.endsWith('.mts') || (!file.endsWith('.cts') && isModule(file))))
      throw error('ERR_INPUT_TYPE_NOT_ALLOWED',
                  '--input-type can only be used with string input via --eval, --print, or STDIN');
    if (hooks.active && !check) {
      // With --import, even a CommonJS entry is reached via the ESM loader.
      if (imports.length || R.format(file) === 'module' || file.endsWith('.mts')) {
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
