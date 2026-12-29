import { parse } from '@tools/js';
import style from '@tools/css';
import yaml from 'config-file';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const config = yaml.parse('size: 16\nselector: "#app"\n');
const tree = parse('const limit = 3 * 5;', { ecmaVersion: 2024 });
const css = style.parse(config.selector + ' { color: teal; }');
css.first.append({ prop: 'font-size', value: config.size + 'px' });
console.log(tree.body[0].declarations[0].init.operator, css.toString());
console.log(import.meta.resolve('@tools/js').endsWith('/acorn.mjs'),
            require.resolve('@tools/js').endsWith('/acorn.js'));
// This package exists on disk under its ordinary name. Only its alias
// belongs to the application's declared dependency set.
try { await import('acorn'); }
catch (err) { console.log(err.code); }
