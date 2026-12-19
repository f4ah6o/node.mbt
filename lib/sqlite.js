// SQLite owns the database pages. The JS API never gives the library a view
// into memory that a parameter getter or a callback could detach or reuse.
const sql = H.sqlite;
const core = R.sqliteCore;
const create = Symbol('constructor');
const dbs = new WeakMap(), statements = new WeakMap(), sessions = new WeakMap();
const stores = new WeakMap(), cursors = new WeakMap();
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
function lookup(map, key) {
  const s = map.get(key);
  if (!s) raise('ERR_INVALID_THIS', 'Invalid receiver', TypeError);
  return s;
}
function open(db) {
  const d = lookup(dbs, db);
  if (!d.handle) state('database is not open');
  return d;
}
function handle(db) { return open(db).handle; }
function trace(db) {
  const d = open(db);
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
function sqliteValue(value, index) {
  if (typeof value === 'bigint' && BigInt.asIntN(64, value) !== value)
    invalid('BigInt value is too large to bind.');
  if (value == null || ['number', 'boolean', 'string', 'bigint'].includes(typeof value)) return value;
  if (blob(value)) {
    if (!ArrayBuffer.isView(value) && !value.byteLength) return null;
    return buffer(value);
  }
  if (index === 0) {
    const e = new Error(value instanceof Promise ? 'Asynchronous user-defined functions are not supported' :
      'Returned JavaScript value cannot be converted to a SQLite value');
    throw Object.assign(e, {code:'ERR_SQLITE_ERROR', errcode:1, errstr:'SQL logic error'});
  }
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
function limits(db, d) {
  const obj = {};
  for (const [id, key] of limitKeys.entries()) {
    access(obj, key, () => sql.limit(handle(db), id, -1), value => {
      const h = handle(db);
      if (value === Infinity) value = 2147483647;
      if (!Number.isInteger(value) || value > 2147483647)
        type('Limit value must be a non-negative integer or Infinity.');
      if (value < 0) range('Limit value must be non-negative.');
      sql.limit(h, id, value);
      d.limits[id] = value;
    });
  }
  return obj;
}

const Database = new Proxy(class Database {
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
    const d = {path, config, handle:null, defaults: options(opts, settings), limits:[], generation:0};
    const initial = option(opts, 'limits', 'object', {});
    for (const [id, key] of limitKeys.entries()) {
      const n = initial[key];
      if (n === undefined) continue;
      d.limits[id] = integer(n, 'options.limits.' + key);
      if (n < 0) range('The "options.limits.' + key + '" argument must be non-negative.');
    }
    dbs.set(this, d);
    this[Symbol.for('sqlite-type')] = 'node:sqlite';
    const view = limits(this, d);
    access(this, 'isOpen', () => !!d.handle);
    access(this, 'isTransaction', () => sql.transaction(handle(this)));
    access(this, 'limits', () => { open(this); return view; });
    if (config.open) Database.prototype.open.call(this);
  }
  open() {
    const d = lookup(dbs, this);
    if (d.handle) state('database is already open');
    const c = d.config;
    d.handle = sql.open(d.path, c.readOnly, c.timeout, c.enableForeignKeyConstraints,
                        c.enableDoubleQuotedStringLiterals);
    d.limits.forEach((n, id) => sql.limit(d.handle, id, n));
    d.generation++;
  }
  close() {
    const d = open(this);
    sql.close(d.handle);
    d.handle = null;
    d.observer = undefined;
  }
  [Symbol.dispose]() { if (lookup(dbs, this).handle) this.close(); }
  location(dbName = 'main') { return sql.location(handle(this), expect(dbName, 'dbName', 'string')); }
  exec(text) { sql.exec(trace(this), expect(text, 'sql', 'string')); }
  prepare(text, opts = {}) {
    const d = open(this);
    expect(text, 'sql', 'string');
    expect(opts, 'options', 'object');
    const config = options(opts, d.defaults);
    const persistent = option(opts, 'persistent', 'boolean', false);
    const h = sql.prepare(handle(this), text, persistent);
    if (h === null) invalid('The SQL query contains no statements.');
    const plan = core.plan();
    const names = sql.names(h);
    for (const key of names) core.add(plan, key ?? '');
    return new Statement(create, {db:this, h, plan, names, cursor:core.cursor(), config,
                                  generation:d.generation});
  }
  function(name, opts, fn) {
    expect(name, 'name', 'string');
    if (typeof opts === 'function') { fn = opts; opts = {}; }
    expect(fn, 'function', 'function');
    register(this, name, opts, fn, null);
  }
  aggregate(name, opts) {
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
  setAuthorizer(callback) {
    if (callback !== null && typeof callback !== 'function')
      type('The "callback" argument must be a function or null.');
    sql.authorizer(handle(this), callback);
  }
  serialize(dbName = 'main') {
    return new Uint8Array(sql.serialize(handle(this), expect(dbName, 'dbName', 'string')));
  }
  deserialize(bytes, opts = {}) {
    const d = open(this);
    if (!(bytes instanceof Uint8Array)) type('The "buffer" argument must be a Uint8Array.');
    if (!bytes.byteLength) invalid('The "buffer" argument must not be empty.');
    expect(opts, 'options', 'object');
    const name = option(opts, 'dbName', 'string', 'main');
    sql.deserialize(handle(this), name, buffer(bytes));
    d.generation++;
  }
  createSession(opts = {}) {
    const d = open(this);
    expect(opts, 'options', 'object');
    const name = option(opts, 'db', 'string', 'main');
    const table = option(opts, 'table', 'string', null);
    const h = sql.session(handle(this), name, table);
    return new Session(create, {db:this, generation:d.generation, h});
  }
  applyChangeset(bytes, opts = {}) {
    open(this);
    if (!(bytes instanceof Uint8Array)) type('The "changeset" argument must be a Uint8Array.');
    expect(opts, 'options', 'object');
    const filter = option(opts, 'filter', 'function');
    const conflict = option(opts, 'onConflict', 'function');
    const resolve = conflict && (reason => {
      const decision = conflict(reason);
      if (decision !== 0 && decision !== 1 && decision !== 2)
        invalid('The "options.onConflict" argument must return a valid conflict resolution.');
      return decision;
    });
    return sql.apply(handle(this), buffer(bytes), filter, resolve);
  }
  createTagStore(capacity = 1000) {
    const d = open(this);
    const message = 'The "maxSize" argument must be a positive integer.';
    if (typeof capacity !== 'number') type(message);
    if (!Number.isInteger(capacity) || capacity <= 0 || capacity > 2147483647) range(message);
    return new SQLTagStore(create, this, d.generation, capacity);
  }
  enableDefensive(enabled) {
    open(this);
    if (!expect(enabled, 'active', 'boolean')) R.unsupported('Database.enableDefensive(false)');
    // The connection is opened with SQLITE_DBCONFIG_DEFENSIVE permanently on.
    sql.defensive(handle(this));
  }
  enableLoadExtension() { R.unsupported('Database.enableLoadExtension (compiled without extensions)'); }
  loadExtension() { R.unsupported('Database.loadExtension (compiled without extensions)'); }
  createModule() { R.unsupported('Database.createModule (virtual tables)'); }
}, {apply() { raise('ERR_CONSTRUCT_CALL_REQUIRED', 'Cannot call constructor without `new`', TypeError); }});
Object.defineProperty(Database.prototype, 'constructor', {value:Database, writable:true, configurable:true});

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
  sql.function(handle(db), name, arity, kind, config.deterministic, config.directOnly, (mode, box, row) => {
    const args = row.map(x => jsValue(x, config.useBigIntArguments));
    if (!mode) return sqliteValue(fn(...args), 0);
    const {start, inverse, result} = aggregate;
    if (!box) box = {value:typeof start === 'function' ? start() : start};
    if (mode === 3) return sqliteValue(result ? result(box.value) : box.value, 0);
    box.value = (mode === 1 ? fn : inverse)(box.value, ...args);
    return box;
  });
}

function finalized(s) {
  const d = dbs.get(s.db);
  return !s.h || !d.handle || s.generation !== d.generation;
}
function assertion(s) {
  if (finalized(s)) state('statement has been finalized');
  return s;
}
function stmt(target) { return assertion(lookup(statements, target)); }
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
        result.changes = Number(result.changes);
        result.lastInsertRowid = Number(result.lastInsertRowid);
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
    sql.reset(s.h, false);
    complete = true;
    return result;
  } finally {
    try {
      if (!complete && !finalized(s)) sql.reset(s.h, true);
    } finally { core.leave(s.cursor); }
  }
}

class Statement {
  constructor(token, s) {
    if (token !== create) illegal();
    statements.set(this, s);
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
    enter(s, 0);
    try {
      sql.finalize(s.h);
      core.close(s.cursor);
      s.h = null;
    } finally { core.leave(s.cursor); }
  }
  [Symbol.dispose]() { if (!finalized(lookup(statements, this))) this.close(); }
}

function finish() { return {__proto__:null, done:true, value:null}; }
class StatementIterator {
  constructor(token, c) {
    if (token !== create) illegal();
    cursors.set(this, c);
  }
  [Symbol.iterator]() { return this; }
  next() {
    const c = lookup(cursors, this);
    if (c.done) return finish();
    const {s, ticket} = c;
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
    const c = lookup(cursors, this);
    if (c.done) return finish();
    const {s, ticket} = c;
    if (finalized(s)) { c.done = true; return finish(); }
    const token = core.enter(s.cursor, ticket);
    if (token === -2) state('statement is already being executed');
    c.done = true;
    if (token > 0) {
      try { sql.reset(s.h, false); } finally { core.leave(s.cursor); }
    }
    return finish();
  }
}
Object.setPrototypeOf(StatementIterator.prototype, Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())));

function currentSession(target) {
  const s = lookup(sessions, target);
  if (open(s.db).generation !== s.generation || !s.h) state('session is not open');
  return s;
}
class Session {
  constructor(token, s) {
    if (token !== create) illegal();
    sessions.set(this, s);
  }
  changeset() { return new Uint8Array(sql.changes(currentSession(this).h, false)); }
  patchset() { return new Uint8Array(sql.changes(currentSession(this).h, true)); }
  close() {
    const s = currentSession(this);
    sql.sessionClose(s.h);
    s.h = null;
  }
  [Symbol.dispose]() {
    const s = lookup(sessions, this), d = dbs.get(s.db);
    if (s.h && d.handle && d.generation === s.generation) this.close();
  }
}

function tagged(store, mode, strings, values) {
  const s = lookup(stores, store);
  if (open(s.db).generation !== s.generation) state('database is not open');
  if (!Array.isArray(strings) || strings.length !== values.length + 1 ||
      strings.some(t => typeof t !== 'string')) type('First argument must be an array of strings (template literal).');
  const key = JSON.stringify(strings);
  let statement = s.items.get(key);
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
class SQLTagStore {
  constructor(token, db, generation, capacity) {
    if (token !== create) illegal();
    const s = {db, generation, capacity, items:new Map(), cache:core.cache(capacity)};
    stores.set(this, s);
    access(this, 'capacity', () => capacity);
    access(this, 'db', () => db);
    access(this, 'size', () => s.items.size);
  }
  get(strings, ...values) { return tagged(this, 'get', strings, values); }
  all(strings, ...values) { return tagged(this, 'all', strings, values); }
  iterate(strings, ...values) { return tagged(this, 'iterate', strings, values); }
  run(strings, ...values) { return tagged(this, 'run', strings, values); }
  clear() {
    const s = lookup(stores, this);
    s.items.clear();
    s.cache = core.cache(s.capacity);
  }
}

async function backup(db, path, opts = {}) {
  if (!dbs.has(db)) type('The "sourceDb" argument must be a database.');
  const target = filename(path, 'path');
  expect(opts, 'options', 'object');
  const source = option(opts, 'source', 'string', 'main');
  const dest = option(opts, 'target', 'string', 'main');
  const rate = integer(option(opts, 'rate', 'number', 100), 'options.rate');
  if (rate <= 0) range('The "options.rate" argument must be a positive integer.');
  const progress = option(opts, 'progress', 'function');
  const job = sql.backup(handle(db), target, source, dest);
  try {
    for (;;) {
      await new Promise(resolve => setImmediate(resolve));
      const status = sql.backupStep(job, rate);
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
