// Preload for the Node reference only. Chrome supplies its own document.
const {parseHTML} = require('linkedom');
const {window} = parseHTML('<!doctype html><html><body></body></html>');
globalThis.window = globalThis.self = window;
for (const name of ['document', 'Node', 'Element', 'HTMLElement', 'SVGElement'])
  globalThis[name] = window[name];
