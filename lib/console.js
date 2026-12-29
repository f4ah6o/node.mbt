// The console adapter holds JS stream references and util.inspect options.
// MoonBit lays out tables using visible cell widths, never UTF-16 lengths.
const { util } = R.builtins;
const core = R.consoleCore;
const state = Symbol('console.options');
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const invalid = (message, code) => Object.assign(new TypeError(message), { code });

function writable(value, key) {
  if (typeof value?.write !== 'function') {
    throw invalid('Console expects a writable stream instance for ' + key, 'ERR_CONSOLE_WRITABLE_STREAM');
  }
}
function optionsFor(receiver, stream) {
  const { colorMode, inspectOptions } = receiver[state];
  const options = util.types.isMap(inspectOptions) ? inspectOptions.get(stream) : inspectOptions;
  if (options?.colors !== undefined) return options;
  let colors = colorMode;
  if (colors === 'auto') {
    colors = !!stream.isTTY && (typeof stream.getColorDepth !== 'function' || stream.getColorDepth() > 1);
  }
  return { colors, ...options };
}
function ignore() {}
function pendingError(stream, name) {
  return error => {
    // On async write failure the error event follows the write callback.
    // Add one handler only if no application handler will receive it.
    if (!error) return;
    const destination = stream ?? process[name];
    if (destination.listenerCount?.('error') === 0) destination.once('error', ignore);
  };
}
function write(receiver, toError, text) {
  const stream = toError ? receiver._stderr : receiver._stdout;
  const line = core.indent(text, receiver[state].indent) + '\n';
  if (!receiver._ignoreErrors) {
    stream.write(line);
    return;
  }
  const temporary = stream.listenerCount?.('error') === 0 && typeof stream.once === 'function';
  if (temporary) stream.once('error', ignore);
  try {
    // Native synchronous stdio has no asynchronous completion or errors.
    if (!stream._writableState && (stream === process.stdout || stream === process.stderr)) stream.write(line);
    else stream.write(line, toError ? receiver._stderrErrorHandler : receiver._stdoutErrorHandler);
  } catch (error) {
    if (error?.name === 'RangeError' && /call stack|stack overflow/i.test(error.message)) throw error;
    if (error?.name === 'InternalError' && /stack overflow/i.test(error.message)) throw error;
  } finally {
    if (temporary) stream.removeListener('error', ignore);
  }
}
function output(receiver, name, args, errors = false) {
  const diagnostics = R.builtins.diagnostics_channel;
  const key = 'console.' + name;
  if (diagnostics?.hasSubscribers?.(key)) diagnostics.channel(key).publish(args);
  const opts = optionsFor(receiver, errors ? receiver._stderr : receiver._stdout);
  write(receiver, errors, Reflect.apply(util.formatWithOptions, util, [opts].concat(args)));
}

// Only the default console can defer acquiring the process streams.
// Constructing it must not initialize either side of stdio.
const processStreams = Object.create(null);
function processStream(name) {
  let destination;
  return {
    get() { return destination ||= process[name]; },
    set(value) { destination = value; },
    configurable: true,
  };
}

function Console(options, ...legacy) {
  if (!new.target) return new Console(options, ...legacy);
  if (!options || typeof options.write === 'function') {
    options = { stdout:options, stderr:legacy[0], ignoreErrors:legacy[1] };
  }
  const {
    stdout, stderr = stdout, ignoreErrors = true, colorMode = 'auto',
    inspectOptions, groupIndentation = 2,
  } = options;
  const lazy = options === processStreams;
  if (!lazy) {
    writable(stdout, 'stdout');
    writable(stderr, 'stderr');
  }
  if (colorMode !== 'auto' && typeof colorMode !== 'boolean') {
    throw invalid("The argument 'colorMode' must be one of: 'auto', true, false. Received " +
                  util.inspect(colorMode), 'ERR_INVALID_ARG_VALUE');
  }
  if (inspectOptions !== undefined) {
    if (!inspectOptions || typeof inspectOptions !== 'object' || Array.isArray(inspectOptions)) {
      throw R.invalidArgType('options.inspectOptions', 'object', inspectOptions);
    }
    if (inspectOptions.colors !== undefined && options.colorMode !== undefined) {
      throw invalid('Option "options.inspectOptions.color" cannot be used in combination with option "colorMode"',
                    'ERR_INCOMPATIBLE_OPTION_PAIR');
    }
  }
  if (typeof groupIndentation !== 'number') throw R.invalidArgType('groupIndentation', 'number', groupIndentation);
  if (!Number.isInteger(groupIndentation) || groupIndentation < 0 || groupIndentation > 1000) {
    const range = Number.isInteger(groupIndentation) ? '>= 0 && <= 1000' : 'an integer';
    throw Object.assign(new RangeError('The value of "groupIndentation" is out of range. It must be ' +
      range + '. Received ' + groupIndentation), { code:'ERR_OUT_OF_RANGE' });
  }
  for (const method of Object.keys(methods)) {
    const bound = this[method].bind(this);
    Object.defineProperty(bound, 'name', { value:method, configurable:true });
    this[method] = bound;
  }
  const hidden = value => ({ value, writable:true, configurable:true });
  Object.defineProperties(this, {
    _stdout:lazy ? processStream('stdout') : hidden(stdout),
    _stderr:lazy ? processStream('stderr') : hidden(stderr),
    _stdoutErrorHandler:hidden(pendingError(stdout, 'stdout')),
    _stderrErrorHandler:hidden(pendingError(stderr, 'stderr')),
    _ignoreErrors:hidden(ignoreErrors), _times:hidden(new Map()),
    [state]:hidden({ colorMode, inspectOptions, groupIndentation, indent:'', counts:new Map() }),
  });
}
function elapsed(ms) {
  if (ms < 1000) return Number(ms.toFixed(3)) + 'ms';
  if (ms < 60000) return (ms / 1000).toFixed(3) + 's';
  const total = Math.round(ms);
  const hours = Math.floor(total / 3600000);
  const minutes = Math.floor(total / 60000) % 60;
  const pad = n => String(n).padStart(2, '0');
  const seconds = pad(Math.floor(total / 1000) % 60) + '.' + String(total % 1000).padStart(3, '0');
  return hours ? hours + ':' + pad(minutes) + ':' + seconds + ' (h:mm:ss.mmm)' :
    minutes + ':' + seconds + ' (m:ss.mmm)';
}
function logTimer(receiver, label, operation, rest) {
  label = '' + label;
  const start = receiver._times.get(label);
  if (start === undefined) {
    process.emitWarning("No such label '" + label + "' for console." + operation + '()');
    return;
  }
  const duration = elapsed(H.now() - start);
  R.traceConsole?.('time', label, operation === 'timeEnd' ? 'e' : 'n');
  receiver.log('%s: %s', label, duration, ...rest);
  if (operation === 'timeEnd') receiver._times.delete(label);
}

function tabulate(receiver, data, properties) {
  const options = optionsFor(receiver, receiver._stdout);
  function inspect(value) {
    const small = !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length <= 2;
    return util.inspect(value, {
      depth:small ? 0 : -1, maxArrayLength:3, breakLength:Infinity, ...options,
    });
  }
  const { isMap, isSet, isMapIterator, isSetIterator } = util.types;
  const rows = [];
  if (isMap(data) || isSet(data) || isMapIterator(data) || isSetIterator(data)) {
    let entries, pairs;
    if (isMap(data) || isSet(data)) {
      pairs = isMap(data);
      entries = pairs ? Map.prototype.entries.call(data) : Set.prototype.values.call(data);
    } else {
      if (!H.previewEntries) R.unsupported('console.table(iterator)');
      [entries, pairs] = H.previewEntries(data);
    }
    rows.push(pairs ? ['(iteration index)', 'Key', 'Values'] : ['(iteration index)', 'Values']);
    let i = 0;
    for (const value of entries) {
      rows.push(pairs ? [String(i++), inspect(value[0]), inspect(value[1])] : [String(i++), inspect(value)]);
    }
  } else {
    const columns = Object.create(null);
    const items = [];
    let primitives = false;
    for (const index of Object.keys(data)) {
      const value = data[index];
      const object = value !== null && (typeof value === 'object' || typeof value === 'function');
      const row = Object.create(null);
      const item = { index, row, primitive:'' };
      items.push(item);
      if (!properties && !object) {
        primitives = true;
        item.primitive = inspect(value);
        continue;
      }
      for (const key of properties || Object.keys(value)) {
        columns[key] = true;
        if (object && own(value, key)) row[key] = inspect(value[key]);
      }
    }
    const keys = Object.keys(columns);
    rows.push(['(index)', ...keys]);
    if (primitives) rows[0].push('Values');
    for (const { index, row, primitive } of items) {
      const cells = [index, ...keys.map(key => row[key] ?? '')];
      if (primitives) cells.push(primitive);
      rows.push(cells);
    }
  }
  receiver.log(core.table(rows, cell =>
    R.readlineCore.position(util.stripVTControlCharacters(cell), 0, 8)[0]));
}

const methods = {
  log(...args) { output(this, 'log', args); },
  info(...args) { output(this, 'info', args); },
  debug(...args) { output(this, 'debug', args); },
  warn(...args) { output(this, 'warn', args, true); },
  error(...args) { output(this, 'error', args, true); },
  dir(value, options) {
    write(this, false, util.inspect(value, {
      customInspect:false, ...optionsFor(this, this._stdout), ...options,
    }));
  },
  time(label = 'default') {
    label = '' + label;
    if (this._times.has(label)) {
      process.emitWarning("Label '" + label + "' already exists for console.time()");
    } else {
      this._times.set(label, H.now());
      R.traceConsole?.('time', label, 'b');
    }
  },
  timeEnd(label = 'default') { logTimer(this, label, 'timeEnd', []); },
  timeLog(label = 'default', ...args) { logTimer(this, label, 'timeLog', args); },
  trace(...args) {
    const detail = util.formatWithOptions(optionsFor(this, this._stderr), ...args);
    const stack = String(new Error().stack || '').split('\n').filter(line =>
      /^\s*at /.test(line) && !line.includes('node.mbt:bootstrap') && !line.includes('node:internal/node.mbt/')).join('\n');
    this.error('Trace' + (detail ? ': ' + detail : '') + (stack ? '\n' + stack : ''));
  },
  assert(condition, ...args) {
    if (condition) return;
    if (typeof args[0] === 'string') args[0] = 'Assertion failed: ' + args[0];
    else args.unshift('Assertion failed');
    this.warn(...args);
  },
  clear() {
    if (this._stdout.isTTY && process.env.TERM !== 'dumb') {
      this._stdout.write('\x1b[1;1H');
      this._stdout.write('\x1b[0J');
    }
  },
  count(label = 'default') {
    label = '' + label;
    const counts = this[state].counts;
    const n = (counts.get(label) ?? 0) + 1;
    counts.set(label, n);
    R.traceConsole?.('count', label, 'n', n);
    this.log(label + ': ' + n);
  },
  countReset(label = 'default') {
    label = '' + label;
    if (this[state].counts.has(label)) {
      this[state].counts.set(label, 0);
      R.traceConsole?.('count', label, 'n', 0);
    } else process.emitWarning("Count for '" + label + "' does not exist");
  },
  group(...args) {
    if (args.length) this.log(...args);
    this[state].indent += ' '.repeat(this[state].groupIndentation);
  },
  groupEnd() {
    this[state].indent = this[state].indent.slice(this[state].groupIndentation);
  },
  table(data, properties) {
    if (properties !== undefined && !Array.isArray(properties)) {
      throw R.invalidArgType('properties', 'Array', properties);
    }
    if (data === null || typeof data !== 'object') return this.log(data);
    tabulate(this, data, properties);
  },
};
methods.dirxml = methods.log;
methods.groupCollapsed = methods.group;
Object.assign(Console.prototype, methods);
Object.defineProperty(Console.prototype, Symbol.toStringTag, { value:'console', configurable:true });
const defaultConsole = new Console(processStreams);
defaultConsole.Console = Console;
globalThis.console = R.builtins.console = defaultConsole;
