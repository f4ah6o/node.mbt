import assert from 'node:assert/strict';
import { parse } from 'acorn';
import { parse as parseYAML } from 'yaml';
import code from 'asset:calculation';
import config from 'asset:settings';
import script from 'asset:script';

const settings = parseYAML(config);
const tree = parse(script, { ecmaVersion: 'latest' });
const op = tree.body[0].expression.operator;
const value = code(settings.width, settings.height);
assert.equal(op, '*');
assert.equal(value, 45);
console.log(JSON.stringify([settings, value, op, import.meta.resolve('asset:script')]));
