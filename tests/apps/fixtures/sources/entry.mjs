import assert from 'node:assert/strict';
import { parse } from 'acorn';
import { parse as parseYAML } from 'yaml';

const entry = new URL(import.meta.url);
const request = parseYAML(entry.searchParams.get('config'));
const base = new URL(request.base, import.meta.url);
const renderer = import.meta.resolve('./render.mjs', base);
assert.equal(import.meta.main, true);
assert.equal(entry.hash, '#part');
assert.equal(new URL(renderer).pathname, new URL('./template/render.mjs', entry).pathname);
const { render } = await import(renderer);
const expression = parse(request.code, { ecmaVersion: 'latest' });
const heading = expression.body[0].expression.value;
const rendered = render(heading);
assert.ok(rendered.includes('月と星'));
console.log(JSON.stringify([process.argv.slice(1), heading, rendered]));
