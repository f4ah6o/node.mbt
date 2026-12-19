'use strict';
const u = require('node:util');
const print = (...args) => console.log(JSON.stringify(args));
for (const errno of [-2, -13, -987654, 0, 2, -2.5, NaN, null, '12']) {
  for (const method of [u.getSystemErrorName, u.getSystemErrorMessage]) {
    try { print(method(errno)); }
    catch (e) { print(e.name, e.code); }
  }
}
const map = u.getSystemErrorMap();
print(map instanceof Map, map.get(-2), map.get(-13));
map.delete(-2);
print(u.getSystemErrorMap().has(-2));
// Signal name conversion only. No processes are started or signaled.
for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT', 'unknown', null, 2, Symbol()]) {
  try { print(u.convertProcessSignalToExitCode(signal)); }
  catch (e) { print(e.name, e.code); }
}
