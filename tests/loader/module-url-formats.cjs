'use strict';
const { pathToFileURL } = require('node:url');
const formats = require('internal/modules/esm/get_format');
const { defaultResolve } = require('internal/modules/esm/resolve');
console.log(JSON.stringify(formats.extensionFormatMap));
for (const key of ['node:path', 'node:unknown', 'path', 'data:text/javascript,42',
                   'data:text/plain,abc', 'tool://host/a.mjs', 'missing.x', './main.cjs']) {
  try {
    const result = defaultResolve(key);
    console.log(key, JSON.stringify([Object.getPrototypeOf(result) === null,
                                    Object.keys(result), result.url, String(result.format)]));
  } catch (err) {
    console.log(key, err.name, err.code, err.message);
  }
}
function detect(method, url) {
  try { return String(formats[method](url, {})); }
  catch (err) { return [err.name, err.code, err.message]; }
}
for (const key of ['.env', '.env.local', 'a.js', 'a.mjs', 'a.cjs', 'a.json', 'a.unknown',
                   'a.mts', 'a.ts', 'a.cts', 'a.node', 'a.wasm', 'nested.name/a']) {
  const url = pathToFileURL(key);
  url.search = '?x=foo.js';
  console.log(key, JSON.stringify([formats.extname(url), detect('defaultGetFormat', url),
                                  detect('defaultGetFormatWithoutErrors', url)]));
}
