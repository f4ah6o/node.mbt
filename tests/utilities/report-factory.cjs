'use strict';
const { spec, lcov } = require('node:test/reporters');
const { Transform } = require('node:stream');
for (const factory of [spec, lcov]) {
  for (const reporter of [factory(), new factory()]) {
    console.log(factory.name, reporter.constructor.name,
      reporter instanceof Transform, reporter instanceof factory);
  }
}
const file = {
  path: '/work/helpers.js',
  functions: [{ name: '', line: 2, count: 1 }, { name: 'sum', line: 5, count: 0 }],
  branches: [{ line: 4, count: 2 }, { line: 4, count: 0 }],
  lines: [{ line: 5, count: 0 }, { line: 2, count: 1 }],
  totalFunctionCount: 2, coveredFunctionCount: 1,
  totalLineCount: 2, coveredLineCount: 1,
  totalBranchCount: 2, coveredBranchCount: 1
};
const target = lcov();
target.on('data', chunk => console.log(JSON.stringify(String(chunk))));
target.end({
  type: 'test:coverage',
  data: { summary: { workingDirectory: '/work', files: [file, { ...file, path: '/work/src/app.js' }] } }
});
