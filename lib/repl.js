// QuickJS evaluates scripts in persistent VM realms. The MoonBit session
// tracks unfinished input and serializes lines crossing an await boundary.
const { readline, vm, util, path } = R.builtins;
const core = R.replCore;
const sloppy = Symbol('repl-sloppy');
const strict = Symbol('repl-strict');
const stateKey = Symbol('repl.session');
const thrown = Symbol('repl.thrown');
const base = readline.Interface.prototype;
let evaluation = 0;
class Recoverable extends SyntaxError {
  constructor(err) { super(); this.err = err; }
}
function writer(value) {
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
  try {
    value = R.replEval(program.code, name, realm, false, program.asynchronous, mode);
  } catch (err) {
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
    Object.defineProperty(context, name, {
      configurable:true,
      get() { const value = load(name); setValue(context, name, value); return value; },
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

function report(server, error, source) {
  if (error && typeof error === 'object' && thrown in error) error = error[thrown];
  if (!server.underscoreErrAssigned) server.lastError = error;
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
  } else message = util.inspect(error);
  server.output.write('Uncaught ' + message + '\n');
}

function evaluateLine(server, line, done) {
  const state = server[stateKey];
  const source = core.pending(state.session) + line + '\n';
  let completed = false;
  function result(err, value) {
    if (completed) return;
    completed = true;
    if (server.closed) return done();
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
    evaluateInput(source, server.context, 'REPL' + (++evaluation), result);
  } catch (err) {
    if (completed) throw err;
    result(err || { [thrown]:err });
  }
}

function processLine(server, line) {
  const state = server[stateKey];
  if (server.closed || state.closing || !core.submit(state.session, line)) return;
  state.running = true;
  function done() {
    state.running = false;
    if (core.finish(state.session) && !state.closing) {
      const next = core.take(state.session);
      processLine(server, next);
    } else if (state.endRequested) server.close();
  }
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
    if (!file) this.output.write('The "file" argument must be specified\n');
    else {
      try { input = R.builtins.fs.readFileSync(file, 'utf8'); }
      catch { this.output.write('Failed to load: ' + file + '\n'); }
    }
    if (input === undefined) return this.displayPrompt();
    this.clearBufferedCommand();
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

function namesOf(target) {
  const names = new Set();
  for (let cursor = target; cursor != null; cursor = Object.getPrototypeOf(cursor)) {
    if (H.objectKind?.(cursor) === 'Proxy') break;
    for (const key of Object.getOwnPropertyNames(cursor)) names.add(key);
  }
  return names;
}
function property(target, name) {
  // Completion must never invoke an application getter.
  for (let cursor = target; cursor != null; cursor = Object.getPrototypeOf(cursor)) {
    if (H.objectKind?.(cursor) === 'Proxy') break;
    const desc = Object.getOwnPropertyDescriptor(cursor, name);
    if (desc) return desc.value;
  }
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
  const part = /[\w$.]*$/.exec(line)[0];
  const chain = part.split('.');
  const prefix = chain.pop();
  const baseName = chain.length ? chain.join('.') + '.' : '';
  let target = server.context;
  for (const key of chain) {
    const value = property(target, key);
    target = target === server.context && value === undefined ? R.builtins[key] : value;
    if (target == null) return [[], part];
  }
  const names = namesOf(target);
  if (!baseName) {
    for (const entry of server.lines) {
      const match = /^\s*(?:let|const|var|class|function)\s+([\w$]+)/.exec(entry);
      if (match) names.add(match[1]);
    }
  }
  return [[...names].filter(k => /^[a-zA-Z_$][\w$]*$/.test(k) && k.startsWith(prefix))
    .sort().map(k => baseName + k), part];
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
  const state = { session:core.create(), custom:typeof opts.eval === 'function', editorLines:[] };
  Object.defineProperty(this, stateKey, { value:state });
  this._initialPrompt = opts.prompt ?? '> ';
  this.useGlobal = !!opts.useGlobal;
  this.useColors = opts.useColors ?? !!output.isTTY;
  this.ignoreUndefined = !!opts.ignoreUndefined;
  this.allowBlockingCompletions = !!opts.allowBlockingCompletions;
  this.breakEvalOnSigint = false;
  this.replMode = opts.replMode ?? sloppy;
  this.writer = opts.writer ?? R.builtins.repl.writer;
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
    input, output, prompt:this._initialPrompt, terminal:opts.terminal ?? !!output.isTTY,
    completer:opts.completer ?? this.complete.bind(this), historySize:opts.historySize,
    removeHistoryDuplicates:opts.removeHistoryDuplicates, escapeCodeTimeout:opts.escapeCodeTimeout,
  });
  this.context = activateContext(this, this.createContext());
  setupCommands(this);
  this.once('close', () => this.emit('exit'));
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
    let result;
    try { result = candidates(this, line); }
    catch (err) { return callback(err); }
    callback(null, result);
  },
  completeOnEditorMode(line, callback) { return this.complete(line, callback); },
  defineCommand(name, cmd) {
    if (typeof cmd === 'function') cmd = { action:cmd };
    if (typeof cmd.action !== 'function') throw R.invalidArgType('cmd.action', 'function', cmd.action);
    this.commands[name] = cmd;
  },
  _ttyWrite(text, key) {
    if (this.editorMode) {
      const lines = this[stateKey].editorLines;
      if (key?.ctrl && key.name === 'd') {
        if (this.line) lines.push(this.line);
        this.clearLine();
        this.editorMode = false;
        this.emit('line', lines.splice(0).join('\n'));
        return;
      }
      if (key?.name === 'enter' || key?.name === 'return') {
        lines.push(this.line);
        return this.clearLine();
      }
    }
    return base._ttyWrite.call(this, text, key);
  },
});
function start(prompt, stream, customEval, useGlobal, ignoreUndefined, replMode) {
  return new REPLServer(prompt, stream, customEval, useGlobal, ignoreUndefined, replMode);
}
R.builtins.repl = { start, writer, REPLServer, REPL_MODE_SLOPPY:sloppy, REPL_MODE_STRICT:strict,
  Recoverable, isValidSyntax };
