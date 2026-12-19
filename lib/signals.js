const signals = R.builtins.os.constants.signals;
const state = R.signals;

process.kill = function kill(pid, signal) {
  const actual = Number(pid);
  if (!Number.isInteger(actual) || actual < -2147483648 || actual > 2147483647)
    throw Object.assign(new TypeError('The "pid" argument must be of type number.'), {code:'ERR_INVALID_ARG_TYPE'});
  if (actual <= 0) R.unsupported('process.kill for process groups');
  if (!Number.isInteger(signal) || signal < -2147483648 || signal > 2147483647) {
    signal ||= 'SIGTERM';
    if (typeof signal !== 'string' || !Object.hasOwn(signals, signal))
      throw Object.assign(new TypeError('Unknown signal: ' + String(signal)), {code:'ERR_UNKNOWN_SIGNAL'});
    signal = signals[signal];
  }
  return H.sendSignal(actual, signal);
};

if (!H.workerState) {
  function notify(number) {
    state.broadcast(number, name => process.emit(name, name, number));
  }
  process.on('newListener', name => {
    if (typeof name !== 'string' || !Object.hasOwn(signals, name)) return;
    if (!state.add(name, signals[name])) return;
    try { H.watchSignal(signals[name], notify); }
    catch (error) { state.remove(name); throw error; }
  });
  process.on('removeListener', name => {
    if (typeof name === 'string' && process.listenerCount(name) === 0 && state.remove(name))
      H.watchSignal(signals[name], null);
  });
}
