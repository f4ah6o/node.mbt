'use strict';
const { SourceMap, findSourceMap, getSourceMapsSupport, setSourceMapsSupport } = require('node:module');
const { pathToFileURL } = require('node:url');
const print = (...args) => console.log(JSON.stringify(args));
const state = () => {
  const value = getSourceMapsSupport();
  print(process.sourceMapsEnabled, value, Object.isFrozen(value), Object.getPrototypeOf(value) === null);
};
state();
setSourceMapsSupport(true);
state();
const filename = require.resolve('./fixtures/mapped.cjs');
const capture = require(filename);
const map = findSourceMap(filename);
const { mapped, raw, stack } = capture();
print(map instanceof SourceMap, map === findSourceMap(pathToFileURL(filename).href));
print(map.payload.sources, map.payload.sourceRoot, map.lineLengths);
print(mapped, Object.getPrototypeOf(mapped) === null);
print(raw.functionName, raw.scriptName, raw.lineNumber, raw.columnNumber, typeof raw.scriptId);
print(stack);
const payload = map.payload;
payload.sources[0] = 'changed';
const lengths = map.lineLengths;
lengths[0] = 0;
print(map.findEntry(3, 12), map.findOrigin(4, 13), map.lineLengths[0]);
const index = new SourceMap({
  version: 3, sections: [
    { offset: { line: 2, column: 4 }, map: { version: 3, sources: ['second'], mappings: 'AAAA,EAAC;' } },
    { offset: { line: 0, column: 0 }, map: { version: 3, sources: ['first'], mappings: 'EAAA,E,GACC;' } }
  ]
});
for (const [line, column] of [[0, 1], [0, 2], [0, 5], [0, 9], [2, 5], [2, 6]]) {
  print(index.findEntry(line, column), index.findOrigin(line + 1, column + 1));
}
process.setSourceMapsEnabled(false);
state();
process.setSourceMapsEnabled(true);
state();
