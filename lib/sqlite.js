// SQLite owns the database pages. The JS API never gives the library a view
// into memory that a parameter getter or a callback could detach or reuse.
const sql = H.sqlite;
const core = R.sqliteCore;
const create = Symbol('constructor');
// Keep state on the owners so the collector can trace cycles through
// a database callback, a tag store and its cached statements. A permanent
// WeakMap in QuickJS would hold the value side of those cycles alive.
let databaseState, statementState, sessionState, storeState, cursorState;
const typedSize = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype), 'byteLength').get;
const limitKeys = ['length', 'sqlLength', 'column', 'exprDepth', 'compoundSelect', 'vdbeOp',
  'functionArg', 'attach', 'likePatternLength', 'variableNumber', 'triggerDepth'];
const counterKeys = ['fullscanStep', 'sort', 'autoindex', 'vmStep', 'reprepare', 'run',
  'filterMiss', 'filterHit'];
const settings = {
  allowBareNamedParameters: true, allowUnknownNamedParameters: false,
  readBigInts: false, returnArrays: false,
};

function raise(code, message, Ctor = Error) {
  throw Object.assign(new Ctor(message), {code});
}
function type(message) { raise('ERR_INVALID_ARG_TYPE', message, TypeError); }
function invalid(message) { raise('ERR_INVALID_ARG_VALUE', message, TypeError); }
function range(message) { raise('ERR_OUT_OF_RANGE', message, RangeError); }
function state(message) { raise('ERR_INVALID_STATE', message); }
function illegal() { raise('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor'); }
function expect(value, name, kind) {
  if (value === null || typeof value !== kind)
    type('The "' + name + '" argument must be ' + (kind === 'object' ? 'an ' : 'a ') + kind + '.');
  return value;
}
function integer(value, name) {
  if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647)
    type('The "' + name + '" argument must be an integer.');
  return value;
}
function option(obj, key, kind, fallback) {
  const v = obj[key];
  return v === undefined ? fallback : expect(v, 'options.' + key, kind);
}
function options(input, base) {
  const out = {};
  for (const key of Object.keys(base)) out[key] = option(input, key, 'boolean', base[key]);
  return out;
}
function access(object, name, get, set) {
  Object.defineProperty(object, name, {get, set, enumerable: true});
}
function filename(value, name) {
  if (value != null && typeof value === 'object' && typeof value.href === 'string') {
    const url = new URL(value.href);
    if (url.protocol !== 'file:') raise('ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file:', TypeError);
    value = R.builtins.url.fileURLToPath(url);
  }
  if (value instanceof Uint8Array) value = Buffer.from(value).toString();
  if (typeof value !== 'string' || value.includes('\0'))
    type('The "' + name + '" argument must be a string, Uint8Array, or URL without null bytes.');
  return value;
}
function lookup(read, key) {
  const s = read(key);
  if (!s) raise('ERR_INVALID_THIS', 'Invalid receiver', TypeError);
  return s;
}
function open(db) {
  const d = lookup(databaseState, db);
  if (!d.handle) state('database is not open');
  return d;
}
function handle(db) { return open(db).handle; }
// Reject execution before touching the statement cursor or invoking any
// options getters. Read-only metadata is still available to an authorizer.
function accessible(db) {
  const d = open(db);
  if (d.authorizing) state('database cannot be accessed from an authorizer callback');
  return d;
}
function authorizer(d, fn) {
  return (...args) => {
    d.authorizing = true;
    try {
      const code = fn(...args);
      if (!Number.isInteger(code) || code < -2147483648 || code > 2147483647 || Object.is(code, -0))
        throw new TypeError('Authorizer callback must return an integer authorization code');
      if (code !== sql.constants.SQLITE_OK && code !== sql.constants.SQLITE_DENY &&
          code !== sql.constants.SQLITE_IGNORE)
        throw new RangeError('Authorizer callback returned a invalid authorization code');
      return code;
    } finally {
      d.authorizing = false;
    }
  };
}
function trace(db) {
  const d = accessible(db);
  const channel = R.builtins.diagnostics_channel.channel('sqlite.db.query');
  if (channel.hasSubscribers !== !!d.observer) {
    d.observer = channel.hasSubscribers ?
      (sql, duration) => channel.publish({sql, database:db, duration}) : undefined;
    sql.trace(d.handle, d.observer);
  }
  return d.handle;
}
function buffer(value) {
  const bytes = ArrayBuffer.isView(value) ?
    new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
  return new Uint8Array(bytes).buffer;
}
function blob(value) {
  return ArrayBuffer.isView(value) || value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer);
}
// SQLite expects UTF-8. Replace unpaired UTF-16 surrogates before
// passing a string across the native boundary, preserving embedded NULs.
const wellFormed = String.prototype.toWellFormed;
function sqlText(value) {
  return typeof value === 'string' ? wellFormed.call(value) : value;
}
function sqliteValue(value, index) {
  if (typeof value === 'bigint' && BigInt.asIntN(64, value) !== value)
    invalid('BigInt value is too large to bind.');
  if (value == null || ['number', 'boolean', 'string', 'bigint'].includes(typeof value)) return sqlText(value);
  // Both binding and function results use SQLITE_TRANSIENT. SQLite checks
  // the byte length and copies the in-bounds span before returning to JS.
  if (blob(value)) return value;
  type('Provided value cannot be bound to SQLite parameter ' + index + '.');
}
function jsValue(value, big) {
  if (typeof value === 'bigint' && !big) {
    if (value > 9007199254740991n || value < -9007199254740991n)
      range('Value is too large to be represented as a JavaScript number: ' + value);
    return Number(value);
  }
  return value instanceof ArrayBuffer ? new Uint8Array(value) : value;
}
const limitsPrototype = (function() {}).prototype;
function limits(ref) {
  const obj = Object.create(null);
  function owner() {
    const db = ref.deref();
    if (!db) state('database is not open');
    return db;
  }
  for (const [id, key] of limitKeys.entries()) {
    access(obj, key, () => sql.limit(handle(owner()), id, -1), value => {
      const d = accessible(owner());
      if (value === Infinity) value = 2147483647;
      if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647 || Object.is(value, -0))
        type('Limit value must be a non-negative integer or Infinity.');
      if (value < 0) range('Limit value must be non-negative.');
      sql.limit(d.handle, id, value);
      d.limits[id] = value;
    });
  }
  return sql.limitsObject(limitsPrototype, obj);
}

// Native SQLite constructors have a writable prototype. Methods on that
// prototype are enumerable and expose no formal parameters.
function sqliteClass(Type, publicConstructor = false) {
  const init = function(...args) {
    if (!new.target) {
      if (!publicConstructor) illegal();
      raise('ERR_CONSTRUCT_CALL_REQUIRED', 'Cannot call constructor without `new`', TypeError);
    }
    return Reflect.construct(Type, args, new.target);
  };
  Object.defineProperty(init, 'name', {value:Type.name});
  const proto = init.prototype = Type.prototype;
  delete proto.constructor;
  for (const key of Reflect.ownKeys(proto)) {
    const fn = proto[key];
    Object.defineProperty(fn, 'length', {value:0});
    if (typeof key === 'symbol') Object.defineProperty(fn, 'name', {value:''});
    Object.defineProperty(proto, key, {enumerable:true});
  }
  Object.defineProperty(proto, 'constructor', {value:init, writable:true, configurable:true});
  return init;
}

const Database = sqliteClass(class Database {
  #state;
  static { databaseState = obj => obj && typeof obj === 'object' && #state in obj ? obj.#state : undefined; }
  constructor(path, opts = {}) {
    path = filename(path, 'path');
    expect(opts, 'options', 'object');
    const config = options(opts, {
      open: true, readOnly: false, enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false, allowExtension: false, defensive: true,
    });
    if (config.allowExtension) R.unsupported('Database allowExtension (external extensions are disabled)');
    if (!config.defensive) R.unsupported('Database defensive=false (defensive mode is required)');
    const timeout = opts.timeout;
    config.timeout = timeout === undefined ? 0 : integer(timeout, 'options.timeout');
    const d = {path, config, handle:null, defaults: options(opts, settings), limits:[], generation:0,
               authorizer:null, authorizing:false, observer:undefined};
    const initial = option(opts, 'limits', 'object', {});
    for (const [id, key] of limitKeys.entries()) {
      const n = initial[key];
      if (n === undefined) continue;
      d.limits[id] = integer(n, 'options.limits.' + key);
      if (n < 0) range('The "options.limits.' + key + '" argument must be non-negative.');
    }
    this.#state = d;
    this[Symbol.for('sqlite-type')] = 'node:sqlite';
    const view = limits(new WeakRef(this));
    access(this, 'isOpen', () => !!d.handle);
    access(this, 'isTransaction', () => sql.transaction(handle(this)));
    access(this, 'limits', () => view);
    if (config.open) Database.prototype.open.call(this);
  }
  open() {
    const d = lookup(databaseState, this);
    if (d.handle) state('database is already open');
    const c = d.config;
    d.handle = sql.open(d.path, c.readOnly, c.timeout, c.enableForeignKeyConstraints,
                        c.enableDoubleQuotedStringLiterals);
    d.limits.forEach((n, id) => sql.limit(d.handle, id, n));
    if (d.authorizer) sql.authorizer(d.handle, d.authorizer);
    d.generation++;
  }
  close() {
    const d = open(this);
    if (sql.inCallback(d.handle)) state('database cannot be closed while in a callback');
    try { sql.close(d.handle); }
    finally {
      // A throwing iterator cleanup does not undo the close.
      d.handle = null;
      d.observer = undefined;
    }
  }
  [Symbol.dispose]() {
    if (!lookup(databaseState, this).handle) return;
    try { Database.prototype.close.call(this); }
    catch { /* Database disposal suppresses close errors. */ }
  }
  prepare(text, opts = {}) {
    const d = accessible(this);
    expect(text, 'sql', 'string');
    expect(opts, 'options', 'object');
    const config = options(opts, d.defaults);
    const persistent = option(opts, 'persistent', 'boolean', false);
    const h = sql.prepare(handle(this), sqlText(text), persistent);
    if (h === null) invalid('The SQL query contains no statements.');
    const plan = core.plan();
    const names = sql.names(h);
    for (const key of names) core.add(plan, key ?? '');
    return new Statement(create, {db:this, h, plan, names, cursor:core.cursor(), config,
                                  generation:d.generation});
  }
  exec(text) { sql.exec(trace(this), sqlText(expect(text, 'sql', 'string'))); }
  function(name, opts, fn) {
    accessible(this);
    expect(name, 'name', 'string');
    if (typeof opts === 'function') { fn = opts; opts = {}; }
    expect(fn, 'function', 'function');
    register(this, name, opts, fn, null);
  }
  createTagStore(capacity = 1000) {
    accessible(this);
    const message = 'The "maxSize" argument must be a positive integer.';
    if (typeof capacity !== 'number') type(message);
    if (!Number.isInteger(capacity) || capacity <= 0 || capacity > 2147483647) range(message);
    return new SQLTagStore(create, this, capacity);
  }
  location(dbName = 'main') { return sql.location(handle(this), expect(dbName, 'dbName', 'string')); }
  aggregate(name, opts) {
    accessible(this);
    expect(name, 'name', 'string');
    expect(opts, 'options', 'object');
    const start = opts.start;
    if (start === undefined || (start !== null && typeof start === 'object') || typeof start === 'symbol')
      type('The "options.start" argument must be a function or a primitive value.');
    const step = expect(opts.step, 'options.step', 'function');
    const inverse = option(opts, 'inverse', 'function');
    const result = option(opts, 'result', 'function');
    register(this, name, opts, step, {start, inverse, result});
  }
  createSession(opts = {}) {
    const d = accessible(this);
    expect(opts, 'options', 'object');
    const name = option(opts, 'db', 'string', 'main');
    const table = option(opts, 'table', 'string', null);
    const h = sql.session(handle(this), name, table);
    return new Session(create, {db:this, generation:d.generation, h});
  }
  applyChangeset(bytes, opts = {}) {
    accessible(this);
    if (!(bytes instanceof Uint8Array)) type('The "changeset" argument must be a Uint8Array.');
    expect(opts, 'options', 'object');
    const filter = option(opts, 'filter', 'function');
    const conflict = option(opts, 'onConflict', 'function');
    return sql.apply(handle(this), buffer(bytes), filter, conflict);
  }
  enableLoadExtension(allow) {
    accessible(this);
    if (expect(allow, 'allow', 'boolean'))
      state('Cannot enable extension loading because it was disabled at database creation.');
  }
  enableDefensive(enabled) {
    accessible(this);
    if (!expect(enabled, 'active', 'boolean')) R.unsupported('Database.enableDefensive(false)');
    // The connection is opened with SQLITE_DBCONFIG_DEFENSIVE permanently on.
    sql.defensive(handle(this));
  }
  loadExtension() {
    open(this);
    state('extension loading is not allowed');
  }
  serialize(dbName = 'main') {
    return new Uint8Array(sql.serialize(accessible(this).handle, expect(dbName, 'dbName', 'string')));
  }
  deserialize(bytes, opts = {}) {
    const d = open(this);
    // Reject reentry before a getter can run. The host rechecks the
    // connection after user code has had a chance to close or reopen it.
    if (sql.inCallback(d.handle)) state('database cannot be deserialized while in a callback');
    if (!(bytes instanceof Uint8Array)) type('The "buffer" argument must be a Uint8Array.');
    const length = typedSize.call(bytes);
    if (!length) invalid('The "buffer" argument must not be empty.');
    expect(opts, 'options', 'object');
    const name = option(opts, 'dbName', 'string', 'main');
    sql.deserialize(handle(this), name, bytes, length);
    d.generation++;
  }
  setAuthorizer(callback) {
    const d = accessible(this);
    if (callback !== null && typeof callback !== 'function')
      type('The "callback" argument must be a function or null.');
    const checked = callback && authorizer(d, callback);
    sql.authorizer(d.handle, checked);
    d.authorizer = checked;
  }
  createModule(name, opts) {
    accessible(this);
    expect(name, 'name', 'string');
    if (!objectValue(opts)) type('The "options" argument must be an object.');
    const columns = opts.columns;
    if (R.builtins.util.types.isProxy(columns) || !Array.isArray(columns))
      type('The "options.columns" argument must be an array.');
    const size = columns.length;
    if (!size) invalid('The "options.columns" array must not be empty.');
    const rows = expect(opts.rows, 'options.rows', 'function');
    const directOnly = option(opts, 'directOnly', 'boolean', false);
    const big = option(opts, 'useBigIntArguments', 'boolean', false);
    const declarations = [];
    let hidden = '';
    for (let i = 0; i < size; ++i) {
      const col = columns[i];
      if (!objectValue(col)) type('Each column in "options.columns" must be an object.');
      const id = col.name;
      if (typeof id !== 'string') type('The column "name" property must be a string.');
      const kind = col.type;
      if (typeof kind !== 'string') type('The column "type" property must be a string.');
      const flag = col.hidden;
      if (flag !== undefined && typeof flag !== 'boolean')
        type('The column "hidden" property must be a boolean.');
      if (!['INTEGER', 'TEXT', 'REAL', 'BLOB', 'ANY'].includes(kind))
        invalid("The column \"type\" property must be one of 'INTEGER', 'TEXT', 'REAL', 'BLOB', or 'ANY'.");
      declarations.push('"' + id.replaceAll('"', '""') + '" ' + kind + (flag ? ' HIDDEN' : ''));
      hidden += flag ? '1' : '0';
    }
    // Column and options getters may have closed or reopened the database.
    const schema = 'CREATE TABLE x(' + declarations.join(', ') + ')';
    sql.createModule(handle(this), sqlText(name), sqlText(schema), hidden, directOnly, tableScan(rows, big));
  }
}, true);

function objectValue(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

// Each SQLite scan owns an independent iterator and a lazy row. Protocol
// errors go back through the virtual table's zErrMsg. Exceptions from user
// code propagate as the original JavaScript value.
function tableScan(rows, big) {
  return args => {
    const values = rows(...args.map(value => jsValue(value, big)));
    if (!objectValue(values)) return 'The "options.rows" function must return an iterable object';
    const method = values[Symbol.iterator];
    const iterator = typeof method === 'function' ? Reflect.apply(method, values, []) : values;
    if (!objectValue(iterator))
      return "The \"options.rows\" iterable's Symbol.iterator method must return an object";
    let row;
    return {
      __proto__: null,
      next() {
        const next = iterator.next;
        if (typeof next !== 'function') return 'The "options.rows" iterator must have a next() method';
        const item = Reflect.apply(next, iterator, []);
        if (!objectValue(item))
          return "The \"options.rows\" iterator's next() method must return an object";
        if (item.done) return false;
        row = item.value;
        return true;
      },
      column(i) { return objectValue(row) ? sqlText(row[i]) : null; },
      close() {
        const finish = iterator.return;
        if (typeof finish === 'function') Reflect.apply(finish, iterator, []);
      },
    };
  };
}

function arityOf(fn, key) {
  const n = fn.length;
  if (!Number.isInteger(n) || n < -2147483648 || n > 2147483647)
    type('The "' + key + '.length" property must be an integer.');
  return n;
}

function register(db, name, opts, fn, aggregate) {
  expect(opts, 'options', 'object');
  const config = options(opts, {useBigIntArguments:false, varargs:false, deterministic:false, directOnly:false});
  const arity = config.varargs ? -1 : aggregate ?
    Math.max(1, arityOf(fn, 'options.step'),
             aggregate.inverse ? arityOf(aggregate.inverse, 'options.inverse') : 0) - 1 :
    Math.max(0, arityOf(fn, 'function'));
  const kind = !aggregate ? 0 : aggregate.inverse ? 2 : 1;
  sql.function(handle(db), sqlText(name), arity, kind, config.deterministic, config.directOnly, (mode, box, row) => {
    const args = row.map(x => jsValue(x, config.useBigIntArguments));
    if (!mode) return sqlText(fn(...args));
    const {start, inverse, result} = aggregate;
    if (!box) box = {value:typeof start === 'function' ? start() : start};
    if (mode === 3) return sqlText(result ? result(box.value) : box.value);
    box.value = (mode === 1 ? fn : inverse)(box.value, ...args);
    return box;
  });
}

function finalized(s) {
  const d = databaseState(s.db);
  return !s.h || !d.handle || s.generation !== d.generation;
}
function assertion(s) {
  if (finalized(s)) state('statement has been finalized');
  return s;
}
function stmt(target) { return assertion(lookup(statementState, target)); }
function enter(s, ticket) {
  assertion(s);
  const generation = core.enter(s.cursor, ticket);
  if (generation === -1) state('statement has been finalized');
  if (generation === -2) state('statement is already being executed');
  if (generation === -3) state('iterator was invalidated');
  return generation;
}
function bind(s, args, named) {
  let start = 0;
  const first = args[0];
  const {allowBareNamedParameters:bare, allowUnknownNamedParameters:unknown} = s.config;
  if (named && first !== null && (typeof first === 'object' || typeof first === 'function') && !blob(first)) {
    const keys = Object.keys(first);
    const conflict = core.conflict(s.plan);
    if (bare && conflict) state(conflict);
    for (const name of keys) {
      const index = core.resolve(s.plan, name, bare);
      if (!index) {
        if (unknown) continue;
        state("Unknown named parameter '" + name + "'");
      }
      const value = sqliteValue(first[name], index);
      sql.bind(assertion(s).h, index, value);
    }
    start = 1;
  }
  for (let i = start; i < args.length; ++i) {
    const index = core.slot(s.plan, i - start);
    sql.bind(s.h, index, sqliteValue(args[i], index));
  }
}
function read(s, info) {
  const values = sql.step(s.h);
  if (values === null) return;
  const {returnArrays, readBigInts} = s.config;
  const result = returnArrays ? [] : Object.create(null);
  if (!returnArrays) info.columns ??= sql.columns(s.h);
  for (let i = 0; i < values.length; ++i) {
    const key = returnArrays ? i : info.columns[i].name;
    result[key] = jsValue(values[i], readBigInts);
  }
  return result;
}
function execute(target, mode, args, named = true) {
  const s = stmt(target);
  accessible(s.db);
  const ticket = enter(s, 0);
  let complete = false;
  try {
    trace(s.db);
    sql.reset(s.h, true);
    bind(s, args, named);
    if (mode === 'iterate') {
      const iter = new StatementIterator(create, {s, ticket, done:false});
      complete = true;
      return iter;
    }
    let result;
    if (mode === 'run') {
      result = sql.run(s.h);
      if (!s.config.readBigInts) {
        result.changes = jsValue(result.changes, false);
        result.lastInsertRowid = jsValue(result.lastInsertRowid, false);
      }
    } else if (mode === 'get') result = read(s, {});
    else {
      const info = {};
      result = [];
      for (;;) {
        const row = read(s, info);
        if (row === undefined) break;
        result.push(row);
      }
    }
    if (mode !== 'run') sql.reset(s.h, false);
    complete = true;
    return result;
  } finally {
    try {
      if (!complete && !finalized(s)) sql.reset(s.h, true);
    } finally { core.leave(s.cursor); }
  }
}

const Statement = sqliteClass(class Statement {
  #state;
  static { statementState = obj => obj && typeof obj === 'object' && #state in obj ? obj.#state : undefined; }
  constructor(token, s) {
    if (token !== create) illegal();
    this.#state = s;
    access(this, 'sourceSQL', () => sql.sql(stmt(this).h, false));
    access(this, 'expandedSQL', () => sql.sql(stmt(this).h, true));
  }
  iterate(...args) { return execute(this, 'iterate', args); }
  all(...args) { return execute(this, 'all', args); }
  get(...args) { return execute(this, 'get', args); }
  run(...args) { return execute(this, 'run', args); }
  columns() { return sql.columns(stmt(this).h); }
  stat(counter) {
    const s = stmt(this);
    expect(counter, 'counter', 'string');
    const id = counter === 'memused' ? 99 : counterKeys.indexOf(counter) + 1;
    if (!id) invalid('The "counter" argument is not a valid statistic name.');
    return sql.stat(s.h, id, false);
  }
  resetStats() {
    const s = stmt(this);
    for (let i = 1; i <= counterKeys.length; ++i) sql.stat(s.h, i, true);
  }
  setAllowBareNamedParameters(value) {
    stmt(this).config.allowBareNamedParameters = expect(value, 'allowBareNamedParameters', 'boolean');
  }
  setAllowUnknownNamedParameters(value) {
    stmt(this).config.allowUnknownNamedParameters = expect(value, 'enabled', 'boolean');
  }
  setReadBigInts(value) { stmt(this).config.readBigInts = expect(value, 'readBigInts', 'boolean'); }
  setReturnArrays(value) { stmt(this).config.returnArrays = expect(value, 'returnArrays', 'boolean'); }
  close() {
    const s = stmt(this);
    // A denied close must not invalidate an iterator that is still active.
    enter(s, -1);
    try { sql.finalize(s.h); }
    finally {
      if (sql.finalized(s.h)) {
        core.close(s.cursor);
        s.h = null;
      }
      core.leave(s.cursor);
    }
  }
  [Symbol.dispose]() { if (!finalized(lookup(statementState, this))) this.close(); }
});

function finish() { return {__proto__:null, done:true, value:null}; }
const StatementIterator = sqliteClass(class StatementIterator {
  #state;
  static { cursorState = obj => obj && typeof obj === 'object' && #state in obj ? obj.#state : undefined; }
  constructor(token, c) {
    if (token !== create) illegal();
    this.#state = c;
  }
  next() {
    const c = lookup(cursorState, this);
    if (c.done) return finish();
    const {s, ticket} = c;
    if (!finalized(s)) accessible(s.db);
    enter(s, ticket);
    try {
      const row = read(s, c);
      if (row !== undefined) return {__proto__:null, done:false, value:row};
      c.done = true;
      sql.reset(s.h, false);
      return finish();
    } catch (e) {
      c.done = true;
      if (!finalized(s)) sql.reset(s.h, true);
      throw e;
    } finally { core.leave(s.cursor); }
  }
  return() {
    const c = lookup(cursorState, this);
    if (c.done) return finish();
    const {s, ticket} = c;
    if (finalized(s)) { c.done = true; return finish(); }
    accessible(s.db);
    const token = core.enter(s.cursor, ticket);
    if (token === -2) state('statement is already being executed');
    c.done = true;
    if (token > 0) {
      try { sql.reset(s.h, false); } finally { core.leave(s.cursor); }
    }
    return finish();
  }
});
Object.setPrototypeOf(StatementIterator.prototype, Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())));

function currentSession(target) {
  const s = lookup(sessionState, target);
  if (open(s.db).generation !== s.generation || !s.h) state('session is not open');
  return s;
}
// QuickJS can drop the last reference in the middle of a SQLite hook.
// Keep only the native resource until the cleanup job runs, without keeping
// the database alive. The connection may also have been closed by then.
const sessionCleanup = new FinalizationRegistry(function collect(h) {
  if (!sql.sessionClose(h, true)) setImmediate(collect, h);
});
const Session = sqliteClass(class Session {
  #state;
  static { sessionState = obj => obj && typeof obj === 'object' && #state in obj ? obj.#state : undefined; }
  constructor(token, s) {
    if (token !== create) illegal();
    this.#state = s;
    sessionCleanup.register(this, s.h, this);
  }
  changeset() { return new Uint8Array(sql.changes(currentSession(this).h, false)); }
  patchset() { return new Uint8Array(sql.changes(currentSession(this).h, true)); }
  close() {
    const s = currentSession(this);
    sql.sessionClose(s.h);
    sessionCleanup.unregister(this);
    s.h = null;
  }
  [Symbol.dispose]() {
    const s = lookup(sessionState, this), d = databaseState(s.db);
    if (s.h && d.handle && d.generation === s.generation) this.close();
  }
});

function tagged(store, mode, strings, values) {
  const s = lookup(storeState, store);
  accessible(s.db);
  if (!Array.isArray(strings) || strings.length !== values.length + 1 ||
      strings.some(t => typeof t !== 'string')) type('First argument must be an array of strings (template literal).');
  const key = JSON.stringify(strings);
  let statement = s.items.get(key);
  if (statement && finalized(statementState(statement))) {
    // A close or deserialize invalidates prepared statements. Remove
    // just this stale entry, even when recompiling its SQL will fail.
    s.items.delete(key);
    core.remove(s.cache, key);
    statement = undefined;
  }
  if (!statement) {
    const text = strings.join('?');
    statement = s.db.prepare(text, {persistent:true});
    const {names} = stmt(statement);
    if (names.length !== values.length || names.some(key => key !== null)) {
      statement.close();
      invalid('SQLite parameters must be bound using template literal placeholders.');
    }
    s.items.set(key, statement);
  }
  const removed = core.touch(s.cache, key);
  if (removed) s.items.delete(removed);
  return execute(statement, mode, values, false);
}
const SQLTagStore = sqliteClass(class SQLTagStore {
  #state;
  static { storeState = obj => obj && typeof obj === 'object' && #state in obj ? obj.#state : undefined; }
  constructor(token, db, capacity) {
    if (token !== create) illegal();
    const s = {db, capacity, items:new Map(), cache:core.cache(capacity)};
    this.#state = s;
    access(this, 'capacity', () => capacity);
    access(this, 'db', () => db);
    access(this, 'size', () => s.items.size);
  }
  get(strings, ...values) { return tagged(this, 'get', strings, values); }
  all(strings, ...values) { return tagged(this, 'all', strings, values); }
  iterate(strings, ...values) { return tagged(this, 'iterate', strings, values); }
  run(strings, ...values) { return tagged(this, 'run', strings, values); }
  clear() {
    const s = lookup(storeState, this);
    s.items.clear();
    s.cache = core.cache(s.capacity);
  }
});

function backup(db, path, opts = {}) {
  if (!databaseState(db)) type('The "sourceDb" argument must be an instance of Database.');
  open(db);
  const target = filename(path, 'path');
  expect(opts, 'options', 'object');
  const rawRate = opts.rate;
  const rate = rawRate === undefined ? 100 : integer(rawRate, 'options.rate');
  if (rate <= 0) range('The "options.rate" argument must be a positive integer.');
  const source = option(opts, 'source', 'string', 'main');
  const dest = option(opts, 'target', 'string', 'main');
  const progress = option(opts, 'progress', 'function');
  // Validate immediately, including the connection state after getters.
  // Opening the destination and copying pages can reject the returned promise.
  open(db);
  return copyPages(db, target, source, dest, rate, progress);
}

async function copyPages(db, target, source, dest, rate, progress) {
  // Keep the source Database alive for the duration of the copy.
  const job = sql.backup(handle(db), target, source, dest);
  try {
    for (;;) {
      await new Promise(resolve => setImmediate(resolve));
      const status = sql.backupStep(job, rate);
      if (status === null) {
        // Another transaction holds the database. Yield to timers and
        // let it commit without reporting a fictitious progress step.
        await new Promise(resolve => setTimeout(resolve, 5));
        continue;
      }
      if (!status.remainingPages) return status.totalPages;
      if (progress) progress(status);
    }
  } finally {
    sql.backupStep(job, null);
  }
}

process.versions.sqlite = sql.version;
R.builtins.sqlite = {Database, DatabaseSync:Database, Statement, StatementSync:Statement,
                     Session, constants:sql.constants, backup};
