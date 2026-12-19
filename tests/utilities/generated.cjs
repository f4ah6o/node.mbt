'use strict';
const { findSourceMap, setSourceMapsSupport } = require('node:module');
const util = require('node:util');
const print = value => console.log(JSON.stringify(value));
const prepare = Error.prepareStackTrace;
try {
  Error.prepareStackTrace = (_, frames) => frames.filter(c => c.isEval()).map(c => [
    c.getFunctionName(), c.getFileName(), c.getScriptNameOrSourceURL(),
    c.isEval(), c.getEvalOrigin(), c.getEnclosingLineNumber(),
    c.getEnclosingColumnNumber(), c.toString()
  ]);
  function run(code) { return eval(code); }
  print(run('new Error().stack'));
  print(run('function probe(){return new Error().stack}\nprobe()\n//# sourceURL=named.js'));
  print(run('(function anonymous(){return new Error().stack})()\n//# sourceURL=user.js'));
  print(new Function('return new Error().stack\n//# sourceURL=generated-function.js')());
  const later = run('(function delayed(){return new Error().stack})\n//# sourceURL=delayed.js');
  print(later());
} finally { Error.prepareStackTrace = prepare; }

const payload = Buffer.from(JSON.stringify({
  version: 3, sources: ['source.ts'], names: ['origin'], mappings: 'AAIAA;'
})).toString('base64');
for (const [index, generatedCode] of [false, true].entries()) {
  setSourceMapsSupport(true, { generatedCode });
  const name = 'guest-' + index + '.js';
  const tail = '\n//# sourceURL=' + name + '\n//# sourceMappingURL=data:application/json;base64,' + payload;
  const error = eval('new Error("from eval")' + tail);
  print(findSourceMap(name).payload.sources);
  print(error.stack.split('\n').slice(0, 2));
  const [frame] = eval('util.getCallSites(1, { sourceMap: true })' + tail);
  print([frame.functionName, frame.scriptName, frame.lineNumber, frame.columnNumber]);
}
setSourceMapsSupport(false);
print(eval('new Error().stack.split("\\n")[1]\n//# sourceURL=disabled.js'));
try { eval('@'); } catch (error) {
  print([error.name, error.message, util.inspect(error).split('\n')[0]]);
}
// The label in generated code is for display. It does not change the
// referrer of the dynamic import performed by the function constructor.
const load = new Function('return import("./fixtures/generated-import.mjs")\n//# sourceURL=different/folder/alias.js');
load().then(module => print(module.default));
