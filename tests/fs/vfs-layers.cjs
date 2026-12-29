// Flags: --experimental-vfs
'use strict';
const assert = require('node:assert/strict');
const { ComposableProvider, MemoryProvider, create, registerProvider } = require('node:vfs');
const { O_CREAT, O_WRONLY, O_EXCL } = require('node:fs').constants;

async function main() {
  assert.throws(() => new ComposableProvider([]), { code: 'ERR_OUT_OF_RANGE' });
  assert.throws(() => new ComposableProvider([{}]), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(() => registerProvider({ name: 'bad' }), { code: 'ERR_INVALID_ARG_TYPE' });
  const upper = new MemoryProvider();
  const middle = new MemoryProvider();
  const lower = new MemoryProvider();
  lower.mkdirSync('/docs/sub', { recursive: true });
  lower.writeFileSync('/docs/sub/x', 'original');
  lower.writeFileSync('/docs/shared', 'lower');
  lower.writeFileSync('/docs/old', 'hidden');
  lower.setReadOnly();
  middle.mkdirSync('/docs');
  middle.writeFileSync('/docs/shared', 'middle');
  middle.setReadOnly();
  const list = [upper, middle, lower];
  const layers = new ComposableProvider(list);
  list.pop();
  layers.providers.shift();
  assert.equal(layers.providers.length, 3);
  const view = create(layers, { emitExperimentalWarning: false });
  assert.equal(view.readFileSync('docs/shared', 'utf8'), 'middle');
  assert.throws(() => view.openSync('/docs/shared', O_CREAT | O_WRONLY | O_EXCL),
                { code: 'EEXIST' });
  assert.equal(upper.existsSync('/docs'), false);
  const fd = view.openSync('docs/sub/x', O_WRONLY);
  view.writeSync(fd, Buffer.from('X'), 0, 1, 2);
  view.closeSync(fd);
  assert.equal(view.readFileSync('docs/sub/x', 'utf8'), 'orXginal');
  assert.equal(lower.readFileSync('docs/sub/x', 'utf8'), 'original');
  await view.promises.unlink('docs/old');
  await view.promises.link('docs/shared', '/hard');
  await view.promises.appendFile('hard', '!');
  assert.equal(view.readFileSync('docs/shared', 'utf8'), 'middle!');
  assert.equal(middle.readFileSync('docs/shared', 'utf8'), 'middle');
  view.renameSync('/docs', '/new');
  assert.equal(view.existsSync('/docs'), false);
  assert.equal(view.existsSync('/new/old'), false);
  assert.equal(lower.existsSync('/docs/old'), true);
  view.mkdirSync('/docs');
  assert.deepEqual(view.readdirSync('/docs'), []);
  const names = await view.promises.readdir('/', { withFileTypes: true, recursive: true });
  console.log(names.map(entry => entry.parentPath + ':' + entry.name).join(','));
  upper.setReadOnly();
  assert.throws(() => view.chmodSync('/new/shared', 0o600), { code: 'EROFS' });
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
