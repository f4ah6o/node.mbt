import { compile } from 'svelte/compiler';
import { readFileSync, writeFileSync } from 'node:fs';
const filename = 'Counter.svelte';
const source = readFileSync(filename, 'utf8');
const result = compile(source, { filename, generate: 'server', css: 'external' });
writeFileSync('out/Counter.mjs', result.js.code);
writeFileSync('out/counter.css', result.css.code);
console.log(result.warnings.map(item => item.code).join(','));
