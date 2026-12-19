import assert, { deepStrictEqual } from 'node:assert/strict';
import util, { format, parseArgs, promisify } from 'node:util';
import { isDate } from 'node:util/types';
import { URL, URLSearchParams, fileURLToPath, pathToFileURL } from 'node:url';
import { parse, stringify } from 'node:querystring';

assert.equal(util.format, format);
assert.equal(URL, globalThis.URL);
assert.equal(URLSearchParams, globalThis.URLSearchParams);
const path = fileURLToPath(import.meta.url);
assert.equal(pathToFileURL(path).href, import.meta.url);
assert.equal(isDate(new Date()), true);
const args = parseArgs({ args: ['-v', 'a', 'b'], options: {
  verbose: { type: 'boolean', short: 'v' }
}, allowPositionals: true });
deepStrictEqual(args.positionals, ['a', 'b']);
const value = await promisify((n, cb) => cb(null, n + 1))(42);
console.log(format('%s %d %j', stringify(parse('x=a+b&x=4')), value, args.values));
