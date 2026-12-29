// Flags: --experimental-vfs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { create, MemoryProvider, ComposableProvider, RealFSProvider } from 'node:vfs';

fs.mkdirSync('base/node_modules/pkg', { recursive: true });
fs.writeFileSync('base/node_modules/pkg/package.json', JSON.stringify({
  name: 'pkg', exports: { require: './api.cjs', import: './api.mjs' },
}));
fs.writeFileSync('base/node_modules/pkg/api.cjs', 'module.exports = 19');
fs.writeFileSync('base/node_modules/pkg/api.mjs', 'export const answer = 23');
fs.writeFileSync('base/note', 'base');
const upper = new MemoryProvider();
const lower = new RealFSProvider('base');
const view = create(new ComposableProvider([upper, lower]), { emitExperimentalWarning: false });
upper.writeFileSync('/app.mjs', "export { answer } from 'pkg'");
const root = view.mount();
try {
  const entry = pathToFileURL(root + '/app.mjs');
  const require = createRequire(entry);
  const mod = await import(entry);
  assert.equal(require('pkg') + mod.answer, 42);
  assert.equal(require.resolve('pkg'), root + '/node_modules/pkg/api.cjs');
  await fs.promises.appendFile(root + '/note', ' changed');
  assert.equal(fs.readFileSync(root + '/note', 'utf8'), 'base changed');
  assert.equal(upper.readFileSync('/note', 'utf8'), 'base changed');
  assert.equal(lower.readFileSync('/note', 'utf8'), 'base');
  await fs.promises.unlink(root + '/note');
  assert.equal(fs.existsSync(root + '/note'), false);
  assert.equal(fs.readFileSync('base/note', 'utf8'), 'base');
} finally {
  view.unmount();
}
console.log('done');
