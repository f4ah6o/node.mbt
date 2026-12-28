// Warnings are events. Disabling the built-in printer must not suppress
// application listeners or change the order in which they run.
let hintShown = false, descriptor;
const errorString = Error.prototype.toString;

function printWarning(text) {
  const destination = R.redirectWarnings;
  if (destination) {
    const fs = R.builtins.fs;
    if (descriptor === undefined) {
      try {
        descriptor = fs.openSync(destination, 'a');
      } catch {
        console.error(text);
        return;
      }
      process.on('exit', () => {
        try { fs.closeSync(descriptor); } catch {}
      });
    }
    fs.appendFile(descriptor, text + '\n', error => {
      if (error) console.error(text);
    });
    return;
  }
  console.error(text);
}

function onWarning(warning) {
  if (!(warning instanceof Error)) return;
  if ((warning.code && R.warningFilter.has(warning.code)) ||
      (warning.name && R.warningFilter.has(warning.name))) return;
  const deprecated = warning.name === 'DeprecationWarning';
  if (deprecated && process.noDeprecation) return;
  const trace = process.traceProcessWarnings || (deprecated && process.traceDeprecation);
  let text = '(node:' + process.pid + ') ';
  if (warning.code) text += '[' + warning.code + '] ';
  text += trace && warning.stack ? warning.stack :
    typeof warning.toString === 'function' ? warning.toString() : errorString.call(warning);
  if (typeof warning.detail === 'string') text += '\n' + warning.detail;
  if (!hintShown && !trace) {
    hintShown = true;
    const flag = deprecated ? '--trace-deprecation' : '--trace-warnings';
    text += '\n(Use `node ' + flag + ' ...` to show where the warning was created)';
  }
  printWarning(text);
}

R.installWarnings = () => {
  if (!R.noWarnings && process.env.NODE_NO_WARNINGS !== '1') process.on('warning', onWarning);
};

process.emitWarning = function emitWarning(warning, type, code, ctor) {
  if (process.noDeprecation && type === 'DeprecationWarning') return;
  let detail;
  if (type && typeof type === 'object' && !Array.isArray(type)) {
    ctor = type.ctor;
    code = type.code;
    if (typeof type.detail === 'string') detail = type.detail;
    type = type.type || 'Warning';
  } else if (typeof type === 'function') {
    ctor = type;
    type = 'Warning';
    code = undefined;
  }
  if (type !== undefined && typeof type !== 'string') throw R.invalidArgType('type', 'string', type);
  if (typeof code === 'function') {
    ctor = code;
    code = undefined;
  } else if (code !== undefined && typeof code !== 'string') {
    throw R.invalidArgType('code', 'string', code);
  }
  if (typeof warning === 'string') {
    warning = new Error(warning);
    warning.name = type || 'Warning';
    if (code !== undefined) warning.code = code;
    if (detail !== undefined) warning.detail = detail;
    Error.captureStackTrace?.(warning, typeof ctor === 'function' ? ctor : process.emitWarning);
  } else if (!(warning instanceof Error)) {
    throw R.codedError(new TypeError('The "warning" argument must be of type string or an instance of Error. Received ' +
      R.received(warning)), 'ERR_INVALID_ARG_TYPE');
  }
  // Decide at scheduling time. The caller can change either field before
  // the next tick without retroactively enabling or cancelling a throw.
  if (warning.name === 'DeprecationWarning') {
    if (process.noDeprecation) return;
    if (process.throwDeprecation) return process.nextTick(() => { throw warning; });
  }
  process.nextTick(() => process.emit('warning', warning));
};
