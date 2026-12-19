// The unmodified Amaro Wasm binding is embedded separately. Load it only
// when stripping a typed input, using the same Wasmtime API as guest code.
let backend, warned = false, privateWarned = false;
const diagnostics = new WeakMap();
R.typeScript.diagnostic = error => diagnostics.get(error);
R.stripTypes = true;
process.versions.amaro = '1.3.0';
function parser() {
  if (R.jitless)
    throw R.codedError(new Error('WebAssembly is not supported in this environment, but is required for TypeScript'),
                       'ERR_WEBASSEMBLY_NOT_SUPPORTED');
  if (!backend) {
    const factory = H.eval('(function(module,require){\n' + H.amaro() + '\n})', 'node.mbt:amaro');
    const module = {exports:{}};
    factory(module, id => {
      if (id === 'util') return R.builtins.util;
      if (id === 'node:buffer') return R.builtins.buffer;
      throw new Error('Unknown SWC parser dependency: ' + id);
    });
    backend = module.exports;
  }
  return backend;
}
function fail(code, message) { throw R.codedError(new TypeError(message), code); }
function transform(source, filename) {
  let code;
  try {
    code = parser().transformSync(source, {mode:'strip-only', filename, deprecatedTsModuleAsError:true}).code;
  } catch (e) {
    if (e.code !== 'UnsupportedSyntax' && e.code !== 'InvalidSyntax') throw e;
    const code = e.code === 'UnsupportedSyntax' ? 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' :
                                                 'ERR_INVALID_TYPESCRIPT_SYNTAX';
    const error = R.codedError(new SyntaxError(e.message), code);
    const snippet = (e.filename || filename) + ':' + e.startLine + '\n' + e.snippet;
    diagnostics.set(error, snippet.trimEnd() + '\n\n');
    throw error;
  }
  return filename ? code + '\n\n//# sourceURL=' + filename : code;
}
R.typeScript.module = (source, filename, url) => {
  if (!R.typeScript.allowed(filename)) {
    if (!R.stripPrivate || !R.typeScript.chain(filename, root => {
      const manifest = root + '/package.json';
      if (H.kind(manifest) !== 1) return false;
      try { return JSON.parse(R.readText(manifest))?.private === true; }
      catch { return false; }
    })) throw R.codedError(new Error(
      'Stripping types is currently unsupported for files under node_modules, for "' + filename + '"'),
      'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING');
    if (!privateWarned) {
      privateWarned = true;
      process.emitWarning('Type stripping in node_modules is an experimental feature and might change at any time',
                          'ExperimentalWarning');
    }
  }
  return transform(source, url || filename);
};
R.typeScript.strip = function stripTypeScriptTypes(code, options = {}) {
  if (!warned) {
    warned = true;
    process.emitWarning('stripTypeScriptTypes is an experimental feature and might change at any time',
                        'ExperimentalWarning');
  }
  if (typeof code !== 'string') fail('ERR_INVALID_ARG_TYPE', 'The "code" argument must be of type string');
  if (!options || typeof options !== 'object' || Array.isArray(options))
    fail('ERR_INVALID_ARG_TYPE', 'The "options" argument must be of type object');
  const {sourceMap = false, sourceUrl = '', mode = 'strip'} = options;
  if (mode !== 'strip') fail('ERR_INVALID_ARG_VALUE', "The property 'options.mode' must be 'strip'");
  if (typeof sourceUrl !== 'string')
    fail('ERR_INVALID_ARG_TYPE', 'The "options.sourceUrl" property must be of type string');
  if (sourceMap !== false) fail('ERR_INVALID_ARG_VALUE', "The property 'options.sourceMap' must be false");
  return transform(code, sourceUrl);
};
