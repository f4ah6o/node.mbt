// In-process test runner. MoonBit owns queue capacity, outcomes and counters.
// The JS adapter runs user hooks inside an async context and reports results.
const core = R.testCore;
const { AsyncLocalStorage } = R.builtins.async_hooks;
const assert = R.builtins.assert;
const { inspect, getCallSites } = R.builtins.util;
const execution = new AsyncLocalStorage();
const declaration = new AsyncLocalStorage();
const testTrace = R.builtins.diagnostics_channel.tracingChannel('node.test');
const assertions = new Map();
const states = new WeakMap();
const planned = new WeakMap();
const stats = [0, 0, 0, 0, 0, 0, 0];
const statsKeys = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
const active = new Set();
const { setTimeout: delay, clearTimeout: clearDelay, setImmediate: wake } = R.builtins.timers;
const now = () => H.now();
const elapsed = start => Math.max(0, now() - start).toFixed(6).replace(/\.?0+$/, '') || '0';
const settings = () => R.testOptions ?? {};
const hooks = ['before', 'after', 'beforeEach', 'afterEach'];
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const invalid = R.invalidArgType;
const noTags = Object.freeze([]);
const tagPrograms = new WeakMap();
let warnedAboutTags = false;
function warnAboutTags() {
  if (warnedAboutTags) return;
  warnedAboutTags = true;
  process.emitWarning('Test tags is an experimental feature and might change at any time', 'ExperimentalWarning');
}
function invalidSetting(name, value, reason) {
  const label = name.includes('.') ? 'property' : 'argument';
  return R.codedError(new TypeError(`The ${label} '${name}' ${reason}. Received ${inspect(value)}`),
    'ERR_INVALID_ARG_VALUE');
}
function flattenTags(parent, options) {
  const inherited = parent?.options.tags ?? noTags;
  const ownTags = options.tags;
  if (ownTags === undefined || (Array.isArray(ownTags) && !ownTags.length)) return inherited;
  if (!Array.isArray(ownTags)) throw arrayError('tags', ownTags);
  warnAboutTags();
  const tags = new Set(inherited);
  for (let i = 0; i < ownTags.length; i++) {
    const name = `options.tags[${i}]`;
    const tag = ownTags[i];
    if (typeof tag !== 'string') throw invalid(name, 'string', tag);
    const reason = core.tagValidation(tag);
    if (reason) throw invalidSetting(name, tag, reason);
    tags.add(tag.toLowerCase());
  }
  return Object.freeze([...tags]);
}
function parseTagFilterExpression(expression, name) {
  if (typeof expression !== 'string') throw invalid(name, 'string', expression);
  const program = core.compileTagFilter(expression);
  const error = core.tagError(program);
  if (error) throw invalidSetting(name, expression, error);
  // Keep the compiled MoonBit program private even with --expose-internals.
  const handle = Object.freeze(Object.create(null));
  tagPrograms.set(handle, program);
  return handle;
}
function evaluateTagFilters(filters, tags) {
  if (!filters?.length) return true;
  const labels = Array.isArray(tags) ? tags : [...tags];
  for (const handle of filters) {
    const program = tagPrograms.get(handle);
    if (!program) throw invalid('filter', 'object', handle);
    if (!core.acceptTags(program, labels)) return false;
  }
  return true;
}
R.testTagFilter = { parseTagFilterExpression, evaluateTagFilters };
R.configureTagFilters = function configureTagFilters(options, value, name) {
  const expressions = value == null ? [] : Array.isArray(value) ? [...value] : [value];
  if (expressions.length) warnAboutTags();
  options.tagFilterText = expressions;
  options.tagFilters = expressions.map((item, i) => parseTagFilterExpression(item, `${name}[${i}]`));
};
const kMaxRandomSeed = 0xffffffff;
function createSeededGenerator(seed) {
  const draw = core.testDraw(seed | 0);
  return () => core.nextDraw(draw);
}
// Both the CLI and programmatic runner accept a literal /pattern/flags
// or a bare regexp source. Turn engine syntax failures into argument errors.
function convertStringToRegExp(value, name) {
  const literal = /^\/(.*)\/([a-z]*)$/.exec(value);
  const source = literal ? literal[1] : value;
  const flags = literal?.[2] ?? '';
  try { return new RegExp(source, flags); }
  catch (error) {
    let reason;
    if (error.message === 'invalid regular expression flags') {
      reason = "Invalid flags supplied to RegExp constructor '" + flags + "'";
    } else {
      const details = {
        "expecting ')'": 'Unterminated group',
        'extraneous characters at the end': "Unmatched ')'",
        'nothing to repeat': 'Nothing to repeat',
        'invalid group name': 'Invalid capture group name',
        'invalid repetition count': 'numbers out of order in {} quantifier',
        'invalid class range': /[uv]/.test(flags) && /\\[dDsSwW]/.test(source) ?
          'Invalid character class' : 'Range out of order in character class',
        'unexpected end': source.endsWith('\\') ? '\\ at end of pattern' : 'Unterminated character class'
      };
      reason = 'Invalid regular expression: /' + source + '/' + flags + ': ' +
        (details[error.message] ?? error.message);
    }
    throw invalidSetting(name, value, 'is an invalid regular expression. ' + reason);
  }
}
R.testUtils = { kMaxRandomSeed, createSeededGenerator, convertStringToRegExp };
function boundedInteger(key, value, min, max) {
  if (typeof value !== 'number') throw invalid(key, 'number', value);
  if (Number.isInteger(value) && value >= min && value <= max) return;
  const reason = Number.isInteger(value) ? `>= ${min} && <= ${max}` : 'an integer';
  throw R.codedError(new RangeError(`The value of "${key}" is out of range. It must be ${reason}. Received ${value}`),
    'ERR_OUT_OF_RANGE');
}
R.configureTestOrder = (options, cli = false) => {
  const { randomSeed, randomize, shard, watch, rerunFailuresFilePath } = options;
  if (randomize != null && typeof randomize !== 'boolean') throw invalid('options.randomize', 'boolean', randomize);
  if (randomSeed != null) boundedInteger(cli ? '--test-random-seed' : 'options.randomSeed',
    randomSeed, 0, kMaxRandomSeed);
  if (randomize || randomSeed != null) {
    if (watch || rerunFailuresFilePath != null) {
      const mode = watch ? 'watch' : 'rerun failures';
      const key = randomSeed != null ? 'randomSeed' : 'randomize';
      throw invalidSetting('options.' + key, options[key], 'is not supported with ' + mode + ' mode');
    }
    options.randomize = true;
    options.randomSeed ??= Math.floor(Math.random() * 0x100000000);
  }
  if (shard != null) {
    if (typeof shard !== 'object' || Array.isArray(shard)) throw invalid('options.shard', 'object', shard);
    const { total, index } = shard;
    boundedInteger('options.shard.total', total, 1, Number.MAX_SAFE_INTEGER);
    boundedInteger('options.shard.index', index, 1, total);
    if (watch) throw invalidSetting('options.shard', watch, 'shards not supported with watch mode');
    options.shard = { total, index };
  }
  if (watch) return R.unsupported('node:test watch mode');
  if (rerunFailuresFilePath != null) {
    const file = rerunFailuresFilePath;
    if (typeof file !== 'string' && !Buffer.isBuffer(file) && !(file instanceof URL)) {
      throw invalid(cli ? '--test-rerun-failures' : 'options.rerunFailuresFilePath',
        'string or an instance of Buffer or URL', file);
    }
    options.rerunFailuresFilePath = R.builtins.path.resolve(options.cwd ?? process.cwd(),
      file instanceof URL ? R.builtins.url.fileURLToPath(file) : String(file));
  }
};

// History is opt-in. Each process reads the last completed attempt. Only
// the coordinating process appends a new attempt, after all files finish.
R.readTestHistory = options => {
  const file = options.rerunFailuresFilePath;
  if (!file) return;
  let runs;
  try { runs = JSON.parse(R.builtins.fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    runs = [];
  }
  const validEntry = (item, attempt) => item && typeof item.name === 'string' &&
    Number.isSafeInteger(item.passed_on_attempt) && item.passed_on_attempt >= 0 &&
    item.passed_on_attempt <= attempt && Number.isFinite(item.duration_ms) && item.duration_ms >= 0 &&
    Array.isArray(item.children) && item.children.every(child =>
      child && typeof child.name === 'string' && typeof child.file === 'string' &&
      Number.isSafeInteger(child.line) && Number.isSafeInteger(child.column));
  if (!Array.isArray(runs) || !runs.every((run, attempt) =>
    run && typeof run === 'object' && !Array.isArray(run) &&
    Object.values(run).every(item => validEntry(item, attempt)))) {
    throw invalidSetting('options.rerunFailuresFilePath', file, 'must contain a test run history');
  }
  return { file, cwd: options.cwd ?? process.cwd(), runs, locations: core.locations() };
};
function previousResult(node, history) {
  const { scriptName, lineNumber, columnNumber } = node.location;
  const file = R.builtins.path.relative(history.cwd, scriptName);
  node.history = history;
  node.historyKey = core.historyId(history.locations, file, lineNumber, columnNumber);
  node.attempt = history.runs.length;
  const previous = history.runs[node.attempt - 1]?.[node.historyKey];
  if (!previous || previous.name !== node.name) return;
  node.passedAttempt = previous.passed_on_attempt;
  node.savedDuration = previous.duration_ms;
  return previous;
}
R.writeTestHistory = (history, tree) => {
  if (!history) return;
  const results = Object.create(null);
  function visit(node, depth) {
    let passed = true;
    const children = [];
    for (const child of node.children) {
      if (child.filtered) continue;
      if (!visit(child, depth + 1)) passed = false;
      children.push({ nesting:depth + 1, name:child.name, testId:child.testId, parentId:node.testId,
        tags:child.options?.tags ?? child.tags ?? [], ...testLocation(child) });
    }
    if (!node.historyKey || !core.mayRecord(node.status, passed)) return false;
    results[node.historyKey] = { name:node.name, children,
      passed_on_attempt:node.passedAttempt ?? history.runs.length, duration_ms:Number(node.duration) };
    return true;
  }
  for (const node of tree.children) if (!node.filtered) visit(node, 0);
  history.runs.push(results);
  R.builtins.fs.writeFileSync(history.file, JSON.stringify(history.runs, null, 2));
};
R.selectTestFiles = (files, options) => {
  const { index = 1, total = 1 } = options.shard ?? {};
  if (index > files.length) return [];
  const selected = [];
  core.files(files.length, index, Math.min(total, files.length),
    options.isolation !== 'none' && !!options.randomize, options.randomSeed | 0, i => selected.push(files[i]));
  return selected;
};
R.testOrderDiagnostic = options => options.randomize ? ['Randomized test order seed: ' + options.randomSeed] : [];
function failure(message, type = 'testCodeFailure', cause) {
  return Object.assign(new Error(message, { cause }), { code: 'ERR_TEST_FAILURE', failureType: type });
}
function range(name, value, limit) {
  const reason = limit === undefined ? '' : ` It must be >= ${limit}.`;
  return Object.assign(new RangeError(`The value of "${name}" is out of range.${reason} Received ${value}`),
    { code: 'ERR_OUT_OF_RANGE' });
}
function checkFunction(value, key = 'fn') {
  if (typeof value !== 'function') throw invalid(key, 'function', value);
}
function checkNumber(value, key, minimum, infinity = false) {
  if (typeof value !== 'number') throw invalid(key, 'number', value);
  if (!(infinity && value === Infinity) && (!Number.isSafeInteger(value) || value < minimum)) {
    throw range(key, value, minimum);
  }
}
function deferred() { return Promise.withResolvers(); }
function sourceLocation() {
  const site = getCallSites(12).find(frame => frame.scriptName !== 'node.mbt:bootstrap');
  if (site?.scriptName?.startsWith('file:')) {
    try { return { ...site, scriptName: R.builtins.url.fileURLToPath(site.scriptName) }; }
    catch { /* Preserve the original location for a non-local URL. */ }
  }
  return site ?? { scriptName: process.argv[1], lineNumber: 0, columnNumber: 0 };
}
function expectedFailure(option, inherited) {
  if (option == null) return inherited;
  if (typeof option === 'string') return { label: option || true };
  if (typeof option === 'function' || R.builtins.util.types.isRegExp(option)) {
    return { label: true, matcher: option };
  }
  if (typeof option === 'object') {
    const keys = Object.keys(option);
    if (!keys.length) {
      throw Object.assign(new TypeError("The property 'options.expectFailure' must not be an empty object. Received " +
        inspect(option)), { code: 'ERR_INVALID_ARG_VALUE' });
    }
    // An object with other fields is an assertion pattern, even if one of
    // its keys happens to be named "match" or "label".
    return keys.every(k => k === 'match' || k === 'label') ?
      { label: option.label || true, matcher: option.match } : { label: true, matcher: option };
  }
  return option ? { label: true } : undefined;
}
function makeNode(parent, suite, name, options, fn, previousLocation) {
  let limit = options.concurrency ?? parent?.limit ?? 1;
  if (typeof limit === 'boolean') limit = limit ? 0x7fffffff : 1;
  checkNumber(limit, 'options.concurrency', 1);
  if (limit > 0xffffffff) throw range('options.concurrency', limit);
  const timeout = options.timeout ?? parent?.timeout ?? settings().timeout ?? Infinity;
  if (typeof timeout !== 'number') throw invalid('options.timeout', 'number', timeout);
  if (timeout !== Infinity && (!(timeout >= 0) || timeout > 0x7fffffff)) throw range('options.timeout', timeout);
  if (options.signal != null && !(options.signal instanceof AbortSignal)) {
    throw invalid('options.signal', 'AbortSignal', options.signal);
  }
  const expectation = expectedFailure(options.expectFailure, parent?.expectation);
  options.tags = flattenTags(parent, options);
  const sequence = parent?.sequence ?? core.selection();
  const seed = parent ? parent.seed : options.randomSeed;
  const node = {
    seed, draw: seed == null ? undefined : core.testDraw(seed | 0),
    parent, name, suite, options, fn, limit, timeout, children: [], queue: core.create(Math.min(limit, 0x7fffffff)),
    sequence, testId: parent ? core.declare(sequence, !!options.only) : 0,
    session: parent?.session, events: parent?.events, filePath: parent?.filePath,
    fullName: parent?.parent ? parent.fullName + ' > ' + name : name,
    patternName: parent?.parent ? parent.patternName + ' ' + name : name,
    before: [], after: [], beforeEach: [], afterEach: [], diagnostics: [],
    controller: new AbortController(), completion: deferred(), location: previousLocation ?? (parent && sourceLocation()),
    skipped: options.skip, expectation, expected: expectation?.label,
    // The TODO state propagates through a suite, but its description only
    // belongs to the declaration that supplied it.
    todo: typeof options.todo === 'string' && options.todo ? options.todo :
      (options.todo !== undefined && options.todo !== false) || !!parent?.todo,
    started: false, finished: false, running: false, passed: false, cancelled: false,
    failed: false, error: undefined, retries: options.retries ?? 0, attempt: 0
  };
  if (node.retries) checkNumber(node.retries, 'options.retries', 0);
  if (parent?.history) {
    const previous = previousResult(node, parent.history);
    if (previous) {
      node.fn = () => {
        for (const child of previous.children) {
          const location = { scriptName:child.file, lineNumber:child.line, columnNumber:child.column };
          register(node, false, {}, [child.name], location);
        }
      };
    } else if (previousLocation) {
      throw invalidSetting('options.rerunFailuresFilePath', parent.history.file, 'has an inconsistent child record');
    }
  }
  node.context = suite ? new SuiteContext(node) : new TestContext(node);
  if (options.plan && !suite && node.passedAttempt === undefined) node.context.plan(options.plan);
  return node;
}
// Async resources already carry the execution store. Subscribe only
// while there is a harness to report to, without enabling async hooks.
// Multiple in-process runs can coexist in the same process.
const watching = new Set();
function owningTree(owner) {
  let tree = owner?.hookParent ?? owner ?? declaration.getStore();
  while (tree?.parent) tree = tree.parent;
  return tree;
}
function hasNestedRun(parent) {
  for (const tree of watching) if (tree.session?.caller === parent) return true;
  return false;
}
function asynchronousError(error, event) {
  const owner = execution.getStore();
  const tree = owningTree(owner) ?? watching.values().next().value;
  // Before declarations and bootstrap have completed, there is no
  // running harness able to report an uncaught registration error.
  if (!watching.has(tree) || tree.bootstrapping) throw error;
  if (owner?.parent && !owner.finished && !owner.status) {
    const fault = failure(error?.message ?? String(error), event, error);
    firstError(owner, fault);
    owner.controller.abort(fault);
    return;
  }
  const detail = 'generated asynchronous activity after the test ended. ' +
    'This activity created the error "' + String(error) + '"';
  if (owner?.parent || owner?.hookType) {
    const label = owner.hookType ? 'Test hook "' + owner.hookType + '"' : 'Test "' + owner.name + '"';
    const { file, line, column } = testLocation(owner);
    const relative = file && R.builtins.path.relative(tree.session?.options.cwd ?? process.cwd(), file);
    const location = relative ? ' at ' + relative + ':' + line + ':' + column : '';
    tree.diagnostics.push('Error: ' + label + location + ' ' + detail +
      ' and would have caused the test to fail, but instead triggered an ' + event + ' event.');
  } else {
    tree.diagnostics.push('Error: A resource ' + detail +
      ' which triggered an ' + event + ' event, caught by the test runner.');
  }
  tree.asyncFailed = true;
  process.exitCode = 1;
}
const onException = error => asynchronousError(error, 'uncaughtException');
const onRejection = error => asynchronousError(error, 'unhandledRejection');
function watchErrors(tree) {
  if (!watching.size) {
    process.on('uncaughtException', onException);
    process.on('unhandledRejection', onRejection);
  }
  watching.add(tree);
}
function unwatchErrors(tree) {
  if (watching.delete(tree) && !watching.size) {
    process.off('uncaughtException', onException);
    process.off('unhandledRejection', onRejection);
  }
}

let root;
function harness() {
  if (!root) {
    root = makeNode(null, true, '<root>', {
      concurrency: settings().concurrency ?? 1, randomSeed: settings().randomSeed
    });
    root.start = now();
    root.history = R.readTestHistory(settings());
    if (R.testFileEvent) root.events = liveEvents({ report: R.testFileEvent }, root);
    else if (!R.testReport) enableSpecStream(root, settings());
    root.bootstrapping = true;
    watchErrors(root);
    process.once('beforeExit', onIdle);
    queueMicrotask(start);
  }
  return root;
}
function currentParent() {
  const parent = declaration.getStore() ?? execution.getStore();
  return parent?.hookParent ?? parent ?? harness();
}
function beginTrace(node) {
  if (node.trace || !testTrace.hasSubscribers) return;
  const data = {
    name: node.name, nesting: Math.max(0, ancestors(node).length - 1),
    file: node.context.filePath, type: node.parent && node.suite ? 'suite' : 'test'
  };
  // A suite's declaration and execution can be several turns apart.
  // Capture the stores bound by the start channel for the entire lifetime.
  execution.run(node, () => testTrace.start.runStores(data, () => {
    node.trace = { data, resume: AsyncLocalStorage.snapshot() };
  }));
}
function resumeTrace(node, fn) {
  return node.trace ? node.trace.resume(fn) : fn();
}
function traceError(node) {
  if (!node.trace || node.trace.reported || !node.error || node.error.failureType === 'subtestsFailed') return;
  node.trace.reported = true;
  const { data, resume } = node.trace;
  resume(() => testTrace.error.publish({ ...data, error: node.error }));
}
function endTrace(node) {
  if (!node.trace) return;
  traceError(node);
  const { data, resume } = node.trace;
  node.trace = undefined;
  resume(() => testTrace.end.publish(data));
}
function addHook(node, type, fn, options = {}) {
  checkFunction(fn);
  if (node.finished) throw failure('Cannot add a hook to a completed test', 'parentAlreadyFinished');
  const hook = { hookType: type, hookParent: node, context: node.context, location: sourceLocation() };
  if (!node.parent && type === 'before') {
    // Root hooks begin at declaration. Hold their asynchronous completions
    // until the first test, keeping errors attached to this run.
    const ready = execution.run(node, runHooks, [{ fn, options, hook }], node.context)
      .then(() => null, error => ({ error }));
    node.before.push({ ready });
  } else {
    const scope = testTrace.hasSubscribers ? execution.run(node, () => AsyncLocalStorage.snapshot()) : null;
    node[type].push({ fn, options, scope, hook });
  }
}
function checkExclusive(node, context = false) {
  const options = node.session?.options ?? settings();
  if (!options.forbidOnly) return;
  const message = (context ? 'runOnly()' : 'The only option') + ' is not allowed when forbidOnly is enabled';
  // This is a run-level error. Catching it, a TODO, an expected failure
  // or filtering out its enclosing suite must not hide the violation.
  let tree = node;
  while (tree.parent) tree = tree.parent;
  tree.forbidden = true;
  tree.diagnostics.push(message);
  process.exitCode = 1;
  throw R.codedError(failure(message, 'testCodeFailure', message), 'ERR_TEST_FAILURE');
}
function register(parent, suite, flags, args, previousLocation) {
  let [name, options, fn] = args;
  if (typeof name === 'function') { fn = name; options = {}; name = undefined; }
  else if (typeof name === 'object' && name !== null) { fn = options; options = name; name = undefined; }
  else if (typeof options === 'function') { fn = options; options = {}; }
  if (options != null && typeof options === 'object') {
    name = options.name ?? name;
    fn = options.fn ?? fn;
  }
  if (fn !== undefined) checkFunction(fn);
  if (name !== undefined && typeof name !== 'string') throw invalid('name', 'string', name);
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) {
    throw invalid('options', 'object', options);
  }
  if (parent.finished || parent.closing) throw failure('Parent test has already finished', 'parentAlreadyFinished');
  if (flags.only || options?.only) checkExclusive(parent);
  const node = makeNode(parent, suite, name || fn?.name || '<anonymous>', { ...options, ...flags }, fn, previousLocation);
  node.number = core.register(parent.queue);
  parent.children.push(node);
  if (node.options.only) {
    for (let p = parent; p; p = p.parent) p.containsOnly = true;
  }
  if (suite) beginTrace(node);
  if (suite && node.fn && !node.skipped) {
    // Describe callbacks declare the children immediately. Their async work
    // must complete before the first child or before hook runs.
    try {
      const result = resumeTrace(node, () =>
        execution.run(node, () => declaration.run(node, () => node.fn.call(node.context, node.context))));
      if (result?.then) node.definition = Promise.resolve(result).catch(err => { node.definitionError = err; });
    } catch (err) { node.definitionError = err; }
  }
  if (parent.running && parent.draw) {
    // Siblings declared in this turn should all be eligible for the first draw.
    if (!parent.drawPending) {
      parent.drawPending = true;
      queueMicrotask(() => {
        parent.drawPending = false;
        dispatch(parent);
      });
    }
  } else if (parent.running) dispatch(parent);
  // A suite is still declaring its children here. Awaiting a registration
  // must not depend on executing that child after the suite callback returns.
  if (parent.suite && !parent.running && declaration.getStore() === parent) return Promise.resolve();
  return node.completion.promise;
}
function createRegistration(isSuite) {
  const test = (name, options, fn) => register(currentParent(), isSuite, {}, [name, options, fn]);
  for (const flag of ['expectFailure', 'skip', 'todo', 'only']) {
    test[flag] = (name, options, fn) =>
      register(currentParent(), isSuite, { [flag]: true }, [name, options, fn]);
  }
  return test;
}
const test = createRegistration(false);
const suite = createRegistration(true);
for (const type of hooks) test[type] = (fn, options) => addHook(currentParent(), type, fn, options);

class SuiteContext {
  constructor(node) { states.set(this, node); }
  get name() { return states.get(this).name; }
  get fullName() { return states.get(this).fullName; }
  get signal() { return states.get(this).controller.signal; }
  get filePath() { return states.get(this).filePath ?? process.argv[1]; }
  get passed() { return states.get(this).passed; }
  get attempt() { return states.get(this).attempt; }
  diagnostic(message) { states.get(this).diagnostics.push(String(message)); }
  log(message, data) {
    if (typeof message !== 'string') throw invalid('message', 'string', message);
    const node = states.get(this);
    const entry = { name: node.name, nesting: Math.max(0, ancestors(node).length - 1),
      testId: node.testId, parentId: node.parent?.testId ?? 0, message, data, ...testLocation(node) };
    if (node.events) {
      node.events.log(entry);
      return;
    }
    // The CLI and file workers may be buffering completed tests. Keep a
    // log ahead of any sibling whose result is still waiting for its turn.
    let holder = node;
    while (holder.parent?.parent && !holder.children[0]?.finished &&
           !holder.parent.children[0]?.finished) holder = holder.parent;
    let after = 0;
    for (const child of holder.children) {
      if (!child.finished) break;
      if (child.status && !child.filtered) after++;
    }
    (holder.logs ??= []).push({ after, entry });
  }
}
class TestContext extends SuiteContext {
  get error() { return states.get(this).error; }
  get workerId() { return states.get(this).session ? 1 : settings().workerId; }
  get tags() { return states.get(this).options.tags; }
  get assert() {
    const node = states.get(this);
    if (!node.assert) node.assert = contextAssertions(this);
    return node.assert;
  }
  get mock() {
    const node = states.get(this);
    return node.mocks ??= new MockTracker();
  }
  plan(count, options = {}) {
    checkNumber(count, 'count', 0);
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalid('options', 'object', options);
    let wait = options.wait ?? 0;
    if (typeof wait === 'boolean') wait = wait ? Infinity : 0;
    if (typeof wait !== 'number') {
      throw Object.assign(new TypeError('The "options.wait" property must be one of type boolean or number. Received ' +
        R.received(wait)), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    checkNumber(wait, 'options.wait', 0, true);
    planned.set(this, { count, actual: 0, wait, reached: deferred() });
  }
  runOnly(value) {
    const node = states.get(this);
    if (value) checkExclusive(node, true);
    node.only = !!value;
  }
  skip(message) { states.get(this).skipped = message || true; }
  todo(message) { states.get(this).todo = message || true; }
  test(...args) {
    counted(this);
    return register(states.get(this), false, {}, args);
  }
  waitFor(condition, options = {}) {
    checkFunction(condition, 'condition');
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalid('options', 'object', options);
    const { interval = 50, timeout = 1000 } = options;
    checkNumber(interval, 'options.interval', 0);
    checkNumber(timeout, 'options.timeout', 0);
    return new Promise((resolve, reject) => {
      let lastError, poll, finished = false;
      const expiry = delay(() => {
        finished = true;
        clearDelay(poll);
        reject(new Error('waitFor() timed out', { cause: lastError }));
      }, timeout);
      async function check() {
        try {
          const value = await condition();
          clearDelay(expiry);
          resolve(value);
        } catch (error) {
          lastError = error;
          if (!finished) poll = delay(check, interval);
        }
      }
      check();
    });
  }
}
for (const type of hooks) Object.defineProperty(TestContext.prototype, type, {
  value(fn, options) { addHook(states.get(this), type, fn, options); },
  writable: true, configurable: true
});
function counted(ctx) {
  const plan = planned.get(ctx);
  if (plan && ++plan.actual >= plan.count) plan.reached.resolve();
}
function contextAssertions(ctx) {
  const methods = Object.create(null);
  function add(name, fn) {
    methods[name] = (...args) => {
      const plan = planned.get(ctx);
      if (!plan?.waiting) { counted(ctx); return fn.call(ctx, ...args); }
      // A callback may fulfill a plan after the test function has returned.
      // Transfer its failure to the waiting test before releasing the plan.
      try {
        const result = fn.call(ctx, ...args);
        counted(ctx);
        return result;
      } catch (error) { plan.reached.reject(error); }
    };
  }
  for (const key of Object.keys(assert)) {
    if (!['Assert', 'AssertionError', 'strict'].includes(key)) add(key, assert[key]);
  }
  for (const [key, fn] of assertions) add(key, fn);
  return methods;
}
async function checkPlan(ctx) {
  const plan = planned.get(ctx);
  if (!plan) return;
  if (plan.wait && plan.actual < plan.count) {
    let timer;
    plan.waiting = true;
    try {
      if (plan.wait === Infinity) await plan.reached.promise;
      else await Promise.race([plan.reached.promise, new Promise(resolve => { timer = delay(resolve, plan.wait); })]);
    } finally {
      plan.waiting = false;
      if (timer) clearDelay(timer);
    }
  }
  if (plan.actual !== plan.count) {
    throw failure(`plan expected ${plan.count} assertions but received ${plan.actual}`);
  }
}

function invoke(fn, context) {
  if (!fn) return;
  if (fn.length < 2) return fn.call(context, context);
  const completion = deferred();
  let called = false;
  const result = fn.call(context, context, error => {
    if (called) throw failure('Callback called multiple times', 'callbackInvokedMultipleTimes');
    called = true;
    if (error) completion.reject(error);
    else completion.resolve();
  });
  if (result?.then) {
    Promise.resolve(result).catch(() => {});
    throw failure('A test cannot both return a Promise and accept a callback', 'callbackAndPromisePresent');
  }
  return completion.promise;
}
async function timed(work, timeout, signal, afterBody) {
  if (signal?.aborted) throw signal.reason;
  if (timeout === Infinity && !signal) return work();
  const pending = deferred();
  const abort = () => pending.reject(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  const timer = timeout === Infinity ? undefined : delay(() => {
    pending.reject(failure(`test timed out after ${timeout}ms`, 'testTimeoutFailure'));
  }, timeout);
  try {
    const result = await Promise.race([pending.promise, work()]);
    // A callback can complete while the body is still unwinding. Check
    // its plan in the next promise reaction under the original deadline.
    if (afterBody) await Promise.race([pending.promise, Promise.resolve().then(afterBody)]);
    return result;
  }
  finally {
    signal?.removeEventListener('abort', abort);
    if (timer) clearDelay(timer);
  }
}
async function runHooks(list, ctx) {
  for (const { fn, options, ready, scope, hook } of list) {
    if (ready) {
      const fault = await ready;
      if (fault) throw fault.error;
      continue;
    }
    // A pending promise by itself cannot keep the loop alive. The hook must
    // reject at that boundary even when it is itself an after hook.
    const ctl = new AbortController();
    const stop = () => ctl.abort(options.signal.reason);
    const idle = () => ctl.abort(failure('Promise resolution is still pending but the event loop has already resolved',
      'cancelledByParent'));
    if (options.signal?.aborted) stop();
    else options.signal?.addEventListener('abort', stop, { once: true });
    process.once('beforeExit', idle);
    const call = () => execution.run(hook, invoke, fn, ctx);
    try { await timed(() => scope ? scope(call) : call(), options.timeout ?? Infinity, ctl.signal); }
    finally {
      process.off('beforeExit', idle);
      options.signal?.removeEventListener('abort', stop);
    }
  }
}
function ancestors(node) {
  const list = [];
  for (let p = node.parent; p; p = p.parent) list.push(p);
  return list;
}
function matches(patterns, name) {
  return patterns?.some(pattern => {
    const expression = pattern instanceof RegExp ? pattern : new RegExp(pattern);
    expression.lastIndex = 0;
    return expression.test(name);
  });
}
function shouldFilter(node) {
  if (node.loadError) return false;
  const options = node.session?.options ?? settings();
  const chain = [node, ...ancestors(node).filter(ancestor => ancestor.parent)];
  const requireOnly = !!(options.only || node.parent.only);
  if ((!options.workerId || requireOnly) && !core.visible(node.sequence, requireOnly,
      chain.some(item => item.options.only === false), chain.some(item => item.options.only),
      !!node.containsOnly)) return true;
  const match = patterns => chain.some(item => matches(patterns, item.name) ||
    item.patternName !== item.name && matches(patterns, item.patternName));
  if (options.skipPatterns?.length && match(options.skipPatterns)) return true;
  if ((!options.namePatterns?.length || match(options.namePatterns)) &&
      evaluateTagFilters(options.tagFilters, node.options.tags)) return false;
  // Name filters match either a single name or a space-joined path. Keep
  // unmatched suites only when one of their declarations is selected.
  return !node.suite || !node.children.some(child => !shouldFilter(child));
}
async function finishDeclarations(node) {
  if (node.definition) await node.definition;
  // Async declarations can add another suite, including an exclusive
  // test. Resolve those declarations before selecting siblings.
  const suites = node.children.filter(child => child.suite);
  if (suites.length) await Promise.all(suites.map(finishDeclarations));
}
function firstError(node, error) {
  if (!node.error) node.error = error instanceof Error ? error : failure(inspect(error), 'testCodeFailure', error);
  node.passed = false;
}
function drawSibling(parent, index) {
  const siblings = parent.children;
  if (parent.numbered !== siblings.length) {
    // testNumber belongs to the filtered declaration order. A random
    // draw changes the execution and report order, never that number.
    const filtered = [];
    let end = index;
    for (let i = index; i < siblings.length; i++) {
      const child = siblings[i];
      if (!child.drawNumber && !child.filtered) {
        if (shouldFilter(child)) child.filtered = true;
        else {
          parent.drawCount = (parent.drawCount ?? 0) + 1;
          child.drawNumber = parent.drawCount;
        }
      }
      if (child.filtered) filtered.push(child);
      else siblings[end++] = child;
    }
    parent.drawEnd = end;
    for (const child of filtered) siblings[end++] = child;
    parent.numbered = siblings.length;
  }
  const offset = core.pick(parent.draw, parent.drawEnd - index);
  if (offset) {
    const [selected] = siblings.splice(index + offset, 1);
    siblings.splice(index, 0, selected);
  }
}
function dispatch(parent) {
  if (!parent.running || parent.dispatching) return;
  parent.dispatching = true;
  try {
    while (true) {
      const index = core.take(parent.queue);
      if (index < 0) break;
      if (parent.draw) drawSibling(parent, index);
      const child = parent.children[index];
      execution.run(child, execute, child).catch(error => {
        firstError(child, error);
        child.failed = true;
        if (!child.session) process.exitCode = 1;
      }).finally(() => {
        core.complete(parent.queue);
        child.finished = true;
        if (child.status) child.events?.complete(child);
        if (parent.live) flushSpec(parent);
        child.completion.resolve();
        dispatch(parent);
        if (core.idle(parent.queue)) {
          parent.drained?.resolve();
          if (parent === root && (parent.after.length || settings().forceExit)) {
            // A root after-hook may be the only owner capable of closing
            // a referenced timer or server. Allow a continuation awaiting
            // the last test to register its sibling before cleanup.
            queueMicrotask(() => {
              if (!core.idle(parent.queue)) return;
              if (settings().forceExit) onIdle();
              else cleanupRoot();
            });
          }
        }
      });
    }
    if (parent.events) {
      while ((parent.queued ?? 0) < parent.children.length) {
        const child = parent.children[parent.queued ?? 0];
        parent.queued = (parent.queued ?? 0) + 1;
        if (!child.started && !shouldFilter(child)) child.events.enqueue(child);
      }
    }
  } finally { parent.dispatching = false; }
}
async function runBody(node) {
  const ctx = node.context;
  if (!node.parent) await finishDeclarations(node);
  // A suite always yields to the parent scheduler so its siblings can
  // enter the queue before dispatching the declarations inside it.
  else if (node.suite) await node.definition;
  if (node.definitionError) throw node.definitionError;
  const inherited = ancestors(node);
  if (!node.suite) {
    // A dynamically added subtest begins synchronously when no hooks
    // need to run. Its own registrations may precede the next sibling.
    for (const p of inherited.reverse()) {
      if (p.beforeEach.length) await execution.run(p, runHooks, p.beforeEach, ctx);
    }
  }
  if (node.before.length) await runHooks(node.before, ctx);
  node.running = true;
  dispatch(node);
  if (!node.suite) {
    beginTrace(node);
    await resumeTrace(node, () => invoke(node.fn, ctx));
  }
  if (!core.idle(node.queue)) {
    node.drained ??= deferred();
    await node.drained.promise;
  }
  if (node.children.some(child => child.failed)) {
    const count = node.children.filter(child => child.failed).length;
    throw failure(`${count} subtest${count === 1 ? '' : 's'} failed`, 'subtestsFailed');
  }
}
async function cancelChildren(node) {
  node.closing = true;
  const children = node.children.filter(child => !child.finished);
  if (!children.length) return;
  for (const child of children) {
    child.cancelled = true;
    child.controller.abort(failure('test did not finish before its parent and was cancelled', 'cancelledByParent'));
  }
  // Queued siblings must get terminal records even when the first child
  // was interrupted. The aborted signal prevents invoking their bodies.
  node.running = true;
  dispatch(node);
  await Promise.all(children.map(child => child.completion.promise));
}
async function execute(node) {
  const running = node.session?.active ?? active;
  node.start = now();
  node.started = true;
  running.add(node);
  if (node.filtered || shouldFilter(node)) {
    node.filtered = true;
    endTrace(node);
    running.delete(node);
    return;
  }
  node.events?.dequeue(node);
  if (!node.skipped) {
    const upstream = node.options.signal;
    const stop = () => {
      node.cancelled = true;
      let reason = upstream.reason;
      try { reason.failureType = 'testAborted'; }
      catch { reason = failure(String(reason), 'testAborted', reason); }
      node.controller.abort(reason);
    };
    if (upstream?.aborted) stop();
    else upstream?.addEventListener('abort', stop, { once: true });
    try {
      for (;;) {
        try {
          await timed(() => runBody(node), node.timeout, node.controller.signal,
            node.suite ? undefined : () => checkPlan(node.context));
          node.passed = true;
          break;
        } catch (error) {
          if (error?.failureType === 'testTimeoutFailure') {
            node.cancelled = true;
            node.controller.abort(error);
          }
          if (node.cancelled || node.attempt >= node.retries + (node.history?.runs.length ?? 0) || node.children.length) {
            firstError(node, error);
            break;
          }
          node.attempt++;
        }
      }
    } finally {
      upstream?.removeEventListener('abort', stop);
      if (node.error && !core.idle(node.queue)) await cancelChildren(node);
      node.running = false;
      traceError(node);
      try {
        if (!node.suite) {
          for (const p of ancestors(node)) await execution.run(p, runHooks, p.afterEach, node.context);
        }
        await runHooks(node.after, node.context);
      } catch (error) { firstError(node, error); }
      node.mocks?.reset();
      node.controller.abort();
    }
  } else {
    beginTrace(node);
    node.passed = true;
  }
  endTrace(node);
  node.duration = !node.suite && node.savedDuration != null ? String(node.savedDuration) : elapsed(node.start);
  let expected = !!node.expected;
  if (expected && !node.skipped && !node.todo) {
    if (node.passed || node.error?.failureType === 'subtestsFailed') {
      // A child failure does not satisfy an expectation on its parent.
      node.passed = true;
      node.error = failure('test was expected to fail but passed', 'expectedFailure');
    } else if (node.expectation.matcher != null) {
      try {
        // Use the same validation as assert.throws for regexps, error
        // classes, predicates and expected property objects.
        assert.throws(() => { throw node.error; }, node.expectation.matcher);
      } catch (error) {
        expected = false;
        node.error = failure('The test failed, but the error did not match the expected validation',
          'testCodeFailure', error);
      }
    }
  }
  node.status = core.outcome(node.passed, !!node.skipped, !!node.todo, expected, node.cancelled);
  const fatal = core.record(node.session?.stats ?? stats, node.suite, node.status);
  // An expected cancellation emits a pass and still increments the
  // cancellation count, which makes the overall run unsuccessful.
  node.failed = fatal && node.status !== 'expected-cancellation';
  node.passed = !node.failed && node.status !== 'todo-failed';
  if (fatal && !node.session && !process.exitCode) process.exitCode = 1;
  running.delete(node);
}
async function start() {
  await finishDeclarations(root);
  if (settings().globalSetupPath != null) {
    try { root.teardown = await R.globalTestSetup(settings()); }
    catch (error) {
      root.finished = true;
      unwatchErrors(root);
      process.exitCode = 7;
      console.error(error);
      return;
    }
  }
  root.bootstrapping = false;
  try { await runHooks(root.before, root.context); }
  catch (error) {
    process.exitCode = 1;
    firstError(root, error);
    for (const child of root.children) child.skipped = true;
  }
  root.running = true;
  dispatch(root);
  if (settings().forceExit && !root.children.length) onIdle();
}
function onIdle() {
  if (root.finished) return;
  // A test can itself consume an in-process run. Its stream closes at
  // this same beforeExit boundary, so drain the inner harness first.
  if (hasNestedRun(root)) {
    process.once('beforeExit', onIdle);
    wake(() => {});
    return;
  }
  if (active.size) {
    // An unresolved Promise alone is not an event-loop handle. Report a
    // cancellation instead of silently allowing unfinished tests to pass.
    for (const node of active) {
      node.cancelled = true;
      node.controller.abort(failure('Promise resolution is still pending but the event loop has already resolved',
        'cancelledByParent'));
    }
    process.once('beforeExit', onIdle);
    wake(() => {});
    return;
  }
  root.finished = true;
  finish().catch(error => { process.exitCode = 1; console.error(error); });
}
function cleanupRoot() {
  if (root.cleanup) return root.cleanup;
  root.cleanup = (async () => {
    beginTrace(root);
    try { await runHooks(root.after, root.context); }
    catch (error) { firstError(root, error); }
    endTrace(root);
  })();
  return root.cleanup;
}
async function finish() {
  try { await cleanupRoot(); }
  finally { unwatchErrors(root); }
  if (root.error || !core.idle(root.queue)) {
    process.exitCode = 1;
    console.error(root.error || failure('Test queue did not finish'));
  }
  rootSnapshots?.writeSnapshotFiles();
  root.duration = elapsed(root.start);
  if (!R.testReport) R.writeTestHistory(root.history, root);
  if (R.testReport) await R.testReport(root, stats);
  else await R.writeTestReports({ tree:root, stats, failed:!!root.error || !!root.asyncFailed || !!stats[3] || !!stats[4], outputs:[] },
      settings());
  if (root.teardown) await root.teardown();
  if (settings().forceExit) process.exit();
}

function label(node, tap = false) {
  const reason = node.skipped || node.todo || node.expected;
  if (!reason) return '';
  const directive = node.skipped ? 'SKIP' : node.todo ? 'TODO' : 'EXPECTED FAILURE';
  if (tap) {
    const suffix = typeof reason === 'string' ? ' ' + reason.replace(/([\\#])/g, '\\$1') : '';
    return ' # ' + directive + suffix;
  }
  return ' # ' + (typeof reason === 'string' && (node.skipped || node.todo) ? reason : directive);
}
function resultLine(node) {
  const prior = node.passedAttempt == null ? '' : ` (passed on attempt ${node.passedAttempt})`;
  return `${core.marker(node.status)} ${node.name} (${node.duration}ms)${prior}${label(node)}`;
}
// Spec reporting begins asynchronously. Keep synchronous declarations
// together, then publish completed top-level tests in declaration order.
function enableSpecStream(tree, options) {
  if (options.reporter && options.reporter !== 'spec' || options.reports?.length > 1 ||
      options.reports?.[0].destination !== 'stdout') return;
  wake(() => {
    if (tree.finished) return;
    tree.live = true;
    tree.cursor = 0;
    flushSpec(tree);
  }).unref();
}
function flushSpec(tree) {
  while (tree.children[tree.cursor]?.finished) {
    const node = tree.children[tree.cursor++];
    if (node.filtered || !node.status) continue;
    const lines = render({ children: [node] }, 'spec', stats, true);
    if (lines.length) process.stdout.write(lines.join('\n') + '\n');
    node.reported = true;
  }
}
R.testRender = render;
function render(tree, reporter, counts = stats, partial = false) {
  if (!['spec', 'tap', 'dot'].includes(reporter)) return R.unsupported('test reporter ' + reporter);
  const tap = reporter === 'tap', dot = reporter === 'dot';
  const lines = tap ? ['TAP version 13'] : [];
  const failures = [];
  const dotResults = [];
  const visible = node => node.children.filter(child => !child.filtered && child.status);
  function write(node, depth, number) {
    const indent = (tap ? '    ' : '  ').repeat(depth);
    const children = visible(node);
    let next = 0;
    function writeLogs(after) {
      while (!dot && node.logs?.[next]?.after === after) {
        const { entry } = node.logs[next++];
        lines.push((tap ? '    ' : '  ').repeat(entry.nesting) + (tap ? '# ' : 'ℹ ') + entry.message);
      }
    }
    writeLogs(0);
    if (tap) lines.push(indent + '# Subtest: ' + node.name);
    else if (!dot && children.length) lines.push(indent + '▶ ' + node.name);
    children.forEach((child, i) => {
      write(child, depth + 1, i + 1);
      writeLogs(i + 1);
    });
    const ok = !node.failed && node.status !== 'todo-failed';
    if (!ok && (dot || node.error?.failureType !== 'subtestsFailed')) failures.push(node);
    if (dot) { dotResults.push(ok ? '.' : 'X'); return; }
    if (tap) {
      if (children.length) lines.push(indent + '    1..' + children.length);
      lines.push(indent + (ok ? 'ok ' : 'not ok ') + (node.drawNumber ?? number) + ' - ' + node.name + label(node, true));
      lines.push(indent + '  ---', indent + '  duration_ms: ' + node.duration);
      lines.push(indent + "  type: '" + (node.suite ? 'suite' : 'test') + "'");
      if (!ok && node.error) {
        lines.push(indent + '  error: ' + JSON.stringify(node.error.message));
        if (node.error.code) lines.push(indent + '  code: ' + JSON.stringify(node.error.code));
      }
      lines.push(indent + '  ...');
    } else lines.push(indent + resultLine(node));
    for (const diagnostic of node.diagnostics) lines.push(indent + (tap ? '# ' : 'ℹ ') + diagnostic);
  }
  const children = visible(tree);
  children.forEach((child, i) => {
    const offset = lines.length;
    if (!dot && child.fileDiagnostics) {
      for (const message of child.fileDiagnostics) lines.push((tap ? '# ' : 'ℹ ') + message);
    }
    write(child, 0, i + 1);
    // The final report still includes diagnostics for earlier failures.
    if (child.reported) lines.length = offset;
  });
  if (partial) return lines;
  if (dot) {
    for (let start = 0; start < dotResults.length; start += 20)
      lines.push(dotResults.slice(start, start + 20).join(''));
  }
  else {
    if (tap) lines.push('1..' + children.length);
    const mark = tap ? '# ' : 'ℹ ';
    for (const message of tree.diagnostics ?? []) lines.push(mark + message);
    statsKeys.forEach((key, i) => lines.push(mark + key + ' ' + counts[i]));
    lines.push(mark + 'duration_ms ' + tree.duration);
  }
  if (!tap) lines.push(...failureLines(failures, dot));
  return lines;
}
function failureLines(failures, dot) {
  const lines = [];
  if (failures.length) {
    lines.push('', dot ? 'Failed tests:' : '✖ failing tests:');
    for (const failure of failures) {
      const { scriptName, lineNumber, columnNumber } = failure.location;
      lines.push('');
      const relative = scriptName && R.builtins.path.isAbsolute(scriptName) ?
        R.builtins.path.relative(process.cwd(), scriptName) : scriptName;
      if (!dot) lines.push(`test at ${relative}:${lineNumber}:${columnNumber}`);
      lines.push(resultLine(failure));
      if (failure.error) {
        const err = failure.error;
        const detail = err.code === 'ERR_TEST_FAILURE' ? err.cause ?? err.message : err;
        lines.push('  ' + inspect(detail).replace(/\n/g, '\n  '));
      }
    }
  }
  return lines;
}

function getTestContext() { return execution.getStore()?.context; }
const assertRegistry = {
  register(name, fn) {
    if (typeof name !== 'string') throw invalid('name', 'string', name);
    checkFunction(fn);
    assertions.set(name, fn);
  }
};
Object.assign(test, { describe: suite, getTestContext, it: test, suite, test, assert: assertRegistry });
R.builtins.test = test;

// Replacing an inherited method never mutates the prototype. Restoring it
// installs the original descriptor on the receiver, as in node:test.
function descriptor(object, key) {
  for (let target = object; target != null; target = Object.getPrototypeOf(target)) {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (desc) return desc;
  }
}
function restorer(object, key) {
  const prior = Object.getOwnPropertyDescriptor(object, key);
  return () => {
    if (prior) Object.defineProperty(object, key, prior);
    else delete object[key];
  };
}
class MockFunctionContext {
  #calls = [];
  #original;
  #replacement;
  #once = new Map();
  #restore;
  #times;
  constructor(original, implementation, options, restore) {
    this.#original = original;
    this.#replacement = implementation;
    this.#restore = restore;
    this.#times = options.times === undefined ? Infinity : options.times;
    checkNumber(this.#times, 'options.times', 1, true);
  }
  get calls() { return this.#calls.slice(); }
  callCount() { return this.#calls.length; }
  resetCalls() { this.#calls.length = 0; }
  mockImplementation(fn) { checkFunction(fn, 'implementation'); this.#replacement = fn; }
  mockImplementationOnce(fn, onCall = this.#calls.length) {
    checkFunction(fn, 'implementation');
    checkNumber(onCall, 'onCall', this.#calls.length);
    this.#once.set(onCall, fn);
  }
  mockReturnValue(value) { this.#replacement = () => value; }
  mockResolvedValue(value) { this.#replacement = () => Promise.resolve(value); }
  mockRejectedValue(value) { this.#replacement = () => Promise.reject(value); }
  mockThrownValue(value) { this.#replacement = () => { throw value; }; }
  restore() {
    if (this.#restore) this.#restore();
    else this.#replacement = this.#original;
    this.#once.clear();
  }
  invoke(receiver, args, target) {
    const index = this.#calls.length;
    const fn = this.#once.get(index) ?? this.#replacement;
    this.#once.delete(index);
    const call = { arguments: args, error: undefined, result: undefined, stack: new Error(),
      target, this: receiver };
    this.#calls.push(call);
    if (index + 1 === this.#times) this.restore();
    try {
      if (target) {
        call.result = Reflect.construct(fn, args, target);
        call.this = call.result;
      } else call.result = Reflect.apply(fn, receiver, args);
      return call.result;
    } catch (error) { call.error = error; throw error; }
  }
}
class MockPropertyContext {
  #accesses = [];
  #value;
  #once = new Map();
  #restore;
  constructor(value, restore) { this.#value = value; this.#restore = restore; }
  get accesses() { return this.#accesses.slice(); }
  accessCount() { return this.#accesses.length; }
  resetAccesses() { this.#accesses.length = 0; }
  mockImplementation(value) { this.access('set', value); }
  mockImplementationOnce(value, onAccess = this.#accesses.length) {
    checkNumber(onAccess, 'onAccess', this.#accesses.length);
    this.#once.set(onAccess, value);
  }
  restore() { this.#restore(); }
  access(type, value) {
    const index = this.#accesses.length;
    if (type === 'set') this.#value = value;
    else value = this.#once.has(index) ? this.#once.get(index) : this.#value;
    this.#once.delete(index);
    this.#accesses.push({ type, value, stack: new Error() });
    return value;
  }
}
function mockArgError(reason) {
  return Object.assign(new TypeError(reason), { code: 'ERR_INVALID_ARG_VALUE' });
}
function checkTarget(object, key, name) {
  if (object === null || (typeof object !== 'object' && typeof object !== 'function')) {
    throw invalid('object', 'object', object);
  }
  if (typeof key !== 'string' && typeof key !== 'symbol') {
    throw Object.assign(new TypeError(`The "${name}" argument must be one of type string or symbol. Received ${R.received(key)}`),
      { code: 'ERR_INVALID_ARG_TYPE' });
  }
}
class MockModuleContext {
  #restore;
  constructor(restore) { this.#restore = restore; }
  restore() {
    const action = this.#restore;
    if (action) {
      this.#restore = undefined;
      action();
    }
  }
}
const warnedMockOptions = new Set();
function warnMockOption(name, alternative) {
  if (warnedMockOptions.has(name)) return;
  warnedMockOptions.add(name);
  process.emitWarning(`mock.module(): options.${name} is deprecated. Use options.${alternative} instead.`,
    'DeprecationWarning');
}
function checkModuleOptions(value, key) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid(key, 'object', value);
}
function mockBindings(options) {
  checkModuleOptions(options, 'options');
  const { cache = false } = options;
  if (typeof cache !== 'boolean') throw invalid('options.cache', 'boolean', cache);
  const hasExports = 'exports' in options;
  const legacyNamed = 'namedExports' in options;
  const legacyDefault = 'defaultExport' in options;
  if (legacyNamed) warnMockOption('namedExports', 'exports');
  if (legacyDefault) warnMockOption('defaultExport', 'exports.default');
  if (hasExports) checkModuleOptions(options.exports, 'options.exports');
  if (legacyNamed) checkModuleOptions(options.namedExports, 'options.namedExports');
  if (hasExports && (legacyNamed || legacyDefault)) {
    const names = [];
    if (legacyNamed) names.push("'options.namedExports'");
    if (legacyDefault) names.push("'options.defaultExport'");
    throw invalidSetting('options.exports', options.exports, 'cannot be used with ' + names.join(' or '));
  }
  // Preserve accessors. A mock may compute its default or named exports
  // separately for every import when caching is disabled.
  const bindings = Object.create(null);
  const source = hasExports ? options.exports : legacyNamed ? options.namedExports : null;
  if (source) {
    for (const key of Reflect.ownKeys(source)) {
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      if (descriptor) Object.defineProperty(bindings, key, { __proto__:null, ...descriptor });
    }
  }
  if (legacyDefault) Object.defineProperty(bindings, 'default', {
    __proto__:null, ...Object.getOwnPropertyDescriptor(options, 'defaultExport')
  });
  return { bindings, cache };
}
R.cjsMockExports = bindings => {
  const value = own(bindings, 'default') ? bindings.default : {};
  for (const name of Object.keys(bindings)) {
    if (name === 'default') continue;
    if (value === null || typeof value !== 'object') {
      throw new Error('Cannot create mock because named exports cannot be applied to the provided default export.');
    }
    Object.defineProperty(value, name, { __proto__:null, ...Object.getOwnPropertyDescriptor(bindings, name) });
  }
  return value;
};
let warnedModuleMocks = false;
class MockTracker {
  #contexts = [];
  #timers;
  static {
    // The public method is absent unless the experimental CLI flag is set.
    R.enableModuleMocks = () => {
      if (own(this.prototype, 'module')) return;
      Object.defineProperty(this.prototype, 'module', {
        configurable:true, writable:true,
        value:function module(specifier, options = {}) {
          if (!warnedModuleMocks) {
            warnedModuleMocks = true;
            process.emitWarning('Module mocking is an experimental feature and might change at any time',
              'ExperimentalWarning');
          }
          if (typeof specifier !== 'string' && !(specifier instanceof URL)) {
            throw invalid('specifier', 'string or an instance of URL', specifier);
          }
          const { bindings, cache } = mockBindings(options);
          const file = sourceLocation().scriptName;
          const parent = file.startsWith('file:') ? file : R.builtins.url.pathToFileURL(file).href;
          const context = new MockModuleContext(R.registerModuleMock(String(specifier), parent, bindings, cache));
          this.#contexts.push(context);
          return context;
        }
      });
    };
  }
  get timers() { return this.#timers ??= new MockTimers(); }
  #wrap(original, implementation, options, restore) {
    checkFunction(original, 'original');
    if (implementation !== undefined) checkFunction(implementation, 'implementation');
    const context = new MockFunctionContext(original, implementation ?? original, options, restore);
    this.#contexts.push(context);
    return new Proxy(original, {
      get(target, key, receiver) {
        return key === 'mock' ? context : Reflect.get(target, key, receiver);
      },
      apply(target, receiver, args) { return context.invoke(receiver, args); },
      construct(target, args) { return context.invoke(undefined, args, target); }
    });
  }
  fn(original = function() {}, implementation, options = {}) {
    if (original && typeof original === 'object') { options = original; original = function() {}; }
    if (implementation && typeof implementation === 'object') { options = implementation; implementation = undefined; }
    return this.#wrap(original, implementation, options);
  }
  method(object, key, implementation, options = {}) {
    checkTarget(object, key, 'methodName');
    if (implementation && typeof implementation === 'object') { options = implementation; implementation = undefined; }
    if (options.getter && options.setter) {
      throw mockArgError("The property 'options.setter' cannot be used with 'options.getter'");
    }
    const desc = descriptor(object, key);
    const field = options.getter ? 'get' : options.setter ? 'set' : 'value';
    if (typeof desc?.[field] !== 'function') {
      throw mockArgError("The argument 'methodName' must be a method. Received " + inspect(key));
    }
    if (own(object, key) && !desc.configurable && !desc.writable) {
      throw new TypeError('Cannot redefine property: ' + String(key));
    }
    const restore = () => { Object.defineProperty(object, key, desc); };
    const wrapped = this.#wrap(desc[field], implementation, options, restore);
    Object.defineProperty(object, key, { ...desc, [field]: wrapped });
    return wrapped;
  }
  getter(object, key, implementation, options = {}) {
    if (implementation && typeof implementation === 'object') { options = implementation; implementation = undefined; }
    if (options.getter === false) throw mockArgError("The property 'options.getter' cannot be false");
    return this.method(object, key, implementation, { ...options, getter: true });
  }
  setter(object, key, implementation, options = {}) {
    if (implementation && typeof implementation === 'object') { options = implementation; implementation = undefined; }
    if (options.setter === false) throw mockArgError("The property 'options.setter' cannot be false");
    return this.method(object, key, implementation, { ...options, setter: true });
  }
  property(object, key, value) {
    checkTarget(object, key, 'propertyName');
    const desc = descriptor(object, key);
    if (!desc || !own(desc, 'value')) throw mockArgError("The argument 'propertyName' must be a data property");
    if (arguments.length < 3) value = desc.value;
    const context = new MockPropertyContext(value, restorer(object, key));
    Object.defineProperty(object, key, {
      configurable: true, enumerable: desc.enumerable,
      get: () => context.access('get'),
      set(next) {
        if (!desc.writable) throw mockArgError("The argument 'propertyName' must be writable");
        context.access('set', next);
      }
    });
    this.#contexts.push(context);
    return new Proxy(object, {
      get(target, name, receiver) { return name === 'mock' ? context : Reflect.get(target, name, receiver); }
    });
  }
  restoreAll() {
    for (let i = this.#contexts.length - 1; i >= 0; i--) this.#contexts[i].restore();
  }
  reset() {
    this.restoreAll();
    this.#contexts.length = 0;
    this.#timers?.reset();
  }
}
test.mock = new MockTracker();
function mockCalls(fn) {
  if (typeof fn !== 'function' || !(fn.mock instanceof MockFunctionContext)) {
    throw invalid('fn', 'mock function', fn);
  }
  return fn.mock.calls;
}
function checkCalls(count, message) {
  if (!count) assert.fail(message ?? 'Expected mock function to have been called');
}
assertions.set('called', (fn, message) => checkCalls(mockCalls(fn).length, message));
assertions.set('callCount', (fn, expected, message) => {
  checkNumber(expected, 'expected', 0);
  const count = mockCalls(fn).length;
  if (count !== expected) assert.fail(message ??
    `Expected mock function to have been called ${expected} times, but it was called ${count} times`);
});
assertions.set('lastCalledWith', (fn, ...args) => {
  const calls = mockCalls(fn);
  checkCalls(calls.length);
  assert.deepStrictEqual(calls.at(-1).arguments, args, 'Expected last call of mock function to have been called with:');
});
assertions.set('nthCalledWith', (fn, n, ...args) => {
  checkNumber(n, 'n', 1);
  const calls = mockCalls(fn);
  if (calls.length < n)
    assert.fail(`Expected mock function to have been called at least ${n} times, but it was called ${calls.length} times`);
  assert.deepStrictEqual(calls[n - 1].arguments, args, `Expected call ${n} of mock function to have been called with:`);
});

const clock = core.clock;
const realDate = Date;
const timerNames = ['setTimeout', 'setInterval', 'setImmediate', 'Date', 'scheduler.wait'];
let timerOwner;
class MockTimers {
  #clock;
  #tasks = new Map();
  #undo = [];
  #check() {
    if (!this.#clock) throw Object.assign(new Error('MockTimers is not enabled!'), { code: 'ERR_INVALID_STATE' });
  }
  #replace(object, key, value) {
    this.#undo.push(restorer(object, key));
    object[key] = value;
  }
  #wait(ms, value, options = {}, immediate = false) {
    return new Promise((resolve, reject) => {
      const { signal, ref = true } = options;
      if (signal !== undefined && !(signal instanceof AbortSignal)) {
        throw invalid('options.signal', 'AbortSignal', signal);
      }
      const timer = this.#schedule(() => {
        signal?.removeEventListener('abort', abort);
        resolve(value);
      }, ms, [], false, immediate);
      if (!ref) timer.unref();
      function abort() {
        timer.close();
        reject(Object.assign(new Error('The operation was aborted', { cause: signal.reason }),
          { name: 'AbortError', code: 'ABORT_ERR' }));
      }
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
  }
  #schedule(fn, ms, args, repeat, immediate) {
    const numeric = Number(ms);
    const delay = immediate ? 0 : numeric >= 1 && numeric <= R.timeoutMax ? Math.trunc(numeric) : 1;
    let id, ref = true;
    const clear = () => {
      if (this.#clock) clock.clear(this.#clock, id);
      this.#tasks.delete(id);
    };
    const schedule = () => {
      id = clock.schedule(this.#clock, delay, repeat);
      this.#tasks.set(id, { fn, args, repeat, handle });
    };
    const handle = {
      ref() { ref = true; return this; }, unref() { ref = false; return this; },
      hasRef() { return ref; }, close() { clear(); return this; },
      refresh() { clear(); schedule(); return this; },
      [Symbol.dispose]: clear
    };
    schedule();
    return handle;
  }
  enable(options = {}) {
    if (timerOwner) throw Object.assign(new Error('MockTimers is already enabled!'), { code: 'ERR_INVALID_STATE' });
    const apis = options.apis ?? timerNames;
    if (!Array.isArray(apis)) throw invalid('options.apis', 'Array', apis);
    const now = options.now instanceof realDate ? options.now.getTime() : options.now ?? 0;
    if (typeof now !== 'number') throw invalid('options.now', 'number', now);
    if (now < 0 || !Number.isFinite(now)) {
      throw Object.assign(new TypeError('Invalid UNIX epoch'), { code: 'ERR_INVALID_ARG_VALUE' });
    }
    for (const name of apis) {
      if (typeof name !== 'string') throw invalid('options.apis', 'string', name);
      if (!timerNames.includes(name)) {
        throw Object.assign(new TypeError('Unsupported timer ' + String(name)), { code: 'ERR_INVALID_ARG_VALUE' });
      }
    }
    timerOwner = this;
    this.#clock = clock.create(now);
    for (const name of new Set(apis)) {
      if (name === 'Date') {
        const time = () => clock.read(this.#clock);
        const fake = new Proxy(realDate, {
          get(target, key, receiver) {
            if (key === 'isMock') return true;
            if (key === 'now') return time;
            if (key === 'toString') return () => Function.prototype.toString.call(target).replace(/\s+/g, ' ');
            return Reflect.get(target, key, receiver);
          },
          construct(target, args, newTarget) { return Reflect.construct(target, args.length ? args : [time()], newTarget); },
          apply() { return new realDate(time()).toString(); }
        });
        this.#replace(globalThis, 'Date', fake);
        continue;
      }
      const promises = R.builtins['timers/promises'];
      if (name === 'scheduler.wait') {
        this.#replace(promises.scheduler, 'wait', (ms, options) => this.#wait(ms, undefined, options));
        continue;
      }
      const clearName = 'clear' + name.slice(3);
      const schedule = name === 'setImmediate'
        ? (fn, ...args) => this.#schedule(fn, 0, args, false, true)
        : (fn, delay, ...args) => this.#schedule(fn, delay, args, name === 'setInterval', false);
      if (name === 'setInterval') {
        this.#replace(promises, name, (ms, value, options) =>
          R.promiseInterval(schedule, handle => handle?.close(), ms, value, options));
      } else {
        const asyncSchedule = name === 'setImmediate' ?
          (value, options) => this.#wait(0, value, options, true) :
          (ms, value, options) => this.#wait(ms, value, options);
        schedule[R.builtins.util.promisify.custom] = asyncSchedule;
        this.#replace(promises, name, asyncSchedule);
      }
      for (const object of [globalThis, R.builtins.timers]) {
        this.#replace(object, name, schedule);
        this.#replace(object, clearName, handle => handle?.close?.());
      }
    }
  }
  tick(ms = 1) {
    this.#check();
    if (typeof ms === 'number' && ms < 0) throw mockArgError('Time must not be negative');
    checkNumber(ms, 'time', 0);
    this.setTime(clock.read(this.#clock) + ms);
    while (this.#clock) {
      const id = clock.take(this.#clock);
      if (!id) break;
      const task = this.#tasks.get(id);
      if (!task.repeat) this.#tasks.delete(id);
      Reflect.apply(task.fn, task.handle, task.args);
    }
  }
  setTime(time) {
    this.#check();
    checkNumber(time, 'time', 0);
    clock.set(this.#clock, time);
  }
  runAll() {
    this.#check();
    this.tick(clock.last(this.#clock) - clock.read(this.#clock));
  }
  reset() {
    if (!this.#clock) return;
    while (this.#undo.length) this.#undo.pop()();
    this.#tasks.clear();
    this.#clock = undefined;
    timerOwner = undefined;
  }
  [Symbol.dispose]() { this.reset(); }
}

// Public reporters consume test event records. They do not run a test or
// assume the events were produced by this process.
function terminal(type) { return type === 'test:pass' || type === 'test:fail'; }
function eventNode(type, data) {
  const ok = type === 'test:pass';
  return {
    ...data, skipped: data.skip, expected: data.expectFailure,
    passedAttempt: data.details?.passed_on_attempt,
    duration: data.details?.duration_ms ?? 0, error: data.details?.error,
    location: { scriptName:data.file, lineNumber:data.line, columnNumber:data.column },
    status: core.outcome(ok, !!data.skip, !!data.todo, false, false)
  };
}
async function* dot(source) {
  let count = 0;
  const failures = [];
  for await (const { type, data } of source) {
    if (!terminal(type)) continue;
    const failed = type === 'test:fail';
    if (failed) failures.push(eventNode(type, data));
    yield failed ? 'X' : '.';
    if (++count % 20 === 0) yield '\n';
  }
  if (count % 20) yield '\n';
  if (failures.length) yield failureLines(failures, true).join('\n') + '\n';
}
async function* tapReporter(source) {
  yield 'TAP version 13\n';
  for await (const { type, data } of source) {
    const indent = '    '.repeat(data.nesting || 0);
    if (type === 'test:start') yield indent + '# Subtest: ' + data.name + '\n';
    else if (type === 'test:plan') yield indent + '1..' + data.count + '\n';
    else if (type === 'test:diagnostic' || type === 'test:log') yield indent + '# ' + data.message + '\n';
    else if (terminal(type)) {
      const node = eventNode(type, data);
      const prefix = type === 'test:pass' ? 'ok ' : 'not ok ';
      yield indent + prefix + data.testNumber + ' - ' + data.name + label(node, true) + '\n';
      yield indent + '  ---\n' + indent + '  duration_ms: ' + node.duration + '\n';
      yield indent + "  type: '" + (data.details?.type ?? 'test') + "'\n";
      if (data.details?.error) yield indent + '  error: ' + JSON.stringify(data.details.error.message) + '\n';
      yield indent + '  ...\n';
    } else if (type === 'test:stdout' || type === 'test:stderr') yield data.message;
  }
}
const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;')
  .replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll("'", '&apos;');
async function* junitReporter(source) {
  yield '<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n';
  // JUnit puts aggregate counts in the opening tag. Keep the current
  // suite until its terminal record, then release it to its parent.
  const open = [];
  for await (const { type, data } of source) {
    const depth = data.nesting ?? 0;
    const indent = '\t'.repeat(depth + 1);
    if (type === 'test:start') {
      open[depth] = { tests: 0, failed: 0, skipped: 0, text: '', timestamp: new Date().toISOString() };
      continue;
    }
    if (type !== 'test:diagnostic' && type !== 'test:log' && !terminal(type)) continue;
    const parent = open[depth - 1];
    let text;
    if (type === 'test:diagnostic' || type === 'test:log') {
      text = indent + '<!-- ' + xml(data.message).replaceAll('--', '- -') + ' -->\n';
    } else {
      const frame = open[depth];
      open.length = Math.min(depth, open.length);
      const time = ((data.details?.duration_ms ?? 0) / 1000).toFixed(6);
      const label = `name="${xml(data.name)}" time="${time}"`;
      const skipped = data.skip || data.todo;
      const failed = type === 'test:fail' && !skipped;
      if (parent) {
        parent.tests++;
        if (skipped) parent.skipped++;
        if (failed) parent.failed++;
      }
      if (frame?.tests) {
        const host = xml(R.builtins.os.hostname());
        text = `${indent}<testsuite ${label} disabled="0" errors="0" tests="${frame.tests}" ` +
          `failures="${frame.failed}" skipped="${frame.skipped}" timestamp="${frame.timestamp}" hostname="${host}">\n` +
          frame.text + indent + '</testsuite>\n';
      } else {
        const group = xml(data.classname ?? data.details?.classname ?? 'test');
        const file = data.file ? ` file="${xml(data.file)}"` : '';
        text = `${indent}<testcase ${label} classname="${group}"${file}`;
        if (skipped) {
          text += `>\n${indent}\t<skipped type="${data.skip ? 'skipped' : 'todo'}" message="${xml(skipped)}"/>\n` +
            indent + '</testcase>\n';
        } else if (failed) {
          const error = data.details?.error;
          const reason = xml(error?.message ?? 'failed');
          const failureType = xml(error?.failureType ?? 'testCodeFailure');
          text += ` failure="${reason}">\n${indent}\t<failure type="${failureType}" message="${reason}">\n` +
            xml(inspect(error?.cause ?? error)) + `\n${indent}\t</failure>\n${indent}</testcase>\n`;
        } else text += '/>\n';
      }
    }
    if (parent) parent.text += text;
    else yield text;
  }
  yield '</testsuites>\n';
}
class SpecReporter extends R.builtins.stream.Transform {
  #open = [];
  #failed = [];
  constructor() {
    super({ writableObjectMode: true });
  }
  _transform({ type, data }, encoding, callback) {
    const depth = data.nesting || 0;
    const indent = '  '.repeat(depth);
    if (type === 'test:start') {
      if (this.#open[depth - 1]) {
        this.push('  '.repeat(depth - 1) + '▶ ' + this.#open[depth - 1] + '\n');
        this.#open[depth - 1] = undefined;
      }
      this.#open[depth] = data.name;
    } else if (terminal(type)) {
      this.#open.length = Math.min(this.#open.length, depth);
      const node = eventNode(type, data);
      this.push(indent + resultLine(node) + '\n');
      if (type === 'test:fail' && node.error?.failureType !== 'subtestsFailed') {
        this.#failed.push(node);
      }
    }
    else if (type === 'test:diagnostic' || type === 'test:log') this.push(indent + 'ℹ ' + data.message + '\n');
    else if (type === 'test:stdout' || type === 'test:stderr') this.push(data.message);
    callback();
  }
  _flush(callback) {
    if (this.#failed.length) this.push(failureLines(this.#failed, false).join('\n') + '\n');
    callback();
  }
}
class LcovReporter extends R.builtins.stream.Transform {
  constructor(options) { super({ ...options, writableObjectMode: true }); }
  _transform({ type, data }, encoding, callback) {
    if (type !== 'test:coverage') return callback();
    const lines = ['TN:'];
    try {
      const { files, workingDirectory } = data.summary;
      for (const file of files) {
        lines.push('SF:' + R.builtins.path.relative(workingDirectory, file.path));
        const names = file.functions.map((fn, index) => fn.name || 'anonymous_' + index);
        file.functions.forEach((fn, index) => lines.push(`FN:${fn.line},${names[index]}`));
        file.functions.forEach((fn, index) => lines.push(`FNDA:${fn.count},${names[index]}`));
        lines.push('FNF:' + file.totalFunctionCount, 'FNH:' + file.coveredFunctionCount);
        file.branches.forEach((branch, index) => lines.push(`BRDA:${branch.line},${index},0,${branch.count}`));
        lines.push('BRF:' + file.totalBranchCount, 'BRH:' + file.coveredBranchCount);
        for (const line of [...file.lines].sort((a, b) => a.line - b.line)) lines.push(`DA:${line.line},${line.count}`);
        lines.push('LH:' + file.coveredLineCount, 'LF:' + file.totalLineCount, 'end_of_record');
      }
    } catch (error) { return callback(error); }
    callback(null, lines.join('\n') + '\n');
  }
}
// The public exports are factories, so callers may also pass them as
// transform functions to Readable.compose().
function spec() { return new SpecReporter(); }
function lcov(...args) { return new LcovReporter(...args); }
R.builtins['test/reporters'] = { dot, junit: junitReporter, spec, tap: tapReporter, lcov };

// Programmatic runs have separate roots. Their results belong to the
// returned TestsStream; failed assertions do not set the caller's exit code.
class TestsStream extends R.builtins.stream.Readable {
  constructor() { super({ objectMode: true }); }
  _read() {}
  report(type, data) {
    if (this.destroyed) return;
    this.emit(type, data);
    this.push({ type, data });
  }
}
R.createTestStream = () => new TestsStream();
R.finishTestStream = observeRun;
R.testEvents = result => {
  const stream = new TestsStream();
  queueMicrotask(() => {
    try { observeRun(stream, result); }
    catch (error) { stream.destroy(error); }
  });
  return stream;
};
function testLocation(node) {
  return { line: node.location?.lineNumber, column: node.location?.columnNumber, file: node.location?.scriptName };
}
function eventOutcome(node, parent, data, number) {
  const ok = !node.failed && node.status !== 'todo-failed';
  const details = { duration_ms: Number(node.duration), type: node.suite ? 'suite' : 'test' };
  if (node.historyKey) details.attempt = node.attempt;
  if (node.passedAttempt !== undefined) details.passed_on_attempt = node.passedAttempt;
  if (data.nesting > 0) details.classname = parent.name;
  if (!ok && node.error) {
    const error = node.error;
    details.error = node.loadError || error.failureType === 'testAborted' || error.code === 'ERR_TEST_FAILURE' ? error :
      failure(error.message ?? String(error), error.failureType, error);
  }
  if (node.skipped) data.skip = node.skipped;
  else if (node.todo) data.todo = node.todo;
  if (node.expected) data.expectFailure = node.expected;
  data.testNumber = node.drawNumber ?? number;
  return { data, details, ok };
}
function reportOutcome(report, node, outcome, childCount) {
  const { data, details, ok } = outcome;
  const { nesting } = data;
  if (childCount) report('plan', { nesting: nesting + 1, count: childCount, ...testLocation(node) });
  if (details.classname) data.classname = details.classname;
  report(ok ? 'pass' : 'fail', { ...data, details });
  for (const message of node.diagnostics ?? []) {
    report('diagnostic', { nesting, message, level: 'info', ...testLocation(node) });
  }
}
// Scheduling events and test:log go directly to a programmatic run's
// stream. Terminal events are ordered by declaration, even if later
// siblings complete first. A pending child can publish its own children.
function liveEvents(stream, tree) {
  const report = (name, data) => stream.report('test:' + name, data);
  function enqueue(node) {
    if (node.eventData) return;
    const parent = node.parent;
    const data = node.eventData = {
      nesting: ancestors(node).length - 1, name: node.name, testId: node.testId, parentId: parent.testId,
      tags: node.options.tags, ...testLocation(node)
    };
    report('enqueue', { ...data, type: node.suite ? 'suite' : 'test' });
  }
  function start(node) {
    if (node === tree || node.eventsStarted) return;
    node.eventsStarted = true;
    start(node.parent);
    report('start', { ...node.eventData });
  }
  function flush(parent) {
    while ((parent.eventsCursor ?? 0) < parent.children.length) {
      const index = parent.eventsCursor ?? 0;
      const child = parent.children[index];
      if (!child.filtered) {
        if (child.children.length) flush(child);
        if (!child.outcome) return;
        start(child);
        reportOutcome(report, child, child.outcome, child.eventsCount ?? 0);
      }
      parent.eventsCursor = index + 1;
    }
  }
  return {
    enqueue,
    log: entry => report('log', entry),
    dequeue(node) {
      enqueue(node);
      const parent = node.parent;
      parent.eventsCount = (parent.eventsCount ?? 0) + 1;
      node.eventsNumber = parent.eventsCount;
      report('dequeue', { ...node.eventData, type: node.suite ? 'suite' : 'test' });
    },
    complete(node) {
      const result = node.outcome = eventOutcome(node, node.parent, { ...node.eventData }, node.eventsNumber);
      report('complete', { ...result.data, details: { ...result.details, passed: result.ok } });
      flush(tree);
    }
  };
}
R.testCounts = (values, topLevel) => Object.assign(Object.create(null), {
  tests: values[0], failed: values[3], passed: values[2], cancelled: values[4], skipped: values[5],
  todo: values[6], topLevel, suites: values[1]
});
function observeRun(stream, result) {
  const { tree, stats, failed, outputs } = result;
  let entryFile;
  const report = (name, data) => {
    if (entryFile) data.entryFile = entryFile;
    stream.report('test:' + name, data);
  };
  const children = parent => parent.children.filter(t => !t.filtered && t.status);
  const ids = new Map();
  function id(node) {
    ids.set(node, node.testId ?? ids.size + 1);
    for (const child of node.children) id(child);
  }
  const roots = children(tree);
  for (const node of tree.children) id(node);
  function visit(node, parent, nesting, number, parentStart) {
    const type = node.suite ? 'suite' : 'test';
    const data = {
      nesting, name: node.name, testId: ids.get(node), parentId: ids.get(parent) ?? 0,
      tags: node.options?.tags ?? node.tags ?? [], ...testLocation(node)
    };
    report('enqueue', { ...data, type });
    report('dequeue', { ...data, type });
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      parentStart?.();
      report('start', { ...data });
    };
    const nested = children(node);
    let next = 0;
    function logs(after) {
      while (node.logs?.[next]?.after === after) report('log', { ...node.logs[next++].entry });
    }
    logs(0);
    nested.forEach((item, i) => {
      visit(item, node, nesting + 1, i + 1, start);
      logs(i + 1);
    });
    const outcome = eventOutcome(node, parent, { ...data }, number);
    report('complete', { ...outcome.data, details: { ...outcome.details, passed: outcome.ok } });
    start();
    reportOutcome(report, node, outcome, nested.length);
  }
  let position = 0;
  if (result.fileReports && result.liveStream !== stream) {
    // A child process is a scheduling unit. Its individual tests and
    // summary are distinct from the outer aggregate, even with one file.
    for (const [index, batch] of result.fileReports.entries()) {
      const { file, output, duration } = batch;
      const data = {
        name: R.builtins.path.relative(process.cwd(), file), nesting: 0, file,
        line: 1, column: 1, testId: index + 1, parentId: 0, tags: []
      };
      report('enqueue', { ...data, type: 'test' });
      report('dequeue', { ...data, type: 'test' });
      if (output.stdout) report('stdout', { file, message: output.stdout });
      if (output.stderr) report('stderr', { file, message: output.stderr });
      const tests = children(batch);
      entryFile = file;
      for (const test of tests) {
        for (const message of test.fileDiagnostics ?? []) report('diagnostic', { nesting: 0, message, level: 'info' });
        visit(test, tree, 0, ++position);
      }
      if (batch.hasTestReport) {
        report('summary', { file, success: !batch.failed, counts: R.testCounts(batch.stats, tests.length),
          duration_ms: Number(duration) });
      }
      entryFile = undefined;
      report('complete', { ...data, testNumber: index + 1,
        details: { type: 'test', passed: !batch.failed, duration_ms: Number(duration) } });
    }
  } else if (!result.fileReports) {
    for (const { file, stdout, stderr } of outputs) {
      if (stdout) report('stdout', { file, message: stdout });
      if (stderr) report('stderr', { file, message: stderr });
    }
    if (!tree.events) roots.forEach((node, i) => visit(node, tree, 0, i + 1));
  }
  report('plan', { nesting: 0, count: result.planSize ?? roots.length });
  const diagnostic = message => report('diagnostic', { nesting: 0, message, level: 'info' });
  for (const message of tree.diagnostics ?? []) diagnostic(message);
  statsKeys.forEach((key, i) => diagnostic(key + ' ' + stats[i]));
  diagnostic('duration_ms ' + tree.duration);
  const counts = R.testCounts(stats, roots.length);
  report('summary', { success: !failed, counts, duration_ms: Number(tree.duration) });
  stream.push(null);
}

R.runTestFilesInProcess = async function runTestFilesInProcess(files, options = {}, cli = false, stream) {
  process.env.NODE_TEST_WORKER_ID = '1';
  const session = { options, stats: [0, 0, 0, 0, 0, 0, 0], active: new Set(), snapshots: new SnapshotManager(!!options.updateSnapshots) };
  const tree = makeNode(null, true, '<root>', {
    concurrency: options.concurrency ?? 1, timeout: options.timeout, randomSeed: options.randomSeed
  });
  tree.diagnostics.push(...R.testOrderDiagnostic(options));
  tree.session = session;
  session.caller = owningTree(execution.getStore());
  tree.history = R.readTestHistory(options);
  tree.start = now();
  if (stream) tree.events = liveEvents(stream, tree);
  if (cli) enableSpecStream(tree, options);
  // In-process runs own the current event loop. Late exceptions must
  // reach the same summary before the error listeners are removed.
  const idle = deferred();
  const stop = () => {
    if (hasNestedRun(tree)) {
      wake(() => {});
      return;
    }
    if (!session.active.size) idle.resolve();
    else wake(() => {});
    for (const node of session.active) {
      node.cancelled = true;
      node.controller.abort(failure('Promise resolution is still pending but the event loop has already resolved',
        'cancelledByParent'));
    }
  };
  watchErrors(tree);
  process.on('beforeExit', stop);
  try {
    if (options.preloads?.length || options.imports?.length) {
      await declaration.run(tree, async () => {
        const { path, module: Module } = R.builtins;
        const base = options.cwd ?? process.cwd();
        const parent = new Module(path.resolve(base, 'internal-preload'));
        parent.id = 'internal/preload';
        for (const id of options.preloads ?? []) Module._load(id, parent);
        for (const id of options.imports ?? []) await H.importEntry(R.esmResolve(id, path.resolve(base, '[preload]')));
      });
    }
    for (const [index, file] of files.entries()) {
      tree.filePath = file;
      try {
        await declaration.run(tree, async () => {
          if (file.endsWith('.mjs') || R.format(file) === 'module') await H.importEntry(file);
          else R.builtins.module._load(file);
        });
      } catch (err) {
        const fileName = options.files?.[index] ?? R.builtins.path.relative(options.cwd ?? process.cwd(), file);
        register(tree, false, {}, [fileName, () => { throw err; }]);
        tree.children.at(-1).loadError = true;
        tree.children.at(-1).location = { scriptName: file, lineNumber: 1, columnNumber: 1 };
      }
    }
    tree.filePath = undefined;
    try { await execution.run(tree, runBody, tree); }
    catch (error) { firstError(tree, error); }
    tree.running = false;
    beginTrace(tree);
    try { await execution.run(tree, runHooks, tree.after, tree.context); }
    catch (error) { firstError(tree, error); }
    endTrace(tree);
    if (!options.forceExit) await idle.promise;
    session.snapshots.writeSnapshotFiles();
    tree.finished = true;
    tree.duration = elapsed(tree.start);
    R.writeTestHistory(tree.history, tree);
    return { tree, stats: session.stats, failed: !!(tree.error || tree.forbidden || tree.asyncFailed) || session.stats[4] > 0, outputs: [] };
  } finally {
    process.off('beforeExit', stop);
    unwatchErrors(tree);
  }
};

function arrayError(key, value) {
  return R.codedError(new TypeError(
    `The "options.${key}" property must be an instance of Array. Received ${R.received(value)}`),
    'ERR_INVALID_ARG_TYPE');
}
function arrayOption(options, key) {
  const value = options[key];
  if (value === undefined) return;
  if (!Array.isArray(value)) throw arrayError(key, value);
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string') throw invalid(`options.${key}[${i}]`, 'string', value[i]);
  }
}
function patterns(value, key) {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).map((entry, i) => {
    if (entry instanceof RegExp) return entry;
    if (typeof entry !== 'string') throw invalid(
      `options.${key}[${i}]`, 'string or an instance of RegExp', entry);
    return convertStringToRegExp(entry, 'options.' + key + '[' + i + ']');
  });
}
function run(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalid('options', 'object', options);
  const { setup, only, cwd = process.cwd(), isolation = 'process', concurrency, timeout } = options;
  if (typeof cwd !== 'string') throw invalid('options.cwd', 'string', cwd);
  if (options.globalSetupPath != null && typeof options.globalSetupPath !== 'string' &&
      !Buffer.isBuffer(options.globalSetupPath)) {
    throw invalid('options.globalSetupPath', 'string or an instance of Buffer or URL', options.globalSetupPath);
  }
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) {
    throw R.codedError(new TypeError('The "options.signal" property must be an instance of AbortSignal. Received ' +
      R.received(options.signal)), 'ERR_INVALID_ARG_TYPE');
  }
  if (options.env != null) {
    if (typeof options.env !== 'object' || Array.isArray(options.env))
      throw invalid('options.env', 'object', options.env);
    if (isolation === 'none') throw invalidSetting('options.env', options.env, "is not supported with isolation='none'");
  }
  if (setup !== undefined) checkFunction(setup, 'options.setup');
  if (only !== undefined && typeof only !== 'boolean') throw invalid('options.only', 'boolean', only);
  for (const flag of ['forceExit', 'forbidOnly']) {
    if (options[flag] != null && typeof options[flag] !== 'boolean') throw invalid('options.' + flag, 'boolean', options[flag]);
  }
  if (!['process', 'none'].includes(isolation)) throw Object.assign(new TypeError(
    `The property 'options.isolation' must be one of: 'process', 'none'. Received ${inspect(isolation)}`),
    { code: 'ERR_INVALID_ARG_VALUE' });
  if (concurrency !== undefined && typeof concurrency !== 'boolean') checkNumber(concurrency, 'options.concurrency', 1);
  if (timeout !== undefined) checkNumber(timeout, 'options.timeout', 0, true);
  for (const key of ['files', 'argv', 'execArgv']) arrayOption(options, key);
  if (options.coverage) return R.unsupported('node:test.run coverage');
  const config = {
    ...options, cwd, forbidOnly: options.forbidOnly ?? settings().forbidOnly,
    namePatterns: patterns(options.testNamePatterns, 'testNamePatterns'),
    skipPatterns: patterns(options.testSkipPatterns, 'testSkipPatterns')
  };
  R.configureTestOrder(config);
  R.configureTagFilters(config, options.testTagFilters, 'options.testTagFilters');
  const stream = new TestsStream();
  Promise.resolve().then(async () => {
    const teardown = await R.globalTestSetup(config);
    try {
      if (setup) await setup(stream);
      // FileTest.name retains the caller's spelling. Resolve against the
      // selected working directory only when loading the script.
      const files = options.files === undefined ? R.discoverTests([], cwd) :
        isolation === 'none' ? options.files.map(name => R.builtins.path.resolve(cwd, name)) : options.files;
      const execute = isolation === 'none' ? R.runTestFilesInProcess : R.runTestFiles;
      const result = await execute(R.selectTestFiles(files, config), config, false, stream);
      observeRun(stream, result);
    } finally {
      if (teardown) await teardown();
    }
  }).catch(error => stream.destroy(error));
  return stream;
}
test.run = run;

// A snapshot manager belongs to one run. Readers parse only the generated
// data format in MoonBit and never evaluate JavaScript from the file.
let rootSnapshots;
const defaultSerializers = [value => JSON.stringify(value, null, 2)];
const defaultResolveSnapshotPath = file => typeof file === 'string' ? file + '.snapshot' : file;
let serializers = defaultSerializers;
let resolveSnapshotPath = defaultResolveSnapshotPath;
function checkSerializers(value, name) {
  if (!Array.isArray(value)) {
    const label = name.includes('.') ? 'property' : 'argument';
    throw Object.assign(new TypeError(`The "${name}" ${label} must be an instance of Array. Received ${R.received(value)}`),
      { code: 'ERR_INVALID_ARG_TYPE' });
  }
  for (let i = 0; i < value.length; i++) checkFunction(value[i], name + '[' + i + ']');
  return value;
}
test.snapshot = {
  setDefaultSnapshotSerializers(value) {
    serializers = checkSerializers(value, 'serializers').slice();
  },
  setResolveSnapshotPath(fn) {
    checkFunction(fn);
    resolveSnapshotPath = fn;
  }
};
function snapshotFailure(reason, fields) {
  return Object.assign(R.codedError(new Error('Invalid state: ' + reason), 'ERR_INVALID_STATE'), fields);
}
const missingSnapshot = ' Missing snapshots can be generated by rerunning the command with the --test-update-snapshots flag.';
function accessSnapshot(filename, write, fn) {
  try {
    if (write) R.builtins.fs.mkdirSync(R.builtins.path.dirname(filename), { recursive: true });
    return fn();
  } catch (cause) {
    const help = !write && cause?.code === 'ENOENT' ? missingSnapshot : '';
    throw snapshotFailure("Cannot " + (write ? 'write' : 'read') + " snapshot file '" + filename + ".'" + help,
      { cause, filename });
  }
}
function snapshotOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalid('options', 'object', options);
  const list = options.serializers;
  return checkSerializers(list === undefined ? serializers : list, 'options.serializers');
}
class SnapshotFile {
  constructor(filename, loaded) {
    this.snapshotFile = filename;
    this.snapshots = Object.create(null);
    this.nameCounts = new Map();
    this.loaded = loaded;
  }
  nextId(name) {
    const count = (this.nameCounts.get(name) ?? 0) + 1;
    this.nameCounts.set(name, count);
    return name + ' ' + count;
  }
  getSnapshot(id) {
    if (own(this.snapshots, id)) return this.snapshots[id];
    const filename = this.snapshotFile;
    throw snapshotFailure("Snapshot '" + id + "' not found in '" + filename + ".'" + missingSnapshot,
      { snapshot: id, filename });
  }
  setSnapshot(id, value) {
    // Keys include JSON escapes for control characters and lone surrogates.
    const key = JSON.stringify(id).slice(1, -1).replaceAll('`', '\\`').replaceAll('${', '\\${');
    this.snapshots[key] = value;
  }
  readFile() {
    if (this.loaded) return;
    const filename = this.snapshotFile;
    accessSnapshot(filename, false, () => {
      const text = R.builtins.fs.readFileSync(filename, 'utf8').replaceAll('\r\n', '\n');
      const entries = Object.create(null);
      if (!core.snapshots.read(text, (id, data) => { entries[id] = core.snapshots.quote(data); })) {
        throw snapshotFailure("Malformed snapshot file '" + filename + "'.");
      }
      Object.assign(this.snapshots, entries);
      this.loaded = true;
    });
  }
  writeFile() {
    const filename = this.snapshotFile;
    accessSnapshot(filename, true, () => {
      const text = Object.keys(this.snapshots).sort()
        .map(key => core.snapshots.line(key, String(this.snapshots[key]))).join('\n');
      R.builtins.fs.writeFileSync(filename, text);
    });
  }
}
function snapshotValue(input, list, escape) {
  try {
    let value = input;
    for (const apply of list) value = apply(value);
    return escape ? '\n' + core.snapshots.quote(String(value)) + '\n' : value;
  } catch (cause) {
    throw snapshotFailure('The provided serializers did not generate a string.', { input, cause });
  }
}
class SnapshotManager {
  constructor(updateSnapshots) {
    this.updateSnapshots = updateSnapshots;
    this.cache = new Map();
  }
  resolveSnapshotFile(entryFile) {
    if (!this.cache.has(entryFile)) {
      const filename = resolveSnapshotPath(entryFile);
      if (typeof filename !== 'string') throw snapshotFailure('Invalid snapshot filename.', { filename });
      this.cache.set(entryFile, new SnapshotFile(filename, this.updateSnapshots));
    }
    return this.cache.get(entryFile);
  }
  serialize(input, list = serializers) { return snapshotValue(input, list, true); }
  serializeWithoutEscape(input, list = serializers) { return snapshotValue(input, list, false); }
  writeSnapshotFiles() {
    if (this.updateSnapshots) for (const file of this.cache.values()) file.writeFile();
  }
  createAssert() {
    const manager = this;
    return function snapshotAssertion(actual, options = {}) {
      const list = snapshotOptions(options);
      const file = manager.resolveSnapshotFile(this.filePath);
      const value = manager.serialize(actual, list);
      const id = file.nextId(this.fullName);
      if (manager.updateSnapshots) file.setSnapshot(id, value);
      else {
        file.readFile();
        assert.strictEqual(value, file.getSnapshot(id));
      }
    };
  }
  createFileAssert() {
    const manager = this;
    return function fileSnapshotAssertion(actual, path, options = {}) {
      if (typeof path !== 'string') throw invalid('path', 'string', path);
      const value = manager.serializeWithoutEscape(actual, snapshotOptions(options));
      if (manager.updateSnapshots) {
        accessSnapshot(path, true, () => R.builtins.fs.writeFileSync(path, value, 'utf8'));
      } else {
        const expected = accessSnapshot(path, false, () => R.builtins.fs.readFileSync(path, 'utf8'));
        assert.strictEqual(value, expected);
      }
    };
  }
}
function snapshotsFor(context) {
  const session = states.get(context)?.session;
  return session ? session.snapshots : (rootSnapshots ??= new SnapshotManager(!!settings().updateSnapshots));
}
assertions.set('snapshot', function snapshot(...args) {
  return snapshotsFor(this).createAssert().apply(this, args);
});
assertions.set('fileSnapshot', function fileSnapshot(...args) {
  return snapshotsFor(this).createFileAssert().apply(this, args);
});
R.testSnapshot = { SnapshotManager, defaultResolveSnapshotPath, defaultSerializers, ...test.snapshot };
