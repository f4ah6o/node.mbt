import { dot, tap, junit, spec } from 'node:test/reporters';
import { test, describe, suite } from 'node:test';
const events = [
  { type: 'test:start', data: { nesting: 0, name: 'demo' } },
  { type: 'test:pass', data: {
    name: 'demo', nesting: 0, testNumber: 1, details: { type: 'test', duration_ms: 1.25 }
  } },
  { type: 'test:plan', data: { nesting: 0, count: 1 } },
  { type: 'test:diagnostic', data: { nesting: 0, message: 'tests 1' } }
];
console.log(test.test === test, describe === suite);
for (const reporter of [dot, tap, junit]) {
  let text = '';
  for await (const chunk of reporter(events)) text += chunk;
  console.log(JSON.stringify(text));
}
const report = new spec();
let text = '';
report.on('data', chunk => { text += chunk; });
report.on('end', () => console.log(JSON.stringify(text)));
for (const event of events) report.write(event);
report.end();
