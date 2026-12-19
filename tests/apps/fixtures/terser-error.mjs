import { minify } from 'terser';
import { readFile } from 'node:fs/promises';
try {
  await minify({ 'syntax.js': await readFile('syntax.js', 'utf8') });
} catch (error) {
  console.log(JSON.stringify([error.name, error.message, error.filename, error.line, error.col, error.pos]));
}
