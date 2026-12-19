'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const [, , cmd, file] = process.argv;
const source = `
type Item = { id: number; text: string };
const items: Item[] = [{ id: 1, text: "日本語" }, { id: 2, text: "café" }];
function element(tag: string, props: object, ...children: unknown[]) {
  return { tag, props, children };
}
export const list = <ul className="test">{items.map(item =>
  <li key={item.id}>{item.text}</li>
)}</ul>;
export const total: number = items.reduce((sum, { id }) => sum + id, 0);
`;

async function compile() {
  const swc = require('@swc/wasm');
  const parser = { syntax: 'typescript', tsx: true };
  const ast = swc.parseSync(source, parser);
  assert.equal(ast.type, 'Module');
  const printed = swc.printSync(ast).code;
  assert.ok(printed.includes('type Item'));
  const output = await swc.transform(source, {
    filename: 'items.tsx', sourceMaps: true, module: { type: 'commonjs' },
    jsc: { target: 'es2020', parser, transform: { react: { runtime: 'classic', pragma: 'element' } } }
  });
  const map = JSON.parse(output.map);
  assert.deepEqual(map.sourcesContent, [source]);
  assert.deepEqual(map.sources, ['items.tsx']);
  assert.ok(map.mappings.length);
  const compact = swc.minifySync(output.code, { compress: true, mangle: true });
  assert.ok(compact.code.length < output.code.length);
  let diagnostic;
  try {
    swc.transformSync('const invalid: string = ;', { filename: 'invalid.ts', jsc: { parser } });
  } catch (error) { diagnostic = String(error); }
  assert.match(diagnostic, /Expression expected|Unexpected token/);
  fs.writeFileSync(file, compact.code);
  console.log(JSON.stringify({ code: output.code, map, diagnostic, printed }));
}

if (cmd === 'write') {
  compile().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  fs.copyFileSync(file, 'items.cjs');
  const { list, total } = require('./items.cjs');
  assert.equal(total, 3);
  assert.equal(list.tag, 'ul');
  assert.deepEqual(list.props, { className: 'test' });
  assert.deepEqual(list.children[0].map(x => [x.tag, x.props.key, ...x.children]),
    [['li', 1, '日本語'], ['li', 2, 'café']]);
  console.log(JSON.stringify({ list, total }));
}
