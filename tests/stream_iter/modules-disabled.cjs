const { builtinModules, isBuiltin } = require('node:module');
for (const id of ['stream/iter', 'zlib/iter']) {
  const key = 'node:' + id;
  console.log(id, builtinModules.includes(id), isBuiltin(id), isBuiltin(key), typeof process.getBuiltinModule(key));
  for (const request of [id, key]) {
    try { require(request); console.log('loaded', request); }
    catch (error) { console.log(request, error.code); }
  }
}
try { require('node:stream').Readable.from([])[Symbol.for('Stream.toAsyncStreamable')](); }
catch (error) { console.log(error.name, error.code, error.message); }
