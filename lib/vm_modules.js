// VM modules have their own link graph. Never register them in the process
// loader: the caller may create several modules with the same identifier.
R.defineVmModules = ({realms, expect, options, integer, instanceError, runOptions}) => {
  const states = new WeakMap();
  const serial = new WeakMap();
  const caches = new WeakMap();
  const token = {};
  const vm = R.builtins.vm;
  function fail(code, message, ErrorType = Error) {
    throw R.codedError(new ErrorType(message), code);
  }
  function statusError(text) {
    fail('ERR_VM_MODULE_STATUS', 'Module status ' + text);
  }
  function state(owner, type = 'Module') {
    const record = states.get(owner);
    if (!record || (type !== 'Module' && record.type !== type))
      fail('ERR_INVALID_THIS', 'Value of "this" must be of type ' + type, TypeError);
    return record;
  }
  function status(record) {
    return record.override || record.handle(3);
  }
  function noSource(record) {
    fail('ERR_SOURCE_PHASE_NOT_DEFINED',
         "Source phase import object is not defined for module '" + record.identifier + "'", SyntaxError);
  }
  R.vmImportDispatcher = (callback, referrer) => {
    if (typeof callback !== 'function') return;
    async function load(specifier, attributes, source) {
      const result = await callback(specifier, referrer(), attributes || Object.create(null),
                                    source ? 'source' : 'evaluation');
      if (!source && R.builtins.util.types.isModuleNamespaceObject(result)) return result;
      if (!states.has(result))
        fail('ERR_VM_MODULE_NOT_MODULE', 'Provided module is not an instance of Module');
      if (result.status === 'errored') throw result.error;
      if (source) noSource(state(result));
      return result.namespace;
    }
    return (specifier, attributes, resolve, reject, source) => {
      load(specifier, attributes, source).then(resolve, reject);
    };
  };
  function dependency(parent, child) {
    const record = states.get(child);
    if (!record)
      fail('ERR_VM_MODULE_NOT_MODULE', 'Provided module is not an instance of Module');
    if (record.context !== parent.context)
      fail('ERR_VM_MODULE_DIFFERENT_CONTEXT', 'Linked modules must use the same context');
    return record;
  }
  function linkFailure(message, cause) {
    throw R.codedError(Object.assign(new Error(message), {cause}), 'ERR_VM_MODULE_LINK_FAILURE');
  }
  // The engine uses non-owning edges for resolution and async parents.
  // Keep both ends reachable even if only an exported function survives.
  function connect(record, children) {
    // Both phases of a single cache key must select the same module.
    for (let i = 0; i < children.length; i++) {
      const first = record.sameKey[i];
      if (children[first] !== children[i])
        fail('ERR_MODULE_LINK_MISMATCH', "Module request 'ModuleCacheKey(" +
             JSON.stringify(record.requests[i].specifier) + ")' at index " + i +
             " must be linked to the same module requested at index " + first, TypeError);
    }
    record.handle(1, ...record.indices.map(i => children[i].handle));
    for (const old of record.children || []) old.parents.delete(record);
    record.children = children;
    for (const child of children) child.parents.add(record);
  }
  function walk(root, visit) {
    const pending = new Set([root]);
    for (const record of pending) {
      if (visit(record)) return true;
      for (const child of record.children || []) pending.add(child);
    }
    return false;
  }
  function instantiate(root) {
    walk(root, record => {
      if (record.requests && record.children) {
        for (let i = 0; i < record.requests.length; i++)
          if (record.requests[i].phase === 'source') noSource(record.children[i]);
      }
      if (!record.children && record === root) linkFailure('module is not linked');
      if (!record.children && record.requests.length)
        linkFailure("request for '" + record.requests[0].specifier + "' can not be resolved on module '" +
                    record.identifier + "' that is not linked");
    });
    root.handle(2);
  }
  async function linkGraph(record, linker) {
    record.override = 'linking';
    const work = record.requests.map(({specifier, attributes}) => {
      const result = linker(specifier, record.owner, {attributes, assert: attributes});
      return Promise.resolve(result).then(async value => {
        const child = dependency(record, value);
        const current = status(child);
        if (current === 'errored')
          linkFailure("request for '" + specifier + "' resolved to an errored module", child.owner.error);
        if (current === 'unlinked') await linkGraph(child, linker);
        return child;
      });
    });
    try {
      connect(record, await Promise.all(work));
      record.override = undefined;
    } catch (error) {
      record.override = 'errored';
      record.error = error;
      throw error;
    }
  }
  function setExport(record, name, value) {
    expect(name, 'name', 'string');
    if (!record.handle(8, name, value))
      throw new ReferenceError("Export '" + name + "' is not defined in module");
  }
  class ModuleWrap {
    #record;
    constructor(record) { this.#record = record; }
    setExport(name, value) { setExport(this.#record, name, value); }
  }
  function compile(owner, type, config, source, callback, line = 0, column = 0, loader = undefined) {
    const {context} = config;
    const realm = realms.get(context);
    if (context !== undefined) {
      expect(context, 'context', 'object');
      if (!realm) instanceError('options.context', 'vm.Context', context);
    }
    let {identifier} = config;
    if (identifier === undefined) {
      const key = realm || vm;
      const id = serial.get(key) || 0;
      serial.set(key, id + 1);
      identifier = 'vm:module(' + id + ')';
    } else expect(identifier, 'options.identifier', 'string');
    const record = {owner, type, context, identifier, parents: new Set()};
    const dispatch = type === 'SyntheticModule'
      ? () => Reflect.apply(callback, new ModuleWrap(record), [])
      : meta => callback?.(meta, record.owner);
    const build = realm ? realm.module : H.vmModule;
    record.handle = build(source, identifier, dispatch, line, column, 1, loader);
    states.set(owner, record);
    return record;
  }

  class Module {
    constructor(secret) {
      R.internalUtil.emitExperimentalWarning('VM Modules');
      if (secret !== token) throw new TypeError('Module is not a constructor');
    }
    get identifier() { return state(this).identifier; }
    get context() { return state(this).context; }
    get namespace() {
      const record = state(this);
      if (['unlinked', 'linking'].includes(record.handle(3)))
        statusError('must not be unlinked or linking');
      return record.handle(4);
    }
    get status() { return state(this).handle(3); }
    get error() {
      const record = state(this);
      if (record.handle(3) !== 'errored') statusError('must be errored');
      return record.handle(5);
    }
    async link(linker) {
      const record = state(this);
      expect(linker, 'linker', 'function');
      const current = status(record);
      if (current === 'linked') fail('ERR_VM_MODULE_ALREADY_LINKED', 'Module has already been linked');
      if (current !== 'unlinked') statusError('must be unlinked');
      await linkGraph(record, linker);
      instantiate(record);
    }
    evaluate(config = undefined) {
      try {
        const record = state(this);
        const {timeout, breakOnSigint} = options(config);
        const run = runOptions({timeout, breakOnSigint});
        if (!['linked', 'evaluated', 'errored'].includes(record.handle(3)))
          statusError('must be one of linked, evaluated, or errored');
        return record.handle(6, run.timeout);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    [Symbol.for('nodejs.util.inspect.custom')](depth, config) {
      state(this);
      if (depth < 0) return '[' + this.constructor.name + ']';
      const summary = {status: this.status, identifier: this.identifier, context: this.context};
      Object.setPrototypeOf(summary, Object.getPrototypeOf(this));
      return R.builtins.util.inspect(summary, {...config, customInspect: false});
    }
  }

  function readRequests(record) {
    const pairs = record.handle(0);
    // QuickJS records each import and re-export. The public request list
    // folds equivalent entries, retaining the first occurrence's order.
    const requests = [], indices = [], sameKey = [];
    const seen = new Map(), first = new Map();
    for (let i = 0; i < pairs.length; i += 3) {
      const specifier = pairs[i];
      const attributes = Object.create(null);
      const raw = pairs[i + 1];
      if (raw) for (const k of Object.keys(raw).sort()) attributes[k] = raw[k];
      Object.freeze(attributes);
      const phase = pairs[i + 2] ? 'source' : 'evaluation';
      const key = JSON.stringify([specifier, attributes]);
      if (!first.has(key)) first.set(key, requests.length);
      if (!seen.has(phase + key)) {
        seen.set(phase + key, requests.length);
        sameKey.push(first.get(key));
        requests.push(Object.freeze({__proto__: null, specifier, attributes, phase}));
      }
      indices.push(seen.get(phase + key));
    }
    record.indices = indices;
    record.sameKey = sameKey;
    record.requests = Object.freeze(requests);
    record.specifiers = Object.freeze(requests.map(request => request.specifier));
  }
  class SourceTextModule extends Module {
    constructor(sourceText, config = undefined) {
      expect(sourceText, 'sourceText', 'string');
      const opts = options(config);
      const {lineOffset = 0, columnOffset = 0, initializeImportMeta, importModuleDynamically, cachedData} = opts;
      integer(lineOffset, 'options.lineOffset', -0x80000000, 0x7fffffff);
      integer(columnOffset, 'options.columnOffset', -0x80000000, 0x7fffffff);
      if (initializeImportMeta !== undefined) expect(initializeImportMeta, 'options.initializeImportMeta', 'function');
      if (importModuleDynamically !== undefined)
        expect(importModuleDynamically, 'options.importModuleDynamically', 'function');
      if (cachedData !== undefined && !ArrayBuffer.isView(cachedData))
        instanceError('options.cachedData', 'instance of Buffer, TypedArray, or DataView', cachedData);
      super(token);
      const loader = R.vmImportDispatcher(importModuleDynamically, () => this);
      const record = compile(this, 'SourceTextModule', opts, sourceText, initializeImportMeta, lineOffset, columnOffset, loader);
      record.source = sourceText;
      if (cachedData !== undefined) {
        // The engine embeds the identifier, which changes for anonymous
        // modules. Validate owned cache bytes even if a new id was issued.
        const saved = caches.get(cachedData);
        const bytes = Buffer.from(cachedData.buffer, cachedData.byteOffset, cachedData.byteLength);
        if (!(saved && saved.source === sourceText && saved.bytes.equals(bytes)) &&
            !Buffer.from(record.handle(9)).equals(bytes))
          fail('ERR_VM_MODULE_CACHED_DATA_REJECTED', 'cachedData buffer was rejected');
      }
      readRequests(record);
    }
    linkRequests(modules) {
      const record = state(this, 'SourceTextModule');
      if (status(record) !== 'unlinked') statusError('must be unlinked');
      if (!Array.isArray(modules)) instanceError('modules', 'instance of Array', modules);
      const count = record.requests.length;
      if (count !== modules.length)
        fail('ERR_MODULE_LINK_MISMATCH', 'Expected ' + count + ' modules, got ' + modules.length, TypeError);
      const children = [];
      for (let i = 0; i < count; i++) children.push(dependency(record, modules[i]));
      connect(record, children);
    }
    instantiate() {
      const record = state(this, 'SourceTextModule');
      if (status(record) !== 'unlinked') statusError('must be unlinked');
      instantiate(record);
    }
    get dependencySpecifiers() { return state(this, 'SourceTextModule').specifiers; }
    get moduleRequests() { return state(this, 'SourceTextModule').requests; }
    get status() { return status(state(this)); }
    get error() {
      const record = state(this);
      return record.override === 'errored' ? record.error : super.error;
    }
    hasAsyncGraph() {
      const record = state(this, 'SourceTextModule');
      if (['linking', 'unlinked'].includes(record.handle(3))) statusError('must be instantiated');
      return walk(record, child => child.handle(7));
    }
    hasTopLevelAwait() { return state(this, 'SourceTextModule').handle(7); }
    createCachedData() {
      const record = state(this, 'SourceTextModule');
      if (['evaluating', 'evaluated', 'errored'].includes(status(record)))
        fail('ERR_VM_MODULE_CANNOT_CREATE_CACHED_DATA',
             'Cached data cannot be created for a module which has been evaluated');
      const bytes = Buffer.from(record.handle(9));
      caches.set(bytes, {source: record.source, bytes: Buffer.from(bytes)});
      return bytes;
    }
  }
  class SyntheticModule extends Module {
    constructor(exportNames, evaluateCallback, config = undefined) {
      const table = Object.create(null);
      if (!Array.isArray(exportNames) || exportNames.some(name => typeof name !== 'string'))
        instanceError('exportNames', 'Array of unique strings', exportNames);
      for (const name of exportNames) {
        if (Object.hasOwn(table, name))
          fail('ERR_INVALID_ARG_VALUE', "The property 'exportNames." + name +
               "' is duplicated. Received " + R.builtins.util.inspect(name), TypeError);
        table[name] = undefined;
      }
      expect(evaluateCallback, 'evaluateCallback', 'function');
      const opts = options(config);
      super(token);
      const record = compile(this, 'SyntheticModule', opts, table, evaluateCallback);
      record.children = [];
      record.handle(2);
    }
    link() { state(this, 'SyntheticModule'); }
    setExport(name, value) { setExport(state(this, 'SyntheticModule'), name, value); }
  }
  Object.assign(vm, {Module, SourceTextModule, SyntheticModule});
};
