'use strict';
const { run } = require('node:test');
const assert = require('node:assert/strict');
const file = require.resolve('./fixtures/todo-tree.cjs');
(async () => {
  for (const isolation of ['none', 'process']) {
    const stream = run({ files: [file], isolation });
    for await (const { type, data } of stream) {
      if (type === 'test:pass' || type === 'test:fail') {
        console.log(type, data.nesting, data.name, JSON.stringify(data.todo));
      }
      if (type === 'test:summary' && !data.file) {
        const { todo, failed, cancelled } = data.counts;
        assert.equal(data.success, true);
        console.log(isolation, todo, failed, cancelled);
      }
    }
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
