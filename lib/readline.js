// Text and cursor state stay in the shared MoonBit parser. Only the owning JS
// realm sees the stream, callbacks, prompt signal and terminal key objects.
const core = R.readlineCore;
const EventEmitter = R.builtins.events;
const { StringDecoder } = R.builtins.string_decoder;
const csi = '\x1b[';
const inputState = new WeakMap();
const keyState = new WeakMap();
const singleKeys = new WeakSet();
R.readlineSingleKey = key => singleKeys.has(key);
const defaultEscapeCodeTimeout = 500;
const now = () => H.now ? H.now() : Date.now();
const coded = (code, message, Kind = Error) => R.codedError(new Kind(message), code);
const invalid = name => coded('ERR_INVALID_ARG_TYPE', 'Invalid argument: ' + name, TypeError);
function integer(value, name, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number') throw R.invalidArgType(name, 'number', value);
  if (Number.isInteger(value) && value >= min && value <= max) return;
  const limit = Number.isInteger(value) ? '>= ' + min + ' && <= ' + max : 'an integer';
  throw coded('ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. It must be ' +
    limit + '. Received ' + value, RangeError);
}
function invalidValue(name, value) {
  const text = R.builtins.util.inspect(value);
  return coded('ERR_INVALID_ARG_VALUE', "The argument '" + name + "' is invalid. Received " +
    (text.length > 128 ? text.slice(0,128) + '...' : text), TypeError);
}
function checkOpen(rl) {
  if (rl.closed) throw coded('ERR_USE_AFTER_CLOSE', 'readline was closed');
}
function checkSignal(signal) {
  if (typeof signal !== 'object' || !('aborted' in signal)) {
    throw coded('ERR_INVALID_ARG_TYPE', 'The "options.signal" property must be an instance of AbortSignal. Received ' +
      R.received(signal), TypeError);
  }
}
function abortError(signal, message = 'The operation was aborted') {
  const err = coded('ABORT_ERR', message);
  err.name = 'AbortError';
  if (signal) Object.defineProperty(err, 'cause', { value: signal.reason, configurable:true, writable:true });
  return err;
}
function checkCallback(callback) {
  if (callback !== undefined && typeof callback !== 'function') {
    throw R.invalidArgType('callback', 'function', callback);
  }
}
function writeControl(stream, data, callback) {
  if (stream == null || data == null) {
    if (callback) process.nextTick(callback, null);
    return true;
  }
  return stream.write(data, callback);
}
function positionCode(x,y) {
  return typeof y === 'number' ? csi + (y + 1) + ';' + (x + 1) + 'H' : csi + (x + 1) + 'G';
}
function movement(dx,dy) {
  let text = '';
  if (dx < 0) text += csi + (-dx) + 'D';
  else if (dx > 0) text += csi + dx + 'C';
  if (dy < 0) text += csi + (-dy) + 'A';
  else if (dy > 0) text += csi + dy + 'B';
  return text;
}
function lineCode(dir) { return csi + (dir < 0 ? 1 : dir > 0 ? 0 : 2) + 'K'; }
function cursorTo(stream, x, y, callback) {
  checkCallback(callback);
  if (typeof y === 'function') { callback = y; y = undefined; }
  if (Number.isNaN(x)) throw invalidValue('x', x);
  if (Number.isNaN(y)) throw invalidValue('y', y);
  if (stream == null || typeof x !== 'number' && typeof y !== 'number') {
    return writeControl(stream, null, callback);
  }
  if (typeof x !== 'number') {
    throw coded('ERR_INVALID_CURSOR_POS', 'Cannot set cursor row without setting its column', TypeError);
  }
  return writeControl(stream, positionCode(x,y), callback);
}
function moveCursor(stream, dx, dy, callback) {
  checkCallback(callback);
  return writeControl(stream, stream != null && (dx || dy) ? movement(dx,dy) : null, callback);
}
function clearLine(stream, dir, callback) {
  checkCallback(callback);
  return writeControl(stream, stream != null ? lineCode(dir) : null, callback);
}
function clearScreenDown(stream, callback) {
  checkCallback(callback);
  return writeControl(stream, csi+'0J', callback);
}

class Readline {
  #stream;
  #autoCommit;
  #pending = [];
  constructor(stream, options = undefined) {
    if (!R.builtins.stream.isWritable(stream)) {
      throw coded('ERR_INVALID_ARG_TYPE', 'The "stream" argument must be an instance of Writable. Received ' +
        R.received(stream), TypeError);
    }
    const auto = options?.autoCommit;
    if (auto != null && typeof auto !== 'boolean') throw R.invalidArgType('options.autoCommit', 'boolean', auto);
    this.#stream = stream;
    this.#autoCommit = !!auto;
  }
  #append(text) {
    if (this.#autoCommit) process.nextTick(() => this.#stream.write(text));
    else this.#pending.push(text);
    return this;
  }
  cursorTo(x, y = undefined) {
    integer(x, 'x');
    if (y != null) integer(y, 'y');
    return this.#append(positionCode(x,y));
  }
  moveCursor(dx,dy) {
    if (!dx && !dy) return this;
    integer(dx, 'dx');
    integer(dy, 'dy');
    return this.#append(movement(dx,dy));
  }
  clearLine(dir) {
    integer(dir, 'dir', -1, 1);
    return this.#append(lineCode(dir));
  }
  clearScreenDown() { return this.#append(csi+'0J'); }
  commit() {
    return new Promise(resolve => {
      this.#stream.write(this.#pending.join(''), resolve);
      this.#pending = [];
    });
  }
  rollback() { this.#pending.length = 0; return this; }
}

function CSI(strings, ...values) {
  let code = csi;
  for (let index = 0; index < strings.length; index++) {
    code += strings[index];
    if (index < values.length) code += values[index];
  }
  return code;
}
Object.assign(CSI, {
  kEscape: '\x1b', kClearToLineBeginning: lineCode(-1), kClearToLineEnd: lineCode(1),
  kClearLine: lineCode(0), kClearScreenDown: csi + '0J',
});
function commonPrefix(words) {
  if (!words.length) return '';
  let prefix = words[0];
  for (let i = 1; i < words.length && prefix; i++) {
    const word = words[i];
    let match = 0;
    while (match < prefix.length && prefix[match] === word[match]) match++;
    prefix = prefix.slice(0, match);
  }
  return prefix;
}
function emitKey(stream, sequence, single) {
  const key = core.keyInfo(sequence);
  if (single) singleKeys.add(key);
  stream.emit('keypress', sequence.startsWith('\x1b') ? undefined : sequence, key);
}
function* emitKeys(stream) {
  let pending = '';
  while (true) {
    const ch = yield;
    if (ch) pending += ch;
    while (pending) {
      const end = ch ? core.keyEnd(pending, 0) : pending.length;
      if (end < 0) break;
      emitKey(stream, pending.slice(0, end), false);
      pending = pending.slice(end);
    }
  }
}
R.readlineUtils = {
  charLengthAt(text, index) { return text.codePointAt(index) > 0xffff ? 2 : 1; },
  charLengthLeft(text, index) {
    if (index <= 0) return 0;
    return text.codePointAt(index - 1) > 0xffff || (index > 1 && text.codePointAt(index - 2) > 0xffff) ? 2 : 1;
  },
  commonPrefix, emitKeys,
  reverseString(line, from = '\r', to = '\r') { return line.split(from).reverse().join(to); },
  kSubstringSearch: Symbol('kSubstringSearch'), CSI,
};

function emitKeypressEvents(stream, iface) {
  if (keyState.has(stream)) return;
  const state = { decoder:new StringDecoder('utf8'), pending:'', timer:null };
  keyState.set(stream,state);
  function data(chunk) {
    clearTimeout(state.timer);
    const text = state.pending + state.decoder.write(chunk);
    state.pending = '';
    let start = 0;
    while (start < text.length) {
      const end = core.keyEnd(text, start);
      if (end < 0) {
        state.pending = text.slice(start);
        state.timer = setTimeout(() => {
          const partial = state.pending;
          state.pending = '';
          if (partial) emitKey(stream, partial, false);
        }, iface?.escapeCodeTimeout ?? defaultEscapeCodeTimeout);
        state.timer.unref?.();
        break;
      }
      if (iface) iface.isCompletionEnabled = end === text.length;
      emitKey(stream, text.slice(start,end), start === 0 && end === text.length);
      start = end;
    }
  }
  function start(name) {
    if (name !== 'keypress') return;
    stream.removeListener('newListener', start);
    stream.on('data',data);
  }
  if (stream.listenerCount('keypress')) start('keypress');
  else stream.on('newListener',start);
}

function checkHistory(history, size) {
  if (history !== undefined && !Array.isArray(history)) {
    throw coded('ERR_INVALID_ARG_TYPE', 'The "history" argument must be an instance of Array. Received ' +
      R.received(history), TypeError);
  }
  if (size === undefined) return;
  if (typeof size !== 'number') throw R.invalidArgType('size', 'number', size);
  if (!(size >= 0)) {
    throw coded('ERR_OUT_OF_RANGE', 'The value of "size" is out of range. It must be >= 0. Received ' +
      size, RangeError);
  }
}

const flushing = Symbol('history.flushing');
class ReplHistory {
  #owner;
  #size;
  #history;
  #index = -1;
  #deduplicate;
  #filePath;
  constructor(owner, options) {
    this.#owner = owner;
    this.#size = options.size ?? 30;
    this.#history = options.history ?? [];
    this.#deduplicate = !!options.removeHistoryDuplicates;
    this.#filePath = options.filePath;
    this[flushing] = false;
  }
  initialize(callback) {
    if (this.#filePath) persistHistory(this.#owner, this.#filePath, callback);
    else if (typeof callback === 'function') process.nextTick(callback, null, this.#owner);
  }
  addHistory(continuation, replace) {
    const rl = this.#owner;
    const history = this.#history;
    if (!rl.line.trim() || !this.#size) return rl.line;
    const line = core.historyRecord(rl.line);
    if (continuation || replace) history.shift();
    if (history[0] !== line) {
      if (this.#deduplicate) {
        const duplicate = history.indexOf(line);
        if (duplicate !== -1) history.splice(duplicate, 1);
      }
      history.unshift(line);
      if (history.length > this.#size) history.pop();
    }
    this.#index = -1;
    rl.emit('history', history);
    return continuation ? rl.line.replaceAll('\n', '\r') : line;
  }
  canNavigateToNext() { return this.#index > -1 && this.#history.length > 0; }
  navigateToNext(prefix) {
    if (!this.canNavigateToNext()) return null;
    return this.#navigate(-1, prefix ?? '');
  }
  canNavigateToPrevious() {
    return this.#history.length > 0 && this.#index !== this.#history.length;
  }
  navigateToPrevious(prefix = '') {
    if (!this.canNavigateToPrevious()) return null;
    return this.#navigate(1, prefix);
  }
  #navigate(direction, prefix) {
    this.#index = core.historyMove(this.#history, this.#index, direction, prefix || '', this.#owner.line);
    const item = this.#history[this.#index];
    return item === undefined ? prefix : core.historyLine(item);
  }
  get size() { return this.#size; }
  get isFlushing() { return this[flushing]; }
  get history() { return this.#history; }
  set history(value) { this.#history = value; }
  get index() { return this.#index; }
  set index(value) { this.#index = value; }
  closeHandle() {
    if (this.#owner.historyManager === this) inputState.get(this.#owner).stopHistory?.();
  }
}
function persistHistory(rl, filePath, callback) {
  const fs = R.builtins['fs/promises'];
  if (!fs) return R.unsupported('readline.setupHistoryManager(filePath)');
  const state = inputState.get(rl);
  const manager = rl.historyManager;
  let file, timer, stopped = false, tail = Promise.resolve(), writes = 0;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    // Serialize snapshots. A line arriving during a pending write must
    // survive until the next flush, including one requested by close().
    const text = manager.history.join('\n');
    manager[flushing] = true;
    writes++;
    tail = tail.then(async () => {
      try {
        await file.truncate(0);
        if (text) await file.writeFile(text);
      } finally {
        writes--;
        manager[flushing] = !!writes || !!timer;
      }
      rl.emit('flushHistory');
    });
    return tail;
  }
  function changed() {
    manager[flushing] = true;
    clearTimeout(timer);
    timer = setTimeout(() => flush().catch(failed), 15);
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    state.stopHistory = null;
    rl.removeListener('line', changed);
    if (timer) flush();
    tail.catch(failed).then(() => file?.close()).catch(failed);
  }
  function failed() {
    if (!rl.closed && !stopped) {
      rl._writeToOutput('\nError: Could not open history file.\nREPL session history will not be persisted.\n');
      rl._refreshLine();
    }
    stop();
  }
  async function load() {
    file = await fs.open(filePath, 'a+', 0o600);
    if (stopped) return file.close();
    const contents = await file.readFile('utf8');
    if (stopped) return;
    // An input that ignores pause() can already have added new entries.
    const size = Math.min(0x7fffffff, Math.floor(rl.historySize));
    if (rl.history.length > size) rl.history.length = size;
    for (const line of core.historyFile(contents, size - rl.history.length)) rl.history.push(line);
    rl.on('line', changed);
    await flush();
  }
  state.stopHistory = stop;
  rl.pause();
  load().catch(failed).then(() => {
    if (rl.closed || (state.stopHistory && state.stopHistory !== stop)) return;
    rl.resume();
    if (typeof callback === 'function') callback(null, rl);
  });
}

function rememberEdit(rl) {
  core.saveEdit(inputState.get(rl).edits, rl.line, rl.cursor);
}

function init(rl, input, output, completer, terminal) {
  EventEmitter.call(rl);
  const opts = input?.input ? input : {input,output,completer,terminal};
  if (!opts.input || typeof opts.input.on !== 'function') throw invalid('input');
  if (opts.tabSize !== undefined) integer(opts.tabSize, 'tabSize', 1, 0xffffffff);
  if (opts.escapeCodeTimeout !== undefined && !Number.isFinite(opts.escapeCodeTimeout)) {
    throw coded('ERR_INVALID_ARG_VALUE', "The property 'input.escapeCodeTimeout' is invalid. Received " +
      defaultEscapeCodeTimeout, TypeError);
  }
  if (opts.signal) checkSignal(opts.signal);
  checkHistory(opts.history, opts.historySize);
  if (opts.completer !== undefined && typeof opts.completer !== 'function') {
    throw invalidValue('completer', opts.completer);
  }
  const source = rl.input = opts.input;
  rl.output = opts.output;
  rl.terminal = opts.terminal === undefined ? !!opts.output?.isTTY : !!opts.terminal;
  rl.crlfDelay = Math.max(100,opts.crlfDelay ?? 100);
  rl.escapeCodeTimeout = opts.escapeCodeTimeout ?? defaultEscapeCodeTimeout;
  rl.historyManager = new ReplHistory(rl, {
    history:opts.history, size:opts.historySize, removeHistoryDuplicates:opts.removeHistoryDuplicates,
  });
  const properties = {};
  for (const [key, field] of [['history','history'], ['historyIndex','index'],
                             ['historySize','size'], ['isFlushing','isFlushing']]) {
    const descriptor = { configurable:true, enumerable:true, get() { return this.historyManager[field]; } };
    if (field === 'history' || field === 'index') {
      descriptor.set = function (value) { this.historyManager[field] = value; };
    }
    properties[key] = descriptor;
  }
  Object.defineProperties(rl, properties);
  rl.tabSize = opts.tabSize ?? 8;
  rl.completer = opts.completer;
  rl.isCompletionEnabled = true;
  rl.line = '';
  rl._prompt = opts.prompt ?? '> ';
  rl._decoder = new StringDecoder('utf8');
  rl[R.readlineUtils.kSubstringSearch] = null;
  const state = { parser:core.create(), question:null, rows:0 };
  inputState.set(rl,state);
  function fail(err) { rl.emit('error',err); }
  function data(chunk) { rl._normalWrite(chunk); }
  function keypress(text,key) { rl._ttyWrite(text,key); }
  function end() {
    if (rl.closed) return;
    if (rl.terminal) {
      if (rl.line) rl._onLine(rl.line);
    } else {
      const line = core.finish(state.parser) + rl._decoder.end();
      if (line) rl._onLine(line);
    }
    rl.close();
  }
  source.on('error',fail);
  source.on('end',end);
  if (rl.terminal) {
    rl.cursor = 0;
    state.ring = core.killRing();
    state.edits = core.editHistory();
    emitKeypressEvents(source,rl);
    source.on('keypress',keypress);
    source.setRawMode?.(true);
  } else source.on('data',data);
  if (opts.signal) {
    const onAborted = () => rl.close();
    if (opts.signal.aborted) process.nextTick(onAborted);
    else state.abort = EventEmitter.addAbortListener(opts.signal,onAborted);
  }
  state.detach = () => {
    state.stopHistory?.();
    source.removeListener('error',fail);
    source.removeListener('end',end);
    source.removeListener('data',data);
    source.removeListener('keypress',keypress);
    state.abort?.[Symbol.dispose]();
    state.question?.abort?.[Symbol.dispose]();
  };
  source.resume();
}

// FileHandle.readLines uses the common parser and iterator directly. Only
// the public readline variants add their callback or promise question API.
const BaseInterface = function Interface(input, output, completer, terminal) {
  init(this, input, output, completer, terminal);
};
R.ReadlineInterface = BaseInterface;
Object.setPrototypeOf(BaseInterface.prototype, EventEmitter.prototype);
Object.setPrototypeOf(BaseInterface, EventEmitter);
Object.defineProperties(BaseInterface.prototype, {
  _line_buffer: {get() { return core.pending(inputState.get(this).parser); }},
  columns: {get() { return this.output?.columns || Infinity; }},
});
Object.assign(BaseInterface.prototype, {
  _normalWrite(chunk) {
    if (chunk === undefined) return;
    const text = this._decoder.write(chunk);
    const lines = core.feed(inputState.get(this).parser, text, now(), this.crlfDelay);
    for (const line of lines) this._onLine(line);
  },
  _onLine(line) {
    const state = inputState.get(this);
    const question = state.question;
    if (question) {
      state.question = null;
      this._prompt = question.previous;
      question.abort?.[Symbol.dispose]();
      const callback = question.callback;
      callback(line);
    } else this.emit('line',line);
  },
  _writeToOutput(value) { if (this.output) this.output.write(value); },
  _getDisplayPos(value) {
    const plain = R.builtins.util?.stripVTControlCharacters?.(value) ?? value;
    const [cols,rows] = core.position(plain, Number.isFinite(this.columns) ? this.columns : 0, this.tabSize);
    return {cols,rows};
  },
  getCursorPos() { return this._getDisplayPos(this._prompt + this.line.slice(0,this.cursor)); },
  _getCursorPos() { return this.getCursorPos(); },
  setPrompt(value) { this._prompt = value; },
  getPrompt() { return this._prompt; },
  setupHistoryManager(options) {
    checkHistory(options.history, options.size);
    const state = inputState.get(this);
    state.stopHistory?.();
    this.historyManager = new ReplHistory(this, { ...options, size:options.size ?? this.historySize });
    this[R.readlineUtils.kSubstringSearch] = null;
    this.historyManager.initialize(options.onHistoryFileLoaded);
  },
  prompt(preserveCursor) {
    checkOpen(this);
    if (this.paused) this.resume();
    if (this.terminal && this.output && process.env.TERM !== 'dumb') {
      if (!preserveCursor) this.cursor = 0;
      this._refreshLine();
    } else this._writeToOutput(this._prompt);
  },
  pause() {
    checkOpen(this);
    if (this.paused) return;
    this.input.pause();
    this.paused = true;
    this.emit('pause');
    return this;
  },
  resume() {
    checkOpen(this);
    if (!this.paused) return;
    this.input.resume();
    this.paused = false;
    this.emit('resume');
    return this;
  },
  close() {
    if (this.closed) return;
    this.pause();
    if (this.terminal) this.input.setRawMode?.(false);
    const state = inputState.get(this);
    state.detach();
    state.detach = null;
    this.closed = true;
    this.emit('close');
  },
  [Symbol.dispose]() { this.close(); },
  [Symbol.asyncIterator]() {
    const emitter = this;
    const state = inputState.get(emitter);
    if (state.iterator) return state.iterator;
    const source = EventEmitter.on(emitter, 'line', { close:['close'],highWaterMark:1024 });
    const watermark = Symbol.for('nodejs.watermarkData');
    if (emitter.closed) source.return();
    return state.iterator = {
      [Symbol.asyncIterator]() { return this; },
      [Symbol.asyncDispose]() { return source[Symbol.asyncDispose](); },
      [watermark]:source[watermark],
      async next() {
        const item = await source.next();
        return item.done ? item : { value:item.value[0],done:false };
      },
      return() { return source.return(); },
      throw(error) { return source.throw(error); },
    };
  },
  write(value, key) {
    checkOpen(this);
    if (this.paused) this.resume();
    if (this.terminal) this._ttyWrite(value,key);
    else this._normalWrite(value);
  },
});

// Repaint only when an edit changes text on the right of the cursor, or
// crosses a terminal row. Straight appends can be written directly.
Object.assign(BaseInterface.prototype, {
  _refreshLine() {
    const state = inputState.get(this);
    const line = this.getPrompt() + this.line;
    const end = this._getDisplayPos(line);
    const cursor = this.getCursorPos();
    moveCursor(this.output, 0, -state.rows);
    cursorTo(this.output, 0);
    clearScreenDown(this.output);
    this._writeToOutput(line);
    if (end.cols === 0) this._writeToOutput(' ');
    cursorTo(this.output, cursor.cols);
    moveCursor(this.output, 0, cursor.rows - end.rows);
    state.rows = cursor.rows;
  },
  _moveCursor(delta) {
    const start = this.getCursorPos();
    this.cursor = Math.max(0, Math.min(this.line.length, this.cursor + delta));
    const end = this.getCursorPos();
    if (end.rows !== start.rows) this._refreshLine();
    else moveCursor(this.output, end.cols - start.cols, 0);
  },
  _insertString(text) {
    if (!text) return;
    rememberEdit(this);
    const append = this.cursor === this.line.length;
    const start = this.getCursorPos();
    this.line = this.line.slice(0,this.cursor) + text + this.line.slice(this.cursor);
    this.cursor += text.length;
    if (append && start.rows === this.getCursorPos().rows) this._writeToOutput(text);
    else this._refreshLine();
  },
  _deleteLeft() {
    if (!this.cursor) return;
    rememberEdit(this);
    const from = core.previous(this.line,this.cursor);
    this.line = this.line.slice(0,from) + this.line.slice(this.cursor);
    this.cursor = from;
    this._refreshLine();
  },
  _deleteRight() {
    if (this.cursor === this.line.length) return;
    rememberEdit(this);
    this.line = this.line.slice(0,this.cursor) + this.line.slice(core.following(this.line,this.cursor));
    this._refreshLine();
  },
  _wordLeft() {
    this._moveCursor(core.wordLeft(this.line, this.cursor) - this.cursor);
  },
  _wordRight() {
    this._moveCursor(core.wordRight(this.line, this.cursor) - this.cursor);
  },
  _deleteWordLeft() {
    if (!this.cursor) return;
    rememberEdit(this);
    const start = core.wordLeft(this.line, this.cursor);
    this.line = this.line.slice(0, start) + this.line.slice(this.cursor);
    this.cursor = start;
    this._refreshLine();
  },
  _deleteWordRight() {
    if (this.cursor === this.line.length) return;
    rememberEdit(this);
    const end = core.wordRight(this.line, this.cursor);
    this.line = this.line.slice(0, this.cursor) + this.line.slice(end);
    this._refreshLine();
  },
  _deleteLineLeft() {
    rememberEdit(this);
    core.saveKill(inputState.get(this).ring, this.line.slice(0, this.cursor));
    this.line = this.line.slice(this.cursor);
    this.cursor = 0;
    this._refreshLine();
  },
  _deleteLineRight() {
    rememberEdit(this);
    core.saveKill(inputState.get(this).ring, this.line.slice(this.cursor));
    this.line = this.line.slice(0, this.cursor);
    this._refreshLine();
  },
  _addHistory() { return this.historyManager.addHistory(); },
  _historyPrev() { this._historyMove(1); },
  _historyNext() { this._historyMove(-1); },
  _historyMove(direction) {
    const prefix = this[R.readlineUtils.kSubstringSearch] ?? '';
    const value = direction > 0 ? this.historyManager.navigateToPrevious(prefix) :
      this.historyManager.navigateToNext(prefix);
    if (value == null) return;
    rememberEdit(this);
    this.line = value;
    this.cursor = value.length;
    this._refreshLine();
  },
  clearLine() {
    this._moveCursor(Infinity);
    this._writeToOutput('\r\n');
    this.line = '';
    this.cursor = 0;
    inputState.get(this).rows = 0;
  },
  _line() {
    const line = this._addHistory();
    inputState.get(this).edits = core.editHistory();
    this.clearLine();
    this._onLine(line);
  },
  _showMatches(repeat, result) {
    const words = result?.[0], part = result?.[1];
    if (!words?.length) return;
    const prefix = commonPrefix(words.filter(word => word !== ''));
    if (prefix.startsWith(part) && prefix.length > part.length) {
      return this._insertString(prefix.slice(part.length));
    }
    if (!part.startsWith(prefix)) {
      const from = this.cursor - part.length;
      this.line = this.line.slice(0,from) + prefix + this.line.slice(this.cursor);
      this.cursor = from + prefix.length;
      return this._refreshLine();
    }
    if (!repeat) return;
    rememberEdit(this);
    // Empty entries separate groups. Pad only between occupied cells.
    const widths = words.map(word => R.internalInspect.getStringWidth(word));
    const width = widths.reduce((a,b) => Math.max(a,b), 0) + 2;
    const columns = Number.isFinite(this.columns) ? Math.max(1,Math.floor(this.columns / width)) : 1;
    let text = '\r\n', column = 0;
    for (let i = 0; i < words.length; i++) {
      if (!words[i]) {
        text += '\r\n\r\n';
        column = 0;
        continue;
      }
      if (column === columns) {
        text += '\r\n';
        column = 0;
      }
      if (column) text += ' '.repeat(width - widths[i-1]);
      text += words[i];
      column++;
    }
    this._writeToOutput(column ? text + '\r\n\r\n' : text);
    this._refreshLine();
  },
  _tabComplete(repeat) {
    this.pause();
    const input = this.line.slice(0,this.cursor);
    this.completer(input, (err,result) => {
      this.resume();
      if (err) this._writeToOutput('Tab completion error: ' + R.builtins.util.inspect(err));
      else this._showMatches(repeat,result);
    });
  },
  _ttyWrite(text,key = {}) {
    if (this.closed) return;
    const state = inputState.get(this);
    if (state.dumb) return ttyWriteDumb.call(this,text,key);
    key ??= {};
    const {name,ctrl,meta} = key;
    const repeatTab = state.previousKey === 'tab';
    state.previousKey = name;
    // Only unmodified arrows continue a prefix search. Ctrl-P/N move
    // through the whole history, even when the line has a prefix.
    const search = R.readlineUtils.kSubstringSearch;
    if ((name === 'up' || name === 'down') && !ctrl && !meta && !key.shift) {
      this[search] ??= this.line.slice(0, this.cursor);
    } else if (this[search] !== null) {
      this[search] = null;
      if (this.historyIndex === this.history.length) this.historyIndex = -1;
    }
    const previousYank = state.yanked;
    state.yanked = 0;
    const skipLF = name === 'enter' && now() - state.lastCR <= this.crlfDelay;
    state.lastCR = undefined;
    const action = typeof key.sequence === 'string' ? key.sequence.charCodeAt(0) : 0;
    if (action === 0x1f || action === 0x1e) {
      return core.recallEdit(state.edits, this.line, this.cursor, action === 0x1e, (line, cursor) => {
        this.line = line;
        this.cursor = cursor;
        this._refreshLine();
      });
    }
    if (name === 'escape') return;
    if (ctrl && key.shift) {
      if (name === 'backspace') return this._deleteLineLeft();
      if (name === 'delete') return this._deleteLineRight();
      return;
    }
    if (ctrl) {
      switch (name) {
        case 'c':
          if (!this.emit('SIGINT')) {
            this.close();
            state.question?.reject?.(abortError(null, 'Aborted with Ctrl+C'));
          }
          return;
        case 'd':
          if (!this.line && !this.cursor) {
            this.close();
            state.question?.reject?.(abortError(null, 'Aborted with Ctrl+D'));
          } else if (this.cursor < this.line.length) this._deleteRight();
          return;
        case 'z': this.emit('SIGTSTP'); return;
        case 'a': return this._moveCursor(-Infinity);
        case 'e': return this._moveCursor(Infinity);
        case 'b': return this._ttyWrite(null,{name:'left'});
        case 'f': return this._ttyWrite(null,{name:'right'});
        case 'h': return this._deleteLeft();
        case 'p': return this._historyPrev();
        case 'n': return this._historyNext();
        case 'left': return this._wordLeft();
        case 'right': return this._wordRight();
        case 'u': return this._deleteLineLeft();
        case 'k': return this._deleteLineRight();
        case 'backspace':
        case 'w': return this._deleteWordLeft();
        case 'delete': return this._deleteWordRight();
        case 'y': {
          const value = core.recallKill(state.ring, false);
          state.yanked = value.length;
          return this._insertString(value);
        }
        case 'l': cursorTo(this.output,0,0); clearScreenDown(this.output); return this._refreshLine();
      }
      return;
    }
    if (meta) {
      switch (name) {
        case 'b': return this._wordLeft();
        case 'f': return this._wordRight();
        case 'backspace': return this._deleteWordLeft();
        case 'd':
        case 'delete': return this._deleteWordRight();
        case 'y':
          if (previousYank) {
            const value = core.recallKill(state.ring, true);
            const start = this.cursor - previousYank;
            this.line = this.line.slice(0, start) + value + this.line.slice(this.cursor);
            this.cursor = start + value.length;
            state.yanked = value.length;
            this._refreshLine();
          }
      }
      return;
    }
    switch (name) {
      case 'return': state.lastCR = now(); return this._line();
      case 'enter': if (!skipLF) this._line(); return;
      case 'home': return this._moveCursor(-Infinity);
      case 'end': return this._moveCursor(Infinity);
      case 'left': return this._moveCursor(core.previous(this.line,this.cursor) - this.cursor);
      case 'right': return this._moveCursor(core.following(this.line,this.cursor) - this.cursor);
      case 'backspace': return this._deleteLeft();
      case 'delete': return this._deleteRight();
      case 'up': return this._historyPrev();
      case 'down': return this._historyNext();
      case 'escape': return;
      case 'tab': if (this.completer && this.isCompletionEnabled) return this._tabComplete(repeatTab); break;
    }
    if (text != null) {
      const lines = String(text).split(/\r\n|[\r\n]/);
      for (let i=0; i<lines.length && !this.closed; i++) {
        if (i) this._line();
        this._insertString(lines[i]);
      }
    }
  },
});

function ask(rl, query, options, callback, reject) {
  const signal = options?.signal;
  if (signal) checkSignal(signal);
  if (signal?.aborted) {
    reject?.(abortError(signal));
    return;
  }
  if (typeof callback !== 'function' && !signal) return;
  checkOpen(rl);
  const state = inputState.get(rl);
  if (state.question) {
    rl.prompt();
    return;
  }
  const question = {
    previous:rl.getPrompt(),
    callback:typeof callback === 'function' ? callback : () => {},
    reject:rl instanceof PromiseInterface ? reject : undefined,
  };
  if (signal) {
    question.abort = EventEmitter.addAbortListener(signal, function onAbort() {
      if (state.question !== question) return;
      state.question = null;
      rl.setPrompt(question.previous);
      rl.clearLine();
      reject?.(abortError(signal));
    });
  }
  state.question = question;
  rl.setPrompt(query);
  rl.prompt();
}
function questionPromise(query,options) {
  return new Promise((resolve,reject) => ask(this,query,options,resolve,reject));
}
// A dumb terminal receives literal input and line endings. In particular,
// cursor motion and redraw sequences cannot be sent to this output.
function ttyWriteDumb(text, key) {
  const {name, ctrl} = key ?? {};
  if (name === 'escape') return;
  const state = inputState.get(this);
  const previous = state.lastCR;
  state.lastCR = undefined;
  if (ctrl && name === 'c') {
    if (!this.emit('SIGINT')) this.close();
  } else if (ctrl && name === 'd') {
    this.close();
  } else if (name === 'return') {
    state.lastCR = now();
    this._line();
  } else if (name === 'enter') {
    if (previous === undefined || now() - previous > this.crlfDelay) this._line();
  } else if (typeof text === 'string' && text) {
    this.line += text;
    this.cursor += text.length;
    this._writeToOutput(text);
  }
}
function Interface(input,output,completer,terminal) {
  if (!(this instanceof Interface)) return new Interface(input,output,completer,terminal);
  const wrap = fn => (line, cb) => cb(null, fn(line));
  if (input?.input && typeof input.completer === 'function' && input.completer.length !== 2) {
    input.completer = wrap(input.completer);
  } else if (typeof completer === 'function' && completer.length !== 2) {
    completer = wrap(completer);
  }
  init(this,input,output,completer,terminal);
  if (this.terminal && process.env.TERM === 'dumb') inputState.get(this).dumb = true;
}
Object.setPrototypeOf(Interface.prototype, BaseInterface.prototype);
Object.setPrototypeOf(Interface, BaseInterface);
Interface.prototype.question = function question(query,options,callback) {
  if (typeof options === 'function') { callback = options; options = undefined; }
  ask(this,query,options,callback);
};
Object.defineProperty(Interface.prototype.question, Symbol.for('nodejs.util.promisify.custom'),
  {value:questionPromise, configurable:true});
const PromiseInterface = class Interface extends BaseInterface {
  constructor(input,output,completer,terminal) {
    super(input,output,completer,terminal);
  }
  async _tabComplete(repeat) {
    this.pause();
    let result;
    try {
      result = await this.completer(this.line.slice(0,this.cursor));
    } catch (err) {
      this._writeToOutput('Tab completion error: ' + R.builtins.util.inspect(err));
      return;
    } finally {
      this.resume();
    }
    this._showMatches(repeat,result);
  }
  question(query,options) { return questionPromise.call(this,query,options); }
};
function createInterface(input,output,completer,terminal) {
  return new Interface(input,output,completer,terminal);
}
const promises = {
  Interface: PromiseInterface, Readline,
  createInterface: function createInterface(input,output,completer,terminal) {
    return new PromiseInterface(input,output,completer,terminal);
  },
};
R.builtins.readline = {
  Interface, createInterface, emitKeypressEvents,
  cursorTo, moveCursor, clearLine, clearScreenDown, promises,
};
R.builtins['readline/promises'] = promises;
