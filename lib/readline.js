// Text and cursor state stay in the shared MoonBit parser. Only the owning JS
// realm sees the stream, callbacks, prompt signal and terminal key objects.
const core = R.readlineCore;
const EventEmitter = R.builtins.events;
const { StringDecoder } = R.builtins.string_decoder;
const csi = '\x1b[';
const inputState = new WeakMap();
const keyState = new WeakMap();
const now = () => H.now ? H.now() : Date.now();
const coded = (code, message, Kind = Error) => Object.assign(new Kind(message), {code});
const invalid = name => coded('ERR_INVALID_ARG_TYPE', 'Invalid argument: ' + name, TypeError);
const range = name => coded('ERR_OUT_OF_RANGE', 'Out of range: ' + name, RangeError);
function checkOpen(rl) {
  if (rl.closed) throw coded('ERR_USE_AFTER_CLOSE', 'readline was closed');
}
function abortError(signal) {
  const err = coded('ABORT_ERR', 'The operation was aborted');
  err.name = 'AbortError';
  err.cause = signal.reason;
  return err;
}
function writeControl(stream, data, callback) {
  if (callback != null && typeof callback !== 'function') throw invalid('callback');
  if (!stream || !data) {
    if (callback) process.nextTick(callback);
    return true;
  }
  return stream.write(data, callback);
}
function positionCode(x,y) {
  if (Number.isNaN(x) || Number.isNaN(y)) throw coded('ERR_INVALID_ARG_VALUE','Invalid cursor position',TypeError);
  if (typeof x !== 'number') {
    if (typeof y === 'number') throw coded('ERR_INVALID_CURSOR_POS', 'Cannot set cursor row without setting its column');
    return '';
  }
  return typeof y === 'number' ? csi + (y + 1) + ';' + (x + 1) + 'H' : csi + (x + 1) + 'G';
}
function movement(dx,dy) {
  let text = '';
  if (dx) text += csi + Math.abs(dx) + (dx < 0 ? 'D' : 'C');
  if (dy) text += csi + Math.abs(dy) + (dy < 0 ? 'A' : 'B');
  return text;
}
function lineCode(dir) { return csi + (dir < 0 ? 1 : dir > 0 ? 0 : 2) + 'K'; }
function cursorTo(stream, x, y, callback) {
  if (typeof y === 'function') { callback = y; y = undefined; }
  return writeControl(stream, positionCode(x,y), callback);
}
function moveCursor(stream, dx, dy, callback) { return writeControl(stream, movement(dx,dy), callback); }
function clearLine(stream, dir, callback) { return writeControl(stream, lineCode(dir), callback); }
function clearScreenDown(stream, callback) { return writeControl(stream, csi+'0J', callback); }

class Readline {
  constructor(stream, options = {}) {
    if (typeof stream?.write !== 'function') throw invalid('stream');
    this.stream = stream;
    this.autoCommit = !!options.autoCommit;
    this.pending = [];
  }
  append(text) {
    if (this.autoCommit) process.nextTick(() => this.stream.write(text));
    else this.pending.push(text);
    return this;
  }
  cursorTo(x,y) {
    if (!Number.isInteger(x) || x < 0 || y !== undefined && (!Number.isInteger(y) || y < 0)) throw range('position');
    return this.append(positionCode(x,y));
  }
  moveCursor(dx,dy) {
    if (!Number.isInteger(dx) || !Number.isInteger(dy)) throw range('offset');
    return this.append(movement(dx,dy));
  }
  clearLine(dir) {
    if (![-1,0,1].includes(dir)) throw coded('ERR_INVALID_ARG_VALUE', 'Invalid direction', TypeError);
    return this.append(lineCode(dir));
  }
  clearScreenDown() { return this.append(csi+'0J'); }
  commit() {
    const text = this.pending.splice(0).join('');
    return new Promise((resolve,reject) => writeControl(this.stream, text, err => err ? reject(err) : resolve()));
  }
  rollback() { this.pending.length = 0; return this; }
}

const keys = {
  A:'up', B:'down', C:'right', D:'left', H:'home', F:'end', Z:'tab',
  P:'f1', Q:'f2', R:'f3', S:'f4', '1~':'home', '2~':'insert', '3~':'delete',
  '4~':'end', '5~':'pageup', '6~':'pagedown', '7~':'home', '8~':'end',
  '11~':'f1', '12~':'f2', '13~':'f3', '14~':'f4', '15~':'f5',
  '17~':'f6', '18~':'f7', '19~':'f8', '20~':'f9', '21~':'f10', '23~':'f11', '24~':'f12',
  '200~':'paste-start', '201~':'paste-end',
};
function keyInfo(sequence) {
  const key = {sequence, name:undefined, ctrl:false, meta:false, shift:false};
  const csiKey = /^\x1b(\[|O)(\d*)(?:;(\d+))?([A-Za-z~])$/.exec(sequence);
  if (csiKey) {
    const [,prefix,parameter,modifier,letter] = csiKey;
    const code = letter === '~' ? parameter + letter : letter;
    const mask = Math.max(0, Number(modifier || 1) - 1);
    key.name = keys[code] || 'undefined';
    key.code = prefix + code;
    key.ctrl = !!(mask & 4);
    key.meta = !!(mask & 10);
    key.shift = !!(mask & 1) || letter === 'Z';
    return key;
  }
  let ch = sequence;
  if (sequence.startsWith('\x1b') && sequence.length > 1) { key.meta = true; ch = sequence.slice(1); }
  const name = {'\r':'return','\n':'enter','\t':'tab','\x08':'backspace','\x7f':'backspace','\x1b':'escape',' ':'space'}[ch];
  if (name) key.name = name;
  else if (ch.charCodeAt(0) >= 1 && ch.charCodeAt(0) <= 26) {
    key.ctrl = true;
    key.name = String.fromCharCode(ch.charCodeAt(0) + 96);
  } else if (/^[a-z0-9]$/i.test(ch)) {
    key.name = ch.toLowerCase();
    key.shift = ch !== key.name;
  }
  return key;
}
function emitKeypressEvents(stream, iface) {
  if (keyState.has(stream)) return;
  const state = { decoder:new StringDecoder('utf8'), pending:'', timer:null };
  keyState.set(stream,state);
  function emit(sequence) {
    const key = keyInfo(sequence);
    stream.emit('keypress', sequence.startsWith('\x1b') ? undefined : sequence, key);
  }
  function data(chunk) {
    clearTimeout(state.timer);
    let text = state.pending + state.decoder.write(chunk);
    state.pending = '';
    while (text) {
      let n = text.codePointAt(0) > 0xffff ? 2 : 1;
      if (text[0] === '\x1b') {
        if (/^\x1b(?:[\[O][0-9;]*)?$/.test(text)) {
          state.pending = text;
          state.timer = setTimeout(() => {
            const partial = state.pending;
            state.pending = '';
            emit(partial);
          }, iface?.escapeCodeTimeout ?? 500);
          state.timer.unref?.();
          break;
        }
        const match = /^\x1b(?:[\[O][0-9;]*[A-Za-z~]|.)/.exec(text);
        n = match ? match[0].length : 1;
      }
      emit(text.slice(0,n));
      text = text.slice(n);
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

function init(rl, input, output, completer, terminal) {
  EventEmitter.call(rl);
  const opts = input?.input ? input : {input,output,completer,terminal};
  if (!opts.input || typeof opts.input.on !== 'function') throw invalid('input');
  if (opts.completer != null && typeof opts.completer !== 'function') {
    throw coded('ERR_INVALID_ARG_VALUE', 'Invalid completer', TypeError);
  }
  if (opts.history !== undefined && !Array.isArray(opts.history)) throw invalid('history');
  if (opts.historySize !== undefined && !(opts.historySize >= 0)) throw range('size');
  if (opts.tabSize !== undefined && (!Number.isInteger(opts.tabSize) || opts.tabSize < 1 || opts.tabSize > 0xffffffff)) {
    throw range('tabSize');
  }
  const source = rl.input = opts.input;
  rl.output = opts.output;
  rl.terminal = opts.terminal ?? !!opts.output?.isTTY;
  rl.crlfDelay = Math.max(100,opts.crlfDelay ?? 100);
  rl.escapeCodeTimeout = opts.escapeCodeTimeout ?? 500;
  rl.history = opts.history || [];
  rl.historySize = opts.historySize ?? 30;
  rl.historyIndex = -1;
  rl.removeHistoryDuplicates = !!opts.removeHistoryDuplicates;
  rl.tabSize = opts.tabSize ?? 8;
  rl.completer = opts.completer;
  rl.isCompletionEnabled = true;
  rl.line = '';
  rl._prompt = opts.prompt ?? '> ';
  rl._decoder = new StringDecoder('utf8');
  const state = { parser:core.create(), partial:'', question:null, rows:0 };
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
    emitKeypressEvents(source,rl);
    source.on('keypress',keypress);
    source.setRawMode?.(true);
  } else source.on('data',data);
  if (opts.signal) state.abort = EventEmitter.addAbortListener(opts.signal,()=>rl.close());
  state.detach = () => {
    source.removeListener('error',fail);
    source.removeListener('end',end);
    source.removeListener('data',data);
    source.removeListener('keypress',keypress);
    state.abort?.[Symbol.dispose]();
    state.question?.abort?.[Symbol.dispose]();
  };
  source.resume();
}

function BaseInterface() {}
Object.setPrototypeOf(BaseInterface.prototype, EventEmitter.prototype);
Object.setPrototypeOf(BaseInterface, EventEmitter);
Object.defineProperties(BaseInterface.prototype, {
  _line_buffer: {get() { return core.pending(inputState.get(this).parser); }},
  columns: {get() { return this.output?.columns || Infinity; }},
});
Object.assign(BaseInterface.prototype, {
  _normalWrite(chunk) {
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
  prompt(preserveCursor) {
    checkOpen(this);
    if (this.paused) this.resume();
    if (this.terminal && this.output) {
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
    inputState.get(this).detach();
    this.closed = true;
    this.emit('close');
  },
  [Symbol.dispose]() { this.close(); },
  [Symbol.asyncIterator]() {
    const emitter = this;
    const state = inputState.get(emitter);
    if (state.iterator) return state.iterator;
    const source = EventEmitter.on(emitter, 'line', { close:['close'],highWaterMark:1024,lowWaterMark:512 });
    if (emitter.closed) source.return();
    return state.iterator = {
      [Symbol.asyncIterator]() { return this; },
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
    const append = this.cursor === this.line.length;
    const start = this.getCursorPos();
    this.line = this.line.slice(0,this.cursor) + text + this.line.slice(this.cursor);
    this.cursor += text.length;
    if (append && start.rows === this.getCursorPos().rows) this._writeToOutput(text);
    else this._refreshLine();
  },
  _deleteLeft() {
    if (!this.cursor) return;
    const from = core.previous(this.line,this.cursor);
    this.line = this.line.slice(0,from) + this.line.slice(this.cursor);
    this.cursor = from;
    this._refreshLine();
  },
  _deleteRight() {
    if (this.cursor === this.line.length) return;
    this.line = this.line.slice(0,this.cursor) + this.line.slice(core.following(this.line,this.cursor));
    this._refreshLine();
  },
  _addHistory() {
    const line = this.line;
    if (line.trim() && this.historySize) {
      if (this.history[0] !== line) {
        if (this.removeHistoryDuplicates) {
          const duplicate = this.history.indexOf(line);
          if (duplicate !== -1) this.history.splice(duplicate,1);
        }
        this.history.unshift(line);
        if (this.history.length > this.historySize) this.history.pop();
      }
      this.historyIndex = -1;
      this.emit('history',this.history);
    }
    return line;
  },
  _historyPrev() { this._historyMove(1); },
  _historyNext() { this._historyMove(-1); },
  _historyMove(direction) {
    if (!this.historySize) return;
    const state = inputState.get(this);
    if (this.historyIndex === -1) state.partial = this.line.slice(0, this.cursor);
    for (let i = this.historyIndex + direction; i >= -1 && i < this.history.length; i += direction) {
      if (i !== -1 && !this.history[i].startsWith(state.partial)) continue;
      this.historyIndex = i;
      this.line = i === -1 ? state.partial : this.history[i];
      this.cursor = this.line.length;
      this._refreshLine();
      break;
    }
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
    this.clearLine();
    this._onLine(line);
  },
  _tabComplete(repeat) {
    const input = this.line.slice(0,this.cursor);
    const done = (err,result) => {
      if (this.closed) return;
      this.resume();
      if (err) { this._writeToOutput('Tab completion error: ' + err); return; }
      if (!result) return;
      const [words,part] = result;
      if (!words.length) return;
      let prefix = words[0];
      for (const word of words) {
        while (prefix && !word.startsWith(prefix)) prefix = prefix.slice(0,-1);
      }
      if (prefix.length > part.length && prefix.startsWith(part)) {
        this._insertString(prefix.slice(part.length));
      } else if (repeat) {
        const sizes = words.map(word => this._getDisplayPos(word).cols);
        const width = Math.max(...sizes) + 2;
        const perRow = Number.isFinite(this.columns) ? Math.max(1,Math.floor(this.columns/width)) : 1;
        let text = '\r\n';
        for (let i=0; i<words.length; i++) {
          text += words[i];
          text += (i+1) % perRow === 0 || i === words.length - 1 ? '\r\n' : ' '.repeat(width - sizes[i]);
        }
        this._writeToOutput(text + '\r\n');
        this._refreshLine();
      }
    };
    this.pause();
    try {
      if (this.completer.length >= 2) this.completer(input,done);
      else {
        const result = this.completer(input);
        if (result?.then) result.then(v => done(null,v),done);
        else done(null,result);
      }
    } catch (err) { done(err); }
  },
  _ttyWrite(text,key = {}) {
    if (this.closed) return;
    const {name,ctrl,meta} = key || {};
    const state = inputState.get(this);
    const repeatTab = state.previousKey === 'tab';
    state.previousKey = name;
    const skipLF = name === 'enter' && now() - state.lastCR <= this.crlfDelay;
    state.lastCR = undefined;
    if (ctrl) {
      switch (name) {
        case 'c': if (!this.emit('SIGINT')) this.close(); return;
        case 'd': if (!this.line) this.close(); else this._deleteRight(); return;
        case 'z': this.emit('SIGTSTP'); return;
        case 'a': return this._moveCursor(-Infinity);
        case 'e': return this._moveCursor(Infinity);
        case 'b': return this._ttyWrite(null,{name:'left'});
        case 'f': return this._ttyWrite(null,{name:'right'});
        case 'h': return this._deleteLeft();
        case 'p': return this._historyPrev();
        case 'n': return this._historyNext();
        case 'u': this.line = this.line.slice(this.cursor); this.cursor = 0; return this._refreshLine();
        case 'k': this.line = this.line.slice(0,this.cursor); return this._refreshLine();
        case 'w': {
          const head = this.line.slice(0,this.cursor).replace(/\S+\s*$/,'');
          this.line = head + this.line.slice(this.cursor);
          this.cursor = head.length;
          return this._refreshLine();
        }
        case 'l': cursorTo(this.output,0,0); clearScreenDown(this.output); return this._refreshLine();
      }
      return;
    }
    if (meta) return;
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
  checkOpen(rl);
  if (typeof callback !== 'function') return;
  const signal = options?.signal;
  if (signal?.aborted) {
    reject?.(abortError(signal));
    return;
  }
  const state = inputState.get(rl);
  if (state.question) {
    rl.prompt();
    return;
  }
  const question = { previous:rl.getPrompt(), callback };
  if (signal) {
    question.abort = EventEmitter.addAbortListener(signal, () => {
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
function Interface(input,output,completer,terminal) {
  if (!(this instanceof Interface)) return new Interface(input,output,completer,terminal);
  init(this,input,output,completer,terminal);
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
    super();
    init(this,input,output,completer,terminal);
  }
  question(query,options) { return questionPromise.call(this,query,options); }
};
function createInterface(input,output,completer,terminal) {
  return new Interface(input,output,completer,terminal);
}
const promises = {
  Interface: PromiseInterface, Readline,
  createInterface(input,output,completer,terminal) {
    return new PromiseInterface(input,output,completer,terminal);
  },
};
R.builtins.readline = {
  Interface, createInterface, emitKeypressEvents,
  cursorTo, moveCursor, clearLine, clearScreenDown, promises,
};
R.builtins['readline/promises'] = promises;
