'use strict';
// Use a DOM implementation in this process. No browser or asset server is required.
const { readFileSync } = require('node:fs');
const { parseHTML } = require('linkedom');
const { window } = parseHTML(readFileSync('out/index.html', 'utf8'));
globalThis.window = globalThis.self = window;
for (const key of ['document', 'Node', 'Element', 'HTMLElement', 'SVGElement']) {
  globalThis[key] = window[key];
}
function element(selector) { return document.querySelector(selector); }
const initial = element('button');
const content = () => [element('h1').textContent, element('output').textContent, initial === element('button')];
const before = content();
require('../out/client.js');
const pause = () => new Promise(resolve => setTimeout(resolve, 5));
async function until(condition) {
  for (let tries = 0; !condition(); tries++) {
    if (tries > 120) throw new Error('Hydration or event handling did not complete');
    await pause();
  }
}
(async () => {
  await until(() => document.body.dataset.hydrated === 'yes');
  const hydrated = content();
  initial.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }));
  await until(() => element('output').textContent === '63');
  console.log(JSON.stringify([before, hydrated, content()]));
})().catch(error => { console.error(error); process.exitCode = 1; });
