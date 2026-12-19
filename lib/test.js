// In-process test runner. MoonBit owns queue capacity, outcomes and counters.
// The JS adapter runs user hooks inside an async context and reports results.
const core = R.testCore;
const { AsyncLocalStorage } = R.builtins.async_hooks;
const assert = R.builtins.assert;
const { format, inspect, getCallSites } = R.builtins.util;
const execution = new AsyncLocalStorage();
const declaration = new AsyncLocalStorage();
const assertions = new Map();
const states = new WeakMap();
const planned = new WeakMap();
const stats = [0, 0, 0, 0, 0, 0, 0];
const statsKeys = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
const active = new Set();
const now = () => H.now();
const elapsed = start => Math.max(0, now() - start).toFixed(6).replace(/\.?0+$/, '') || '0';
const settings = () => R.testOptions ?? {};
const hooks = ['before', 'after', 'beforeEach', 'afterEach'];
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
function invalid(name, type, value) {
  const got = value == null ? String(value) : typeof value;
  return Object.assign(new TypeError(`The "${name}" argument must be of type ${type}. Received ${got}`),
    { code: 'ERR_INVALID_ARG_TYPE' });
}
function failure(message, type = 'testCodeFailure', cause) {
  return Object.assign(new Error(message, { cause }), { code: 'ERR_TEST_FAILURE', failureType: type });
}
function range(name, value) {
  return Object.assign(new RangeError(`The value of "${name}" is out of range. Received ${value}`),
    { code: 'ERR_OUT_OF_RANGE' });
}
function checkFunction(value, key = 'fn') {
  if (typeof value !== 'function') throw invalid(key, 'function', value);
}
function checkNumber(value, key, minimum, infinity = false) {
  if (typeof value !== 'number') throw invalid(key, 'number', value);
  if (!(infinity && value === Infinity) && (!Number.isSafeInteger(value) || value < minimum)) {
    throw range(key, value);
  }
}
function deferred() { return Promise.withResolvers(); }
function sourceLocation() {
  const site = getCallSites(12).find(frame => frame.scriptName !== 'node.mbt:bootstrap');
  return site ?? { scriptName: process.argv[1], lineNumber: 0, columnNumber: 0 };
}
function makeNode(parent, suite, name, options, fn) {
  let limit = options.concurrency ?? parent?.limit ?? 1;
  if (typeof limit === 'boolean') limit = limit ? 0x7fffffff : 1;
  checkNumber(limit, 'options.concurrency', 1);
  const timeout = options.timeout ?? parent?.timeout ?? settings().timeout ?? Infinity;
  checkNumber(timeout, 'options.timeout', 0, true);
  if (options.signal != null && !(options.signal instanceof AbortSignal)) {
    throw invalid('options.signal', 'AbortSignal', options.signal);
  }
  const node = {
    parent, name, suite, options, fn, limit, timeout, children: [], queue: core.create(Math.min(limit, 0x7fffffff)),
    fullName: parent?.parent ? parent.fullName + ' > ' + name : name,
    before: [], after: [], beforeEach: [], afterEach: [], diagnostics: [],
    controller: new AbortController(), completion: deferred(), location: parent && sourceLocation(),
    skipped: options.skip, todo: options.todo, expected: options.expectFailure,
    started: false, finished: false, running: false, passed: false, cancelled: false,
    failed: false, error: undefined, retries: options.retries ?? 0, attempt: 0
  };
  if (node.retries) checkNumber(node.retries, 'options.retries', 0);
  node.context = suite ? new SuiteContext(node) : new TestContext(node);
  if (options.plan !== undefined && !suite) node.context.plan(options.plan);
  return node;
}
let root;
function harness() {
  if (!root) {
    root = makeNode(null, true, '<root>', { concurrency: settings().concurrency ?? 1 });
    root.start = now();
    process.once('beforeExit', onIdle);
    queueMicrotask(start);
  }
  return root;
}
function currentParent() { return declaration.getStore() ?? execution.getStore() ?? harness(); }
function addHook(node, type, fn, options = {}) {
  checkFunction(fn);
  if (node.finished) throw failure('Cannot add a hook to a completed test', 'parentAlreadyFinished');
  node[type].push({ fn, options });
}
function register(parent, suite, flags, args) {
  let [name, options, fn] = args;
  if (typeof name === 'function') { fn = name; options = {}; name = undefined; }
  else if (typeof name === 'object' && name !== null) { fn = options; options = name; name = undefined; }
  else if (typeof options === 'function') { fn = options; options = {}; }
  if (fn !== undefined) checkFunction(fn);
  if (name !== undefined && typeof name !== 'string') throw invalid('name', 'string', name);
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) {
    throw invalid('options', 'object', options);
  }
  if (parent.finished) throw failure('Parent test has already finished', 'parentAlreadyFinished');
  const node = makeNode(parent, suite, name || fn?.name || '<anonymous>', { ...options, ...flags }, fn);
  node.number = core.register(parent.queue);
  parent.children.push(node);
  if (suite && fn && !node.skipped) {
    // Describe callbacks declare the children immediately. Their async work
    // must complete before the first child or before hook runs.
    try {
      const result = declaration.run(node, () => fn.call(node.context, node.context));
      if (result?.then) node.definition = Promise.resolve(result).catch(err => { node.definitionError = err; });
    } catch (err) { node.definitionError = err; }
  }
  if (parent.running) dispatch(parent);
  return node.completion.promise;
}
function test(...args) { return register(currentParent(), false, {}, args); }
function suite(...args) { return register(currentParent(), true, {}, args); }
for (const fn of [test, suite]) {
  for (const flag of ['expectFailure', 'skip', 'todo', 'only']) {
    fn[flag] = (...args) => register(currentParent(), fn === suite, { [flag]: true }, args);
  }
}
for (const type of hooks) test[type] = (fn, options) => addHook(currentParent(), type, fn, options);

class SuiteContext {
  constructor(node) { states.set(this, node); }
  get name() { return states.get(this).name; }
  get fullName() { return states.get(this).fullName; }
  get signal() { return states.get(this).controller.signal; }
  get filePath() { return states.get(this).location?.scriptName; }
  get passed() { return states.get(this).passed; }
  get attempt() { return states.get(this).attempt; }
  diagnostic(message) { states.get(this).diagnostics.push(String(message)); }
  log(...args) { this.diagnostic(format(...args)); }
}
class TestContext extends SuiteContext {
  get error() { return states.get(this).error; }
  get workerId() { return settings().workerId; }
  get tags() { return states.get(this).options.tags || []; }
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
    const wait = options.wait ?? 0;
    checkNumber(wait, 'options.wait', 0, true);
    planned.set(this, { count, actual: 0, wait, reached: deferred() });
  }
  runOnly(value) {
    if (typeof value !== 'boolean') throw invalid('value', 'boolean', value);
    states.get(this).only = value;
  }
  skip(message) { states.get(this).skipped = message || true; }
  todo(message) { states.get(this).todo = message || true; }
  test(...args) {
    counted(this);
    return register(states.get(this), false, {}, args);
  }
  async waitFor(condition, { interval = 50, timeout = 1000 } = {}) {
    checkFunction(condition, 'condition');
    checkNumber(interval, 'interval', 0);
    checkNumber(timeout, 'timeout', 0);
    const start = now();
    while (true) {
      try { return await condition(); }
      catch (error) {
        if (now() - start >= timeout) throw error;
        await new Promise(resolve => setTimeout(resolve, interval));
      }
    }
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
    methods[name] = (...args) => { counted(ctx); return fn.call(ctx, ...args); };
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
    if (plan.wait === Infinity) await plan.reached.promise;
    else {
      let timer;
      await Promise.race([plan.reached.promise, new Promise(resolve => { timer = setTimeout(resolve, plan.wait); })]);
      clearTimeout(timer);
    }
  }
  if (plan.actual !== plan.count) {
    throw failure(`plan expected ${plan.count} assertions but received ${plan.actual}`, 'planMismatch');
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
async function timed(work, timeout, signal) {
  if (signal?.aborted) throw signal.reason;
  if (timeout === Infinity && !signal) return work();
  const pending = deferred();
  const abort = () => pending.reject(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  const timer = timeout === Infinity ? undefined : setTimeout(() => {
    pending.reject(failure(`test timed out after ${timeout}ms`, 'testTimeoutFailure'));
  }, timeout);
  try { return await Promise.race([pending.promise, work()]); }
  finally {
    signal?.removeEventListener('abort', abort);
    if (timer) clearTimeout(timer);
  }
}
async function runHooks(list, ctx) {
  for (const { fn, options } of list) {
    await timed(() => invoke(fn, ctx), options.timeout ?? Infinity, options.signal);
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
  const options = settings();
  const chain = [node, ...ancestors(node)];
  if ((options.only || node.parent.only) && !chain.some(item => item.options.only)) return true;
  if (matches(options.skipPatterns, node.fullName)) return true;
  return !node.suite && options.namePatterns?.length && !matches(options.namePatterns, node.fullName);
}
function firstError(node, error) {
  if (!node.error) node.error = error instanceof Error ? error : failure(inspect(error), 'testCodeFailure', error);
  node.passed = false;
}
function dispatch(parent) {
  if (!parent.running || parent.dispatching) return;
  parent.dispatching = true;
  try {
    while (true) {
      const index = core.take(parent.queue);
      if (index < 0) break;
      const child = parent.children[index];
      execution.run(child, execute, child).catch(error => {
        firstError(child, error);
        child.failed = true;
        process.exitCode = 1;
      }).finally(() => {
        core.complete(parent.queue);
        child.finished = true;
        child.completion.resolve();
        dispatch(parent);
        if (core.idle(parent.queue)) parent.drained?.resolve();
      });
    }
  } finally { parent.dispatching = false; }
}
async function runBody(node) {
  const ctx = node.context;
  if (node.definition) await node.definition;
  if (node.definitionError) throw node.definitionError;
  const inherited = ancestors(node);
  if (!node.suite) {
    for (const p of inherited.reverse()) await runHooks(p.beforeEach, ctx);
  }
  await runHooks(node.before, ctx);
  node.running = true;
  dispatch(node);
  if (!node.suite) await invoke(node.fn, ctx);
  if (!core.idle(node.queue)) {
    node.drained = deferred();
    await node.drained.promise;
  }
  if (!node.suite) await checkPlan(ctx);
  if (node.children.some(child => child.failed)) {
    const count = node.children.filter(child => child.failed).length;
    throw failure(`${count} subtest${count === 1 ? '' : 's'} failed`, 'subtestsFailed');
  }
}
async function execute(node) {
  node.start = now();
  node.started = true;
  active.add(node);
  if (shouldFilter(node)) {
    node.filtered = true;
    active.delete(node);
    return;
  }
  if (!node.skipped) {
    const upstream = node.options.signal;
    const stop = () => {
      node.cancelled = true;
      node.controller.abort(upstream.reason);
    };
    if (upstream?.aborted) stop();
    else upstream?.addEventListener('abort', stop, { once: true });
    try {
      for (;;) {
        try {
          await timed(() => runBody(node), node.timeout, node.controller.signal);
          node.passed = true;
          break;
        } catch (error) {
          if (node.cancelled || node.attempt >= node.retries || node.children.length) {
            firstError(node, error);
            break;
          }
          node.attempt++;
        }
      }
    } finally {
      upstream?.removeEventListener('abort', stop);
      node.running = false;
      try {
        await runHooks(node.after, node.context);
        if (!node.suite) {
          for (const p of ancestors(node)) await runHooks(p.afterEach, node.context);
        }
      } catch (error) { firstError(node, error); }
      node.mocks?.reset();
      node.controller.abort();
    }
  } else node.passed = true;
  node.duration = elapsed(node.start);
  node.status = core.outcome(node.passed, !!node.skipped, !!node.todo, !!node.expected, node.cancelled);
  node.failed = core.record(stats, node.suite, node.status);
  if (node.status === 'unexpected-pass') firstError(node, failure('Expected test to fail'));
  if (node.failed && !process.exitCode) process.exitCode = 1;
  active.delete(node);
}
async function start() {
  try { await runHooks(root.before, root.context); }
  catch (error) {
    process.exitCode = 1;
    firstError(root, error);
    for (const child of root.children) child.skipped = true;
  }
  root.running = true;
  dispatch(root);
}
function onIdle() {
  if (root.finished) return;
  if (active.size) {
    // An unresolved Promise alone is not an event-loop handle. Report a
    // cancellation instead of silently allowing unfinished tests to pass.
    for (const node of active) {
      node.cancelled = true;
      node.controller.abort(failure('Promise resolution is still pending but the event loop has already resolved',
        'cancelledByParent'));
    }
    process.once('beforeExit', onIdle);
    setImmediate(() => {});
    return;
  }
  root.finished = true;
  finish().catch(error => { process.exitCode = 1; console.error(error); });
}
async function finish() {
  try { await runHooks(root.after, root.context); }
  catch (error) { firstError(root, error); }
  if (root.error || !core.idle(root.queue)) {
    process.exitCode = 1;
    console.error(root.error || failure('Test queue did not finish'));
  }
  root.duration = elapsed(root.start);
  const reporter = settings().reporter || 'spec';
  const lines = render(root, reporter);
  if (lines.length) process.stdout.write(lines.join('\n') + '\n');
}

function label(node) {
  const reason = node.skipped || node.todo || node.expected;
  if (!reason) return '';
  if (typeof reason === 'string') return ' # ' + reason;
  return ' # ' + (node.skipped ? 'SKIP' : node.todo ? 'TODO' : 'EXPECTED FAILURE');
}
function resultLine(node) {
  return `${core.marker(node.status)} ${node.name} (${node.duration}ms)${label(node)}`;
}
function render(tree, reporter) {
  if (!['spec', 'tap', 'dot'].includes(reporter)) return R.unsupported('test reporter ' + reporter);
  const tap = reporter === 'tap', dot = reporter === 'dot';
  const lines = tap ? ['TAP version 13'] : [];
  const failures = [];
  const dotResults = [];
  const visible = node => node.children.filter(child => !child.filtered && child.status);
  function write(node, depth, number) {
    const indent = (tap ? '    ' : '  ').repeat(depth);
    const children = visible(node);
    if (tap) lines.push(indent + '# Subtest: ' + node.name);
    else if (!dot && children.length) lines.push(indent + '▶ ' + node.name);
    children.forEach((child, i) => write(child, depth + 1, i + 1));
    if (node.failed && node.error?.failureType !== 'subtestsFailed') failures.push(node);
    if (dot) { dotResults.push(node.failed ? 'X' : '.'); return; }
    if (tap) {
      if (children.length) lines.push(indent + '    1..' + children.length);
      const ok = !node.failed && node.status !== 'todo-failed';
      lines.push(indent + (ok ? 'ok ' : 'not ok ') + number + ' - ' + node.name + label(node));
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
  children.forEach((child, i) => write(child, 0, i + 1));
  if (dot) lines.push(dotResults.join(''));
  else {
    if (tap) lines.push('1..' + children.length);
    const mark = tap ? '# ' : 'ℹ ';
    statsKeys.forEach((key, i) => lines.push(mark + key + ' ' + stats[i]));
    lines.push(mark + 'duration_ms ' + tree.duration);
  }
  if (!tap && failures.length) {
    lines.push('', dot ? 'Failed tests:' : '✖ failing tests:');
    for (const failure of failures) {
      const { scriptName, lineNumber, columnNumber } = failure.location;
      lines.push('');
      if (!dot) lines.push(`test at ${scriptName}:${lineNumber}:${columnNumber}`);
      lines.push(resultLine(failure));
      if (failure.error) lines.push('  ' + inspect(failure.error).replace(/\n/g, '\n  '));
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
