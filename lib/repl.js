// QuickJS evaluates scripts in persistent VM realms. The MoonBit session
// tracks unfinished input and serializes lines crossing an await boundary.
const { readline, vm, util, path } = R.builtins;
const core = R.replCore;
const sloppy = Symbol('repl-sloppy');
const strict = Symbol('repl-strict');
const stateKey = Symbol('repl.session');
const thrown = Symbol('repl.thrown');
const domainHandled = Symbol('repl.domainHandled');
const base = readline.Interface.prototype;
const autoGlobals = new WeakSet();
const sessions = new R.builtins.async_hooks.AsyncLocalStorage();
let evaluation = 0;
R.handleReplError = (error, origin) => {
  const server = sessions.getStore();
  if (!server) return false;
  sessions.exit(() => {
    report(server, error, undefined, origin || 'callback');
    server.displayPrompt();
  });
  return true;
};
class Recoverable extends SyntaxError {
  constructor(err) { super(); this.err = err; }
}
function writer(value) {
  if (util.types.isNativeError(value) && value.stack === String(value) && !Object.keys(value).length) {
    return '[' + value.stack + ']';
  }
  return util.inspect(value, { ...writer.options, colors:this?.useColors ?? writer.options.colors });
}
writer.options = { ...util.inspect.defaultOptions, showProxy:true };
Object.defineProperty(util.inspect, 'replDefaults', {
  configurable:true, get:() => writer.options,
  set:options => { Object.assign(writer.options, options); },
});
function isValidSyntax(code) {
  const text = String(code);
  try {
    R.replEval(text, 'REPL', undefined, true, core.asyncInput(text), false);
    return true;
  } catch { return false; }
}
function prepareCode(text, name, context, mode) {
  const asynchronous = core.asyncInput(text);
  const compile = code => R.replEval(code, name, context, true, asynchronous, mode);
  // A bare object at the prompt is an expression unless the grammar only
  // accepts it as a statement block. Compilation never runs the input.
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const expression = '(' + text + ')';
    try { compile(expression); return { code:expression, asynchronous }; }
    catch (err) { if (err?.name !== 'SyntaxError') throw err; }
  }
  compile(text);
  return { code:text, asynchronous };
}
function evaluate(server, text, context, name, callback) {
  if (text === '\n' || !text) return callback(null);
  const realm = context === globalThis ? undefined : context;
  const mode = server.replMode === strict;
  let program;
  try { program = prepareCode(text, name, realm, mode); }
  catch (err) {
    if (err.name === 'SyntaxError' && core.continuation(text, err.message)) {
      return callback(new Recoverable(err));
    }
    return callback(err);
  }
  let value;
  const outerDomain = process.domain;
  try {
    // Node prepends a directive and a void completion in strict mode.
    // Keep that extra source line on named frames and in saved functions.
    const code = mode && program.code.trim() ? "'use strict'; void 0;\n" + program.code : program.code;
    value = R.replEval(code, name, realm, false, program.asynchronous, mode);
  } catch (err) {
    if (process.domain && process.domain !== outerDomain && R.replDomainError?.(err)) {
      return callback(null, domainHandled);
    }
    // A thrown null, undefined or false is distinct from callback(null).
    return callback(err || { [thrown]:err });
  }
  if (program.asynchronous) {
    // JS_EVAL_FLAG_ASYNC wraps the result so a returned promise remains a
    // value. Unwrap exactly once, after the engine executes top-level await.
    value.then(result => callback(null, result.value), err => callback(err || { [thrown]:err }));
  } else callback(null, value);
}

function setValue(context, key, value, enumerable = false) {
  Object.defineProperty(context, key, { value, enumerable, writable:true, configurable:true });
}
function replConsole(server) {
  return new R.builtins.console.Console({ stdout:server.output, colorMode:server.useColors });
}
function contextFor(server) {
  const context = server.useGlobal ? globalThis : vm.createContext(vm.constants.DONT_CONTEXTIFY);
  if (!server.useGlobal) {
    for (const key of Object.keys(globalThis)) {
      if (!(key in context) && key !== '__nodeMbt') setValue(context, key, globalThis[key], true);
    }
    setValue(context, 'global', context, true);
    setValue(context, 'console', replConsole(server));
    for (const name of ['Buffer', 'process', 'URL', 'URLSearchParams', 'AbortController', 'AbortSignal',
                        'Event', 'EventTarget', 'TextEncoder', 'TextDecoder', 'ReadableStream',
                        'WritableStream', 'TransformStream', 'DisposableStack', 'AsyncDisposableStack',
                        'SuppressedError', 'fetch', 'performance', 'queueMicrotask', 'structuredClone',
                        'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']) {
      if (globalThis[name] !== undefined && !(name in context)) setValue(context, name, globalThis[name]);
    }
  }
  const Module = R.builtins.module;
  const filename = path.resolve('repl');
  const module = new Module('<repl>');
  module.filename = null;
  module.paths = Module._nodeModulePaths(process.cwd());
  const load = Module.createRequire(filename);
  setValue(context, 'module', module);
  setValue(context, 'require', load);
  for (const name of Module.builtinModules) {
    if (!/^[a-z][a-z0-9_]*$/.test(name) || name in context) continue;
    function get() { const value = load(name); setValue(context, name, value); return value; }
    autoGlobals.add(get);
    Object.defineProperty(context, name, {
      configurable:true, get,
      set(value) { setValue(context, name, value); },
    });
  }
  return context;
}
function activateContext(server, context) {
  for (const [key, field, assigned] of [
    ['_', 'last', 'underscoreAssigned'], ['_error', 'lastError', 'underscoreErrAssigned'],
  ]) {
    Object.defineProperty(context, key, {
      configurable:true,
      get() { return server[field]; },
      set(value) {
        if (!server[assigned]) {
          server[assigned] = true;
          const label = 'Expression';
          server.output.write(label + ' assignment to ' + key + ' now disabled.\n');
        }
        server[field] = value;
      },
    });
  }
  return context;
}

// Trim the stack before formatting and before invoking prepareStackTrace.
// A timer stores even an anonymous callback on a named handle property,
// which must not be mistaken for a function name. A queueMicrotask call
// has a separate dispatch boundary below the user's anonymous frame.
const reporting = new WeakMap();
R.replFrames = (error, frames) => {
  if (!reporting.has(error)) return;
  const last = frames.findLastIndex(frame => /^REPL\d+$/.test(frame.scriptName));
  if (last < 0) return;
  const outer = frames[last];
  const keep = outer.functionName || reporting.get(error) === 'microtask';
  // The hook belongs to the outer REPL. Its sites must be an array
  // in that realm even when the error came from the evaluation context.
  const result = Array.from(frames).slice(0, keep ? last + 1 : last);
  if ((outer.typeName === 'Immediate' && outer.methodName === '_onImmediate') ||
      (outer.typeName === 'Timeout' && outer.methodName === '_onTimeout')) {
    outer.methodName = null;
  }
  return result;
};
function reportedStack(error, origin) {
  reporting.set(error, origin);
  try { return String(error.stack || ''); }
  finally { reporting.delete(error); }
}

function report(server, error, source, asyncOrigin = false) {
  if (error && typeof error === 'object' && thrown in error) error = error[thrown];
  if (!server.underscoreErrAssigned) server.lastError = error;
  if (error?.code === 'ERR_INVALID_REPL_INPUT') {
    server.output.write('Uncaught:\n' + util.inspect(error, { colors: server.useColors }) + '\n');
    return;
  }
  let message;
  if (error && typeof error === 'object' && typeof error.message === 'string') {
    let detail = error.message;
    if (error.name === 'ReferenceError') detail = detail.replace(/^'([^']+)' is not defined$/, '$1 is not defined');
    if (error.name === 'SyntaxError') {
      const unexpected = detail.match(/^unexpected token in expression: '(.+)'$/);
      if (unexpected) detail = "Unexpected token '" + unexpected[1] + "'";
      const position = error.stack?.match(/REPL\d+:(\d+):(\d+)/);
      if (position && source) {
        const line = source.split('\n')[Number(position[1]) - 1];
        if (line) server.output.write(line + '\n' + ' '.repeat(Number(position[2]) - 1) + '^\n\n');
      }
    }
    message = (error.name || 'Error') + (detail ? ': ' + detail : '');
    if (error.name !== 'SyntaxError' && util.types.isNativeError(error)) {
      const frames = [];
      for (const line of reportedStack(error, asyncOrigin).split('\n')) {
        if (/^ +at <eval>/.test(line)) break;
        // Stack display may map the bootstrap frame back to the fs adapter.
        const method = /^ +at (?:Object\.)?([\w$]+) (\((?:node\.mbt:bootstrap|node:internal\/node\.mbt\/fs):\d+:\d+\))$/.exec(line);
        if (method && error.syscall && Object.hasOwn(R.builtins.fs, method[1])) {
          frames.push('    at Object.' + method[1] + ' ' + method[2]);
          continue;
        }
        if (/^ +at REPL\d+:\d+:\d+$/.test(line)) {
          const bare = server.replMode === strict ?
            line.replace(/(REPL\d+:)(\d+)/, (_, file, n) => file + (n - 1)) : line;
          frames.push(bare);
        } else if (/\(REPL\d+:\d+:\d+\)$/.test(line)) {
          frames.push(line.replace(/<anonymous> \((.+)\)$/, '$1'));
        }
      }
      if (frames.length) message += '\n' + frames.join('\n');
      // Node stores the cleaned REPL stack on _error too. An application
      // can throw a frozen error, in which case leave that object intact.
      if (Object.getOwnPropertyDescriptor(error, 'message')?.writable) error.message = detail;
      const stack = Object.getOwnPropertyDescriptor(error, 'stack');
      if (stack?.writable) error.stack = message;
      else if (stack?.configurable && stack.get && stack.set) {
        // Engine-generated stacks can be lazy accessors. Keep the cleaned
        // stack available to _error without invoking a user-defined setter.
        Object.defineProperty(error, 'stack', {
          configurable: true, enumerable: stack.enumerable, writable: true, value: message,
        });
      }
      if (Object.keys(error).length) message = util.inspect(error, { colors:server.useColors });
    }
  } else message = util.inspect(error, { colors:server.useColors });
  server.output.write('Uncaught ' + message + '\n');
}

function evaluateLine(server, line, done) {
  const state = server[stateKey];
  const source = core.pending(state.session) + line + '\n';
  let completed = false;
  function result(err, value) {
    if (completed) return;
    completed = true;
    if (value === domainHandled) return done();
    if (server.closed) {
      if (err && !(err instanceof Recoverable)) report(server, err, source);
      return done();
    }
    if (!err || err instanceof Recoverable || err.name === 'SyntaxError') {
      server.lines.push(...line.split('\n'));
    }
    if (err instanceof Recoverable) core.save(state.session, source);
    else {
      server.clearBufferedCommand();
      if (err) report(server, err, source);
      else if (arguments.length > 1 && !(server.ignoreUndefined && value === undefined)) {
        if (!server.underscoreAssigned) server.last = value;
        try { server.output.write(String(server.writer(value)) + '\n'); }
        catch (error) { report(server, error); }
      }
    }
    server.displayPrompt();
    done();
  }
  try {
    const evaluateInput = server.eval;
    const name = 'REPL' + (++evaluation);
    sessions.run(server, () => evaluateInput(source, server.context, name, result));
  } catch (err) {
    if (completed) throw err;
    result(err || { [thrown]:err });
  }
}

function processLine(server, line) {
  const state = server[stateKey];
  line ??= '';
  // A burst of lines after top-level await may already be buffered. Drain
  // synchronous results iteratively instead of nesting one call per line.
  while (!server.closed && !state.closing && core.submit(state.session, line)) {
    state.running = true;
    let synchronous = true, pending = false;
    function done() {
      state.running = false;
      pending = core.finish(state.session) && !state.closing;
      if (!pending) {
        if (state.endRequested) server.close();
      } else if (!synchronous) processLine(server, core.take(state.session));
    }
    dispatchLine(server, line, done);
    synchronous = false;
    if (!pending) break;
    line = core.take(state.session);
  }
}
function dispatchLine(server, line, done) {
  const trimmed = line.trim();
  const offset = core.commandEnd(trimmed);
  if (!offset) return evaluateLine(server, line, done);
  const command = server.commands[trimmed.slice(1, offset)];
  if (!command) {
    server.lines.push(line);
    server.output.write('Invalid REPL keyword\n');
    server.displayPrompt();
    return done();
  }
  let result;
  try { result = command.action.call(server, trimmed.slice(offset).trim()); }
  catch (err) { report(server, err); server.displayPrompt(); }
  if (result && typeof result.then === 'function') {
    result.then(done, err => { report(server, err); server.displayPrompt(); done(); });
  } else done();
}
function help(server) {
  const names = Object.keys(server.commands).sort();
  const width = Math.max(...names.map(x => x.length)) + 3;
  for (const name of names) {
    const text = server.commands[name].help;
    server.output.write('.' + (text ? name.padEnd(width) + text : name) + '\n');
  }
  server.output.write('\nPress Ctrl+C to abort current expression, Ctrl+D to exit the REPL\n');
  server.displayPrompt();
}
function setupCommands(server) {
  const define = (name, help, action) => server.defineCommand(name, { help, action });
  define('break', 'Sometimes you get stuck, this gets you out', function () {
    this.clearBufferedCommand();
    this.displayPrompt();
  });
  define('clear', 'Break, and also clear the local context', function () {
    this.clearBufferedCommand();
    if (!this.useGlobal) {
      this.output.write('Clearing context...\n');
      this.resetContext();
    }
    this.displayPrompt();
  });
  define('exit', 'Exit the REPL', function () { this.close(); });
  define('help', 'Print this help message', function () { help(this); });
  define('save', 'Save all evaluated commands in this REPL session to a file', function (file) {
    if (!file) this.output.write('The "file" argument must be specified\n');
    else {
      try {
        R.builtins.fs.writeFileSync(file, this.lines.join('\n'));
        this.output.write('Session saved to: ' + file + '\n');
      } catch { this.output.write('Failed to save: ' + file + '\n'); }
    }
    this.displayPrompt();
  });
  define('load', 'Load JS from a file into the REPL session', function (file) {
    let input;
    let failure;
    if (!file) failure = 'The "file" argument must be specified';
    else {
      try {
        const fs = R.builtins.fs;
        if (fs.statSync(file).isFile()) input = fs.readFileSync(file, 'utf8');
        else failure = 'Failed to load: ' + file + ' is not a valid file';
      } catch { failure = 'Failed to load: ' + file; }
    }
    if (failure) {
      this.output.write(failure + '\n');
      return this.displayPrompt();
    }
    this.clearBufferedCommand();
    if (this.terminal) this.output.write(input + '\n');
    return new Promise(done => evaluateLine(this, input.replace(/\r?\n$/, ''), done));
  });
  if (server.terminal) {
    define('editor', 'Enter editor mode', function () {
      this.editorMode = true;
      this.output.write('// Entering editor mode (Ctrl+D to finish, Ctrl+C to cancel)\n');
      base.setPrompt.call(this, '');
    });
  }
}

// Inspect data descriptors without invoking a getter or a Proxy trap.
// Missing global properties can be lexical declarations in the VM realm.
const unavailable = Symbol('repl.unavailable');
function property(target, name, root = false) {
  const kind = typeof name;
  if (name === unavailable || (name != null && (kind === 'object' || kind === 'function'))) return unavailable;
  for (let cursor = target; cursor != null; cursor = Object.getPrototypeOf(cursor)) {
    if (H.objectKind?.(cursor) === 'Proxy') return unavailable;
    const desc = Object.getOwnPropertyDescriptor(cursor, name);
    if (!desc) continue;
    if ('value' in desc) return desc.value;
    if (root && autoGlobals.has(desc.get)) {
      const builtin = Object.getOwnPropertyDescriptor(R.builtins, name);
      if (builtin && 'value' in builtin) return builtin.value;
    }
    return unavailable;
  }
  if (!root || !/^[a-zA-Z_$][\w$]*$/.test(name)) return unavailable;
  // Only a validated identifier reaches the engine. A completed member
  // expression or computed key is never submitted to the JS evaluator.
  const realm = target === globalThis ? undefined : target;
  try { return R.replEval(name, 'REPL', realm, false, false, false); }
  catch { return unavailable; }
}
function completionTarget(server, expression) {
  const program = core.completion(expression);
  const values = [];
  function scalar(value) {
    return value !== unavailable && (value == null || ['boolean','number','string'].includes(typeof value));
  }
  for (const op of program) {
    if (op[0] === '$') values.push(property(server.context, op.slice(1), true));
    else if (op[0] === "'") values.push(op.slice(1));
    else if (op[0] === '#') values.push(Number(op.slice(1)));
    else {
      const b = values.pop(), a = values.pop();
      if (op === '.') {
        if (a == null || a === unavailable) return unavailable;
        values.push(property(a,b));
      } else if (op === '?') {
        const condition = values.pop();
        if (condition === unavailable) return unavailable;
        values.push(condition ? a : b);
      } else {
        // Do not trigger Symbol.toPrimitive or toString on application objects.
        if (!scalar(a) || !scalar(b)) return unavailable;
        switch (op) {
          case '+': values.push(a+b); break;
          case '-': values.push(a-b); break;
          case '*': values.push(a*b); break;
          case '/': values.push(a/b); break;
          case '>': values.push(a>b); break;
          case '<': values.push(a<b); break;
          default: return unavailable;
        }
      }
    }
  }
  return values.length === 1 ? values[0] : unavailable;
}
function candidates(server, line) {
  const command = /^\s*\.([\w-]*)$/.exec(line);
  if (command) {
    const part = command[1];
    return [Object.keys(server.commands).filter(name => name.startsWith(part)).sort(), part];
  }
  const load = /(?:require|import)\s*\(\s*['"]([^'"]*)$/.exec(line);
  if (load) {
    const part = load[1];
    const names = R.builtins.module.builtinModules.map(name =>
      part.startsWith('node:') && !name.startsWith('node:') ? 'node:' + name : name);
    return [names.filter(name => name.startsWith(part)).sort(), part];
  }
  const part = line.trimStart().replace(/^(?:(?:const|var|let)\s+)?[\w$]+\s*=\s*/, '')
    .replace(/^new\s+([\w$]+(?:\.[\w$]+)*)(?:\(\))?\.$/, '$1.')
    .replace(/^(?:(?:typeof|delete|void|await|return)\s+|[!~+\-]\s*)+/, '');
  const prefix = /[\w$]*$/.exec(part)[0].toLowerCase();
  const baseName = part.slice(0, part.length - prefix.length);
  if (baseName && !baseName.endsWith('.')) return [[],part];
  const target = baseName ? completionTarget(server, baseName.replace(/\??\.$/,'')) : server.context;
  if (target == null || target === unavailable) return [[], part];
  const groups = [];
  const seen = new Set();
  for (let cursor = target; cursor != null; cursor = Object.getPrototypeOf(cursor)) {
    if (H.objectKind?.(cursor) === 'Proxy') break;
    const names = Object.getOwnPropertyNames(cursor);
    if (!baseName && cursor === target) {
      for (const entry of server.lines) {
        const match = /^\s*(?:let|const|var|class|function)\s+([\w$]+)/.exec(entry);
        if (match) names.push(match[1]);
      }
    }
    const group = [];
    for (const key of names) {
      if (seen.has(key) || !/^[a-zA-Z_$][\w$]*$/.test(key) || !key.toLowerCase().startsWith(prefix)) continue;
      seen.add(key);
      group.push(baseName + key);
    }
    if (group.length) groups.push(group.sort());
  }
  const results = [];
  for (const group of groups.reverse()) {
    if (results.length) results.push('');
    for (const key of group) results.push(key);
  }
  return [results,part];
}

function REPLServer(prompt, stream, customEval, useGlobal, ignoreUndefined, replMode) {
  if (!(this instanceof REPLServer)) return new REPLServer(...arguments);
  const opts = prompt && typeof prompt === 'object' ? prompt :
    { prompt, stream, eval:customEval, useGlobal, ignoreUndefined, replMode };
  if (opts.eval && opts.breakEvalOnSigint) {
    throw Object.assign(new TypeError('Cannot specify both "breakEvalOnSigint" and "eval" for REPL'),
      { code:'ERR_INVALID_REPL_EVAL_CONFIG' });
  }
  if (opts.breakEvalOnSigint) R.unsupported('repl.start({breakEvalOnSigint:true})');
  if (opts.eval != null && typeof opts.eval !== 'function') throw R.invalidArgType('eval', 'function', opts.eval);
  if (opts.writer != null && typeof opts.writer !== 'function') throw R.invalidArgType('writer', 'function', opts.writer);
  const input = opts.input ?? opts.stream?.stdin ?? opts.stream ?? process.stdin;
  const output = opts.output ?? opts.stream?.stdout ?? opts.stream ?? process.stdout;
  const state = { session:core.create(), custom:typeof opts.eval === 'function',
    completer:opts.completer, editorLines:[] };
  Object.defineProperty(this, stateKey, { value:state });
  this._initialPrompt = opts.prompt ?? '> ';
  this.useGlobal = !!opts.useGlobal;
  const terminal = opts.terminal === undefined ? !!output.isTTY : !!opts.terminal;
  this.useColors = opts.useColors === undefined ? terminal && R.shouldColorize(output) : !!opts.useColors;
  this.ignoreUndefined = !!opts.ignoreUndefined;
  this.allowBlockingCompletions = !!opts.allowBlockingCompletions;
  this.breakEvalOnSigint = false;
  this.replMode = opts.replMode ?? sloppy;
  this.writer = opts.writer ?? R.builtins.repl.writer;
  if (this.writer === writer) writer.options.colors = this.useColors;
  const self = this;
  this.eval = opts.eval ?? function (text, context, name, callback) {
    return evaluate(self, text, context, name, callback);
  };
  this.commands = Object.create(null);
  this.editorMode = false;
  this.lines = [];
  this.last = undefined;
  this.lastError = undefined;
  this.underscoreAssigned = false;
  this.underscoreErrAssigned = false;
  readline.Interface.call(this, {
    input, output, prompt:this._initialPrompt, terminal,
    completer:opts.completer != null && typeof opts.completer !== 'function'
      ? opts.completer : this.complete.bind(this),
    historySize:opts.historySize,
    removeHistoryDuplicates:opts.removeHistoryDuplicates, escapeCodeTimeout:opts.escapeCodeTimeout,
  });
  this.context = activateContext(this, this.createContext());
  setupCommands(this);
  // Only protect this session's evaluations, including their deferred jobs.
  // A host application embedding a REPL can still install its own listeners.
  function processNewListener(name) {
    if (name === 'uncaughtException' && sessions.getStore() === self) {
      throw Object.assign(new TypeError(
        'Listeners for \x60uncaughtException\x60 cannot be used in the REPL'),
        { code: 'ERR_INVALID_REPL_INPUT' });
    }
  }
  process.on('newListener', processNewListener);
  this.once('close', () => {
    process.removeListener('newListener', processNewListener);
    this.emit('exit');
  });
  this.on('line', line => {
    state.interrupted = false;
    processLine(this, line);
  });
  this.on('SIGINT', () => {
    if (state.interrupted && !this.line && !core.pending(state.session)) return this.close();
    state.interrupted = !this.line && !core.pending(state.session);
    this.clearBufferedCommand();
    this.clearLine();
    if (state.interrupted) this.output.write('(To exit, press Ctrl+C again or Ctrl+D or type .exit)\n');
    this.displayPrompt();
  });
  this.displayPrompt();
}
Object.setPrototypeOf(REPLServer.prototype, base);
Object.setPrototypeOf(REPLServer, readline.Interface);
Object.assign(REPLServer.prototype, {
  setupHistory(filePath, callback) {
    if (!this.terminal) return process.nextTick(() => callback?.(null, this));
    this.setupHistoryManager({
      filePath, history:this.history, size:this.historySize, onHistoryFileLoaded:callback,
    });
  },
  clearBufferedCommand() {
    core.save(this[stateKey].session, '');
    this[stateKey].editorLines.length = 0;
    this.editorMode = false;
  },
  _handleError(error) { report(this, error); this.displayPrompt(); },
  close() {
    const state = this[stateKey];
    if (this.closed || state.closing) return;
    if (state.running && !state.custom) { state.endRequested = true; return; }
    state.closing = true;
    process.nextTick(() => base.close.call(this));
  },
  createContext() { return contextFor(this); },
  resetContext() {
    this.clearBufferedCommand();
    this.lines = [];
    this.underscoreAssigned = this.underscoreErrAssigned = false;
    this.context = activateContext(this, this.createContext());
    this.emit('reset', this.context);
    return this.context;
  },
  displayPrompt(preserveCursor) {
    if (this.closed || this[stateKey].closing) return;
    base.setPrompt.call(this, core.pending(this[stateKey].session) ? '| ' : this._initialPrompt);
    this.prompt(preserveCursor);
  },
  setPrompt(value) {
    this._initialPrompt = value;
    base.setPrompt.call(this, value);
  },
  complete(line, callback) {
    if (typeof callback !== 'function') throw R.invalidArgType('callback', 'function', callback);
    const custom = this[stateKey].completer;
    if (custom?.length >= 2) return custom(line, callback);
    if (!custom && this.editorMode) return this.completeOnEditorMode(line, callback);
    let result;
    try { result = custom ? custom(line) : candidates(this, line); }
    catch (err) { return callback(err); }
    callback(null, result);
  },
  completeOnEditorMode(line, callback) {
    let result;
    try {
      const [matches, part] = candidates(this, line);
      result = [matches.length ? [core.editorPrefix(matches)] : [], part];
    } catch (err) { return callback(err); }
    callback(null, result);
  },
  defineCommand(name, cmd) {
    if (typeof cmd === 'function') cmd = { action:cmd };
    if (typeof cmd.action !== 'function') throw R.invalidArgType('cmd.action', 'function', cmd.action);
    this.commands[name] = cmd;
  },
  _ttyWrite(text, key) {
    if (this.editorMode) {
      const lines = this[stateKey].editorLines;
      if (key?.ctrl && key.name === 'd') {
        if (this.line) lines.push(this._addHistory());
        this.clearLine();
        this.editorMode = false;
        this.emit('line', lines.splice(0).join('\n'));
        return;
      }
      if (key?.name === 'enter' || key?.name === 'return') {
        const line = this._addHistory();
        lines.push(line);
        this.clearLine();
        // A pasted block already carries its own indentation.
        if (R.readlineSingleKey(key)) this._insertString(core.editorIndent(line));
        return;
      }
    }
    if (key?.ctrl && key.name === 'd' && this.cursor === 0 && !this.line) this.clearLine();
    return base._ttyWrite.call(this, text, key);
  },
});
function start(prompt, stream, customEval, useGlobal, ignoreUndefined, replMode) {
  return new REPLServer(prompt, stream, customEval, useGlobal, ignoreUndefined, replMode);
}
R.builtins.repl = { start, writer, REPLServer, REPL_MODE_SLOPPY:sloppy, REPL_MODE_STRICT:strict,
  Recoverable, isValidSyntax };
