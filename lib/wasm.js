// A module keeps only a validated private byte copy and a compiled handle.
// Wasmtime store indices never leave this closure. Distinct stores never
// receive one another's indices, including through indirect function calls.
const core = R.wasm;
const modules = new WeakMap();
const instances = new WeakMap();
const handles = new WeakMap();
const source = (value, api) => {
  const kind = H.objectKind(value);
  if (kind === 'ArrayBuffer') {
    return new Uint8Array(new Uint8Array(value));
  }
  if (kind !== 'DataView' && ArrayBuffer.isView(value)) {
    return new Uint8Array(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  throw new TypeError('WebAssembly.' + api + '(): Argument 0 must be a buffer source');
};
class CompileError extends Error {}
class LinkError extends Error {}
class RuntimeError extends Error {}
const errors = [null, CompileError, LinkError, RuntimeError, null, RangeError];
for (const Type of [CompileError, LinkError, RuntimeError])
  Object.defineProperty(Type.prototype, 'name', { value: Type.name, writable: true, configurable: true });

function native(operation, ...args) {
  try { return operation(...args); }
  catch (error) {
    if (error instanceof Error && Object.hasOwn(error, 'wasmFailure')) {
      const kind = error.wasmFailure;
      if (kind === 4) return R.unsupported(error.message);
      delete error.wasmFailure;
      if (errors[kind]) Object.setPrototypeOf(error, errors[kind].prototype);
    }
    throw error;
  }
}
let engine;
function clock() { return engine ??= native(H.wasmClock); }
function newGroup() {
  return { store: native(H.wasmStore, clock()), objects: new Map(), bridges: new WeakMap() };
}
let standalone;
function standaloneGroup() {
  let group = standalone?.deref();
  if (!group) {
    group = newGroup();
    standalone = new WeakRef(group);
  }
  return group;
}
function requiredModule(value, api) {
  const module = modules.get(value);
  if (!module) throw new TypeError('WebAssembly.' + api + '(): Argument 0 must be a WebAssembly.Module');
  return module;
}
function properties(value, api) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function'))
    throw new TypeError('WebAssembly.' + api + '(): Argument 0 must be a descriptor');
}
function limit(api, property, input, minimum = 0, maximum = 0xffffffff) {
  const label = 'WebAssembly.' + api + '(): ' + property;
  if (input === undefined) throw new TypeError(label + ' is required');
  const n = +input;
  switch (core.limit(n, minimum, maximum)) {
    case 1: throw new TypeError(label + ' must be non-negative');
    case 2: throw new TypeError(label + ' must be a valid number');
    case 3: throw new RangeError(label + ': value ' + Math.trunc(n) + ' is below the lower bound ' + minimum);
    case 4: throw new RangeError(label + ': value ' + Math.trunc(n) + ' is above the upper bound ' + maximum);
    default: return Math.trunc(n);
  }
}
function limits(api, descriptor, maximum) {
  const address = descriptor.address;
  if (address !== undefined && String(address) !== 'i32') {
    if (String(address) === 'i64') return R.unsupported('WebAssembly.' + api + ' address i64');
    throw new TypeError('WebAssembly.' + api + "(): Unknown address type '" + address + "'; pass 'i32' or 'i64'");
  }
  const initial = limit(api, "Property 'initial'", descriptor.initial, 0, maximum);
  const max = descriptor.maximum;
  return [initial, max === undefined ? -1 : limit(api, "Property 'maximum'", max, initial, maximum)];
}
function checkOptions(options) {
  if (!options || typeof options !== 'object') return;
  if (options.builtins && Array.from(options.builtins).length)
    R.unsupported('WebAssembly compileOptions.builtins');
  if (typeof options.importedStringConstants === 'string')
    R.unsupported('WebAssembly compileOptions.importedStringConstants');
}

function prepare(bytes, options, api) {
  checkOptions(options);
  if (!bytes.length) throw new CompileError('WebAssembly.' + api + '(): BufferSource argument is empty');
  const handle = native(H.wasmModule, clock(), bytes.buffer);
  switch (core.threads(bytes)) {
    case 1: return R.unsupported('WebAssembly memory.atomic.wait and memory.atomic.notify');
    case 2: return R.unsupported('WebAssembly instruction encoding');
    case 3: return R.unsupported('WebAssembly shared memory above QuickJS limit');
  }
  const imports = native(H.wasmEntries, handle, true);
  const exports = native(H.wasmEntries, handle, false);
  const indexes = [];
  const sections = [];
  const valid = core.scan(bytes, (name, nameLength, data, dataLength) => {
    sections.push({ name: R.bytes.read(bytes.subarray(name, name + nameLength), 'utf8'), data, dataLength });
  }, index => indexes.push(index));
  if (!valid || indexes.length !== exports.length) throw new CompileError('Invalid Wasm section offsets');
  return { handle, bytes, imports, exports, indexes, sections };
}
class Module {
  constructor(buffer, options = undefined) {
    modules.set(this, prepare(source(buffer, 'Module'), options, 'Module'));
  }
  static imports(value) {
    return requiredModule(value, 'Module.imports').imports.map(
      item => ({ module: item.module, name: item.name, kind: core.kind(item.kind) }));
  }
  static exports(value) {
    return requiredModule(value, 'Module.exports').exports.map(
      item => ({ name: item.name, kind: core.kind(item.kind) }));
  }
  static customSections(value, sectionName) {
    const module = requiredModule(value, 'Module.customSections');
    if (arguments.length < 2) throw new TypeError('WebAssembly.Module.customSections(): Argument 1 is required');
    const name = '' + sectionName;
    return module.sections.filter(section => section.name === name).map(
      section => module.bytes.slice(section.data, section.data + section.dataLength).buffer);
  }
}
R.isWasmModule = value => modules.has(value);
R.isWasmObject = value => instances.has(value) || handles.has(value);
R.cloneWasmModule = value => {
  const result = Object.create(Module.prototype);
  modules.set(result, modules.get(value));
  return result;
};
R.wasmModuleBytes = value => modules.get(value).bytes;

function state(value, expected) {
  const item = handles.get(value);
  if (!item || item.info.kind !== expected) throw new TypeError('Incompatible WebAssembly receiver');
  return item;
}
function attach(group, key, info, value) {
  handles.set(value, { group, key, info });
  group.objects.set(key, value);
  return value;
}
function toNative(group, type, value) {
  if (type === 5) {
    if (value === null) return null;
    const item = handles.get(value);
    if (item?.info.kind !== 0) throw new TypeError('Expected a WebAssembly function or null');
    if (item.group === group) return item.key;
    if (group.bridges.has(value)) return group.bridges.get(value);
    const callback = importFunction(group, item.info, value);
    const key = native(H.wasmBridge, group.store, item.group.store, item.key, callback);
    group.bridges.set(value, key);
    group.objects.set(key, value);
    return key;
  }
  if (type === 6) return value;
  if (type < 0 || type > 3) throw new TypeError('Unsupported WebAssembly value type');
  return core.numeric(type, value);
}
function fromNative(group, type, value) {
  return type === 5 && value !== null ? exported(group, value) : value;
}
function guestFunction(group, key, info, name) {
  const fn = (...values) => {
    const args = info.params.map((type, i) => toNative(group, type, values[i]));
    const result = native(H.wasmCall, group.store, key, args);
    if (info.results.length === 0) return undefined;
    if (info.results.length === 1) return fromNative(group, info.results[0], result);
    return info.results.map((type, i) => fromNative(group, type, result[i]));
  };
  Object.defineProperties(fn, {
    name: { value: String(name), configurable: true },
    length: { value: info.params.length, configurable: true }
  });
  return fn;
}
function exported(group, key, descriptor, index = key) {
  if (group.objects.has(key)) return group.objects.get(key);
  const info = descriptor || native(H.wasmType, group.store, key);
  let value;
  switch (info.kind) {
    case 0: value = guestFunction(group, key, info, index); break;
    case 1: value = Object.create(Global.prototype); break;
    case 2: value = Object.create(Table.prototype); break;
    case 3: value = Object.create(Memory.prototype); break;
    default: return R.unsupported('WebAssembly export ' + core.kind(info.kind));
  }
  return attach(group, key, info, value);
}

function importFunction(group, info, fn) {
  const item = handles.get(fn);
  if (item?.group === group && item.info.kind === 0) return item.key;
  return (...values) => {
    const args = info.params.map((type, i) => fromNative(group, type, values[i]));
    const result = Reflect.apply(fn, undefined, args);
    if (!info.results.length) return [];
    if (info.results.length === 1) return [toNative(group, info.results[0], result)];
    const parts = Array.from(result);
    if (parts.length !== info.results.length) throw new TypeError('WebAssembly import result length mismatch');
    return info.results.map((type, i) => toNative(group, type, parts[i]));
  };
}
function link(compiled, imports) {
  if (imports !== undefined && (imports === null ||
    (typeof imports !== 'object' && typeof imports !== 'function')))
    throw new TypeError('WebAssembly.Instance(): Argument 1 must be an object');
  let group;
  const values = compiled.imports.map(info => {
    const ns = imports?.[info.module];
    if (!ns || (typeof ns !== 'object' && typeof ns !== 'function'))
      throw new TypeError('WebAssembly.Instance(): Missing import module "' + info.module + '"');
    const value = ns[info.name];
    if (info.kind === 0 && typeof value === 'function') return value;
    const item = handles.get(value);
    if (info.kind === 1 && !info.mutable && item?.info.kind !== 1) {
      if (info.value === 6 || (info.value === 5 && (value === null || item?.info.kind === 0)) ||
          (info.value === 1 ? typeof value === 'bigint' : typeof value === 'number')) return value;
    }
    if (!item || item.info.kind !== info.kind)
      throw new LinkError('WebAssembly.Instance(): Invalid import "' + info.module + '.' + info.name + '"');
    if (info.kind === 3 && !!info.shared !== !!item.info.shared)
      throw new LinkError('WebAssembly.Instance(): Memory shared state mismatch');
    if (info.shared) return value;
    if (group && item.group !== group) return R.unsupported('WebAssembly imports from multiple stores');
    group = item.group;
    return value;
  });
  group ??= newGroup();
  const bindings = values.map((value, i) => {
    const info = compiled.imports[i];
    if (info.kind === 0) return importFunction(group, info, value);
    if (info.kind === 1 && handles.get(value)?.info.kind !== 1)
      return native(H.wasmNewGlobal, group.store, info.value, false, toNative(group, info.value, value));
    if (info.shared && handles.get(value).group !== group)
      return adoptShared(group, R.packWasmMemory(value));
    return handles.get(value).key;
  });
  const keys = native(H.wasmInstance, group.store, compiled.handle, bindings);
  // An export can refer directly to an import. Wasm index spaces start
  // with imports of the same kind, so use those identities even when the C
  // engine returns a distinct handle to the same global or memory.
  const identities = [[], [], [], []];
  for (let i = 0; i < compiled.imports.length; ++i) {
    const type = compiled.imports[i].kind;
    identities[type].push(handles.get(values[i])?.info.kind === type ? values[i] : undefined);
  }
  const result = Object.create(null);
  for (let i = 0; i < keys.length; ++i) {
    const info = compiled.exports[i];
    const index = compiled.indexes[i];
    const existing = identities[info.kind][index];
    const value = existing ?? exported(group, keys[i], info, index);
    identities[info.kind][index] = value;
    group.objects.set(keys[i], value);
    result[info.name] = value;
  }
  return Object.freeze(result);
}
class Instance {
  constructor(module, imports = undefined) {
    instances.set(this, link(requiredModule(module, 'Instance'), imports));
  }
  get exports() {
    if (!instances.has(this)) throw new TypeError('Incompatible WebAssembly.Instance receiver');
    return instances.get(this);
  }
}
const growable = Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'growable').get;
function adoptShared(group, buffer) {
  return native(H.wasmAdoptMemory, group.store, buffer, growable.call(buffer));
}
function memoryBuffer(value, mode) {
  const { group, key, info } = state(value, 3);
  const result = mode === undefined ? native(H.wasmMemory, group.store, key)
    : native(H.wasmMemory, group.store, key, mode);
  if (info.shared) return Object.freeze(result);
  R.markAsUntransferable(result);
  return result;
}
R.isSharedWasmMemory = value => {
  const info = handles.get(value)?.info;
  return info?.kind === 3 && info.shared === true;
};
R.packWasmMemory = value => memoryBuffer(value);
R.unpackWasmMemory = buffer => {
  const group = standaloneGroup();
  const key = adoptShared(group, Object.freeze(buffer));
  return attach(group, key, { kind: 3, shared: true }, Object.create(Memory.prototype));
};

class Memory {
  constructor(descriptor) {
    properties(descriptor, 'Memory');
    const [initial, maximum] = limits('Memory', descriptor, 65536);
    const shared = !!descriptor.shared;
    if (shared && maximum === -1)
      throw new TypeError('WebAssembly.Memory(): If shared is true, maximum property should be defined.');
    const group = standaloneGroup();
    const key = native(H.wasmNewMemory, group.store, initial, maximum, shared);
    attach(group, key, { kind: 3, shared }, this);
  }
  grow(delta) {
    const { group, key } = state(this, 3);
    return native(H.wasmMemory, group.store, key, limit('Memory.grow', 'Argument 0', delta));
  }
  get buffer() { return memoryBuffer(this); }
  toFixedLengthBuffer() { return memoryBuffer(this, false); }
  toResizableBuffer() { return memoryBuffer(this, true); }
}
function defaultValue(type) {
  if (type === 5) return null;
  if (type === 6) return undefined;
  return type === 1 ? 0n : 0;
}
class Global {
  constructor(descriptor, initial = undefined) {
    properties(descriptor, 'Global');
    const mutable = !!descriptor.mutable;
    const value = core.element('' + descriptor.value);
    if (value < 0)
      throw new TypeError("WebAssembly.Global(): Descriptor property 'value' must be a WebAssembly type");
    if (initial === undefined) initial = defaultValue(value);
    const group = (value === 5 && handles.get(initial)?.group) || standaloneGroup();
    const key = native(H.wasmNewGlobal, group.store, value, mutable, toNative(group, value, initial));
    attach(group, key, { kind: 1, mutable, value }, this);
  }
  valueOf() {
    const { group, key, info } = state(this, 1);
    return fromNative(group, info.value, native(H.wasmGlobal, group.store, key));
  }
  get value() { return Global.prototype.valueOf.call(this); }
  set value(value) {
    const { group, key, info } = state(this, 1);
    if (!info.mutable) throw new TypeError('WebAssembly.Global.value: Can\'t set the value of an immutable global.');
    native(H.wasmGlobal, group.store, key, toNative(group, info.value, value));
  }
}
class Table {
  constructor(descriptor, initial = undefined) {
    properties(descriptor, 'Table');
    const element = core.element('' + descriptor.element);
    if (element !== 5 && element !== 6)
      throw new TypeError("WebAssembly.Table(): Descriptor property 'element' must be a WebAssembly reference type");
    const [size, maximum] = limits('Table', descriptor, 10000000);
    if (arguments.length < 2) initial = defaultValue(element);
    const group = (element === 5 && handles.get(initial)?.group) || standaloneGroup();
    const key = native(H.wasmNewTable, group.store, element, size, maximum, toNative(group, element, initial));
    attach(group, key, { kind: 2, element }, this);
  }
  get length() {
    const { group, key } = state(this, 2);
    return native(H.wasmTable, group.store, key);
  }
  grow(delta, value = undefined) {
    const { group, key, info } = state(this, 2);
    const n = limit('Table.grow', 'Argument 0', delta);
    if (arguments.length < 2) value = defaultValue(info.element);
    return native(H.wasmTable, group.store, key, n, toNative(group, info.element, value), true);
  }
  set(index, value) {
    const { group, key, info } = state(this, 2);
    const n = limit('Table.set', 'Argument 0', index);
    if (arguments.length < 2) value = defaultValue(info.element);
    native(H.wasmTable, group.store, key, n, toNative(group, info.element, value));
  }
  get(index) {
    const { group, key, info } = state(this, 2);
    const n = limit('Table.get', 'Argument 0', index);
    return fromNative(group, info.element, native(H.wasmTable, group.store, key, n));
  }
}
function validate(buffer, options = undefined) {
  const bytes = source(buffer, 'validate');
  checkOptions(options);
  return !!bytes.length && native(H.wasmModule, clock(), bytes.buffer, true) && core.threads(bytes) === 0;
}
async function compile(buffer, options = undefined) {
  const result = Object.create(Module.prototype);
  modules.set(result, prepare(source(buffer, 'compile'), options, 'compile'));
  return result;
}
async function instantiate(input, imports = undefined, options = undefined) {
  if (modules.has(input)) return new Instance(input, imports);
  const module = await compile(input, options);
  return { module, instance: new Instance(module, imports) };
}
async function consumeResponse(source) {
  const response = await source;
  if (!(response instanceof Response))
    throw Object.assign(new TypeError('Expected a Response or Promise for a Response'), { code: 'ERR_INVALID_ARG_TYPE' });
  const type = response.headers.get('Content-Type');
  if (type !== 'application/wasm' || !response.ok || response.bodyUsed)
    throw Object.assign(new TypeError('Invalid WebAssembly response'), { code: 'ERR_WEBASSEMBLY_RESPONSE' });
  return response.arrayBuffer();
}
async function compileStreaming(response, options = undefined) {
  return compile(await consumeResponse(response), options);
}
async function instantiateStreaming(response, imports = undefined, options = undefined) {
  return instantiate(await consumeResponse(response), imports, options);
}
const api = { compile, validate, instantiate, compileStreaming, instantiateStreaming };
for (const Type of [Module, Instance, Table, Memory, Global, CompileError, LinkError, RuntimeError]) {
  Object.defineProperty(api, Type.name, { value: Type, configurable: true, writable: true });
  if (Type.prototype instanceof Error) continue;
  Object.defineProperty(Type.prototype, Symbol.toStringTag, { value: 'WebAssembly.' + Type.name, configurable: true });
  for (const key of Object.getOwnPropertyNames(Type.prototype)) {
    if (key !== 'constructor') Object.defineProperty(Type.prototype, key, { enumerable: true });
  }
}
Object.defineProperty(api, Symbol.toStringTag, { value: 'WebAssembly', configurable: true });
Object.defineProperty(globalThis, 'WebAssembly', { value: api, configurable: true, writable: true });

// Each vm context has independent constructors and prototypes. Keep the
// Wasmtime handles in the same private maps so a module that was compiled
// outside a context can still be inspected or instantiated inside it.
R.installVmWasm = (target, enabled) => {
  const { Object: Obj, Function: Func, Promise: Task, Array: List, ArrayBuffer: Bytes } = target;
  const namespace = Object.create(Obj.prototype);
  const converted = new Map([[TypeError.prototype, target.TypeError.prototype],
                             [RangeError.prototype, target.RangeError.prototype]]);
  const classes = Object.create(null);
  function convert(error) {
    if (error && typeof error === 'object' && H.objectKind(error) === 'Error') {
      const proto = converted.get(Object.getPrototypeOf(error));
      if (proto) Object.setPrototypeOf(error, proto);
    }
    return error;
  }
  function permit(action) {
    if (!enabled) throw new classes.CompileError(
      'WebAssembly.' + action + '(): Wasm code generation disallowed by embedder');
  }
  function method(name, length, fn) {
    const result = { [name](...args) {
      try { return fn(this, args); } catch (error) { throw convert(error); }
    } }[name];
    Object.setPrototypeOf(result, Func.prototype);
    Object.defineProperty(result, 'length', {value:length, configurable:true});
    return result;
  }
  function asynchronous(name, fn) {
    return method(name, 1, (_, args) => new Task((resolve, reject) => {
      try { resolve(fn(...args)); } catch (error) { reject(convert(error)); }
    }));
  }
  function makeModule(action, buffer, options) {
    permit(action);
    const result = Object.create(classes.Module.prototype);
    modules.set(result, prepare(source(buffer, action), options, action));
    return result;
  }
  function makeInstance(input, imports, options) {
    if (modules.has(input)) return new classes.Instance(input, imports);
    const module = makeModule('instantiate', input, options);
    return Object.assign(Object.create(Obj.prototype), {
      module, instance: new classes.Instance(module, imports)
    });
  }
  namespace.compile = asynchronous('compile', (...args) => makeModule('compile', ...args));
  namespace.validate = method('validate', 1, (_, args) => validate(...args));
  namespace.instantiate = asynchronous('instantiate', makeInstance);
  for (const Type of [Module, Instance, Table, Memory, Global]) {
    const name = Type.name;
    const Ctor = { [name]: class {
      constructor(arg, ...rest) {
        if (Type === Module) permit('Module');
        try { return Reflect.construct(Type, [arg, ...rest], new.target); }
        catch (error) { throw convert(error); }
      }
    } }[name];
    Object.setPrototypeOf(Ctor, Func.prototype);
    Object.setPrototypeOf(Ctor.prototype, Obj.prototype);
    for (const key of Reflect.ownKeys(Type.prototype)) {
      if (key === 'constructor') continue;
      const desc = Object.getOwnPropertyDescriptor(Type.prototype, key);
      for (const field of ['value', 'get', 'set']) {
        const fn = desc[field];
        if (typeof fn === 'function')
          desc[field] = method(fn.name, fn.length, (self, args) => Reflect.apply(fn, self, args));
      }
      Object.defineProperty(Ctor.prototype, key, desc);
    }
    classes[name] = Ctor;
  }
  for (const key of ['imports', 'exports', 'customSections']) {
    const fn = Module[key];
    Object.defineProperty(classes.Module, key, {
      value: method(key, fn.length, (_, args) => List.from(fn(...args), entry =>
        key === 'customSections' ? Object.setPrototypeOf(entry, Bytes.prototype)
          : Object.assign(Object.create(Obj.prototype), entry))),
      writable: true, configurable: true
    });
  }
  for (const Type of [CompileError, LinkError, RuntimeError]) {
    const name = Type.name;
    const Ctor = { [name]: class extends target.Error {
      constructor(message, options = undefined) { super(message, options); }
    } }[name];
    for (const [key, value] of [['name', name], ['message', '']])
      Object.defineProperty(Ctor.prototype, key, {value, writable:true, configurable:true});
    converted.set(Type.prototype, Ctor.prototype);
    classes[name] = Ctor;
  }
  for (const [key, value] of Object.entries(classes))
    Object.defineProperty(namespace, key, {value, configurable:true, writable:true});
  for (const key of ['compileStreaming', 'instantiateStreaming']) {
    namespace[key] = asynchronous(key, (response, ...rest) => {
      permit(key);
      return consumeResponse(response).then(bytes => key === 'compileStreaming'
        ? makeModule(key, bytes, ...rest) : makeInstance(bytes, ...rest)).catch(error => { throw convert(error); });
    });
  }
  Object.defineProperty(namespace, Symbol.toStringTag, {value:'WebAssembly', configurable:true});
  Object.defineProperty(target, 'WebAssembly', {value:namespace, configurable:true, writable:true});
};
