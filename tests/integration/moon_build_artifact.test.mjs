// Regression tests for scripts/moon_build_artifact.py: the Makefile must resolve
// the exact artifact produced by a single `moon build` call both in a standalone
// checkout and inside a parent `moon.work` workspace, never picking up stale
// artifacts or artifacts outside the checkout-local `_build` directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = resolve(fileURLToPath(new URL('../../scripts/moon_build_artifact.py', import.meta.url)));
const PYTHON = process.env.PYTHON || 'python3';

function makeMiniPackage(root, moduleName = 'test/node-artifact') {
  const pkg = join(root, 'pkg');
  mkdirSync(join(pkg, 'src/native'), { recursive: true });
  mkdirSync(join(pkg, 'src/runtime'), { recursive: true });
  writeFileSync(join(pkg, 'moon.mod'), `name = "${moduleName}"\nversion = "0.1.0"\nsource = "src"\n`);
  writeFileSync(join(pkg, 'src/native/moon.pkg'), 'supported_targets = "+native"\n\npkgtype(kind: "executable")\n');
  writeFileSync(join(pkg, 'src/native/main.mbt'), 'fn main {\n  println("ok-native")\n}\n');
  writeFileSync(
    join(pkg, 'src/runtime/moon.pkg'),
    'supported_targets = "+js"\n\npkgtype(kind: "executable")\n\noptions(\n  link: { "js": { "format": "iife" } },\n)\n',
  );
  writeFileSync(join(pkg, 'src/runtime/main.mbt'), 'fn main {\n  println("ok-js")\n}\n');
  return pkg;
}

function runResolver(args) {
  return spawnSync(PYTHON, [SCRIPT, ...args], { encoding: 'utf8', timeout: 180000 });
}

test('standalone build resolves native and js artifacts inside checkout-local _build', t => {
  const root = mkdtempSync(join(tmpdir(), 'node-mbt-artifact-standalone-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = makeMiniPackage(root);

  const nativeOut = join(pkg, 'dist/native-bin');
  const nativeRes = runResolver([
    '--root', pkg, '--target', 'native', '--package', 'src/native',
    '--expect-package', 'test/node-artifact/native', '--expect-package', 'native',
    '--out', nativeOut,
  ]);
  assert.equal(nativeRes.status, 0, nativeRes.stderr + nativeRes.stdout);
  assert.match(nativeRes.stdout, /Resolved native artifact:/);
  assert.ok(nativeRes.stdout.includes(join(pkg, '_build')));
  assert.equal(existsSync(nativeOut), true);
  const run = spawnSync(nativeOut, [], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.equal(run.stdout.trim(), 'ok-native');

  const jsOut = join(pkg, 'build/runtime.js');
  const jsRes = runResolver([
    '--root', pkg, '--target', 'js', '--package', 'src/runtime',
    '--expect-package', 'test/node-artifact/runtime', '--expect-package', 'runtime',
    '--out', jsOut,
  ]);
  assert.equal(jsRes.status, 0, jsRes.stderr + jsRes.stdout);
  assert.match(jsRes.stdout, /Resolved js artifact:/);
  assert.ok(jsRes.stdout.includes(join(pkg, '_build')));
  assert.equal(readFileSync(jsOut, 'utf8').includes('ok-js'), true);
});

test('workspace build resolves artifacts under member _build and never parent workspace _build', t => {
  const ws = mkdtempSync(join(tmpdir(), 'node-mbt-artifact-ws-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  mkdirSync(join(ws, 'peer/src'), { recursive: true });
  writeFileSync(join(ws, 'peer/moon.mod'), 'name = "test/peer"\nversion = "0.1.0"\nsource = "src"\n');
  writeFileSync(join(ws, 'peer/src/lib.mbt'), 'pub fn peer_ok() -> Bool { true }\n');
  const pkg = makeMiniPackage(ws);
  writeFileSync(join(ws, 'moon.work'), 'members = ["./pkg", "./peer"]\n');

  const nativeOut = join(pkg, 'dist/native-bin');
  const nativeRes = runResolver([
    '--root', pkg, '--target', 'native', '--package', 'src/native',
    '--expect-package', 'test/node-artifact/native', '--expect-package', 'native',
    '--out', nativeOut,
  ]);
  assert.equal(nativeRes.status, 0, nativeRes.stderr + nativeRes.stdout);
  assert.match(nativeRes.stdout, /Resolved native artifact:/);
  assert.ok(nativeRes.stdout.includes(join(pkg, '_build')));
  assert.equal(existsSync(join(ws, '_build')), false, 'parent workspace _build must not be used');
  const run = spawnSync(nativeOut, [], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.equal(run.stdout.trim(), 'ok-native');

  const jsOut = join(pkg, 'build/runtime.js');
  const jsRes = runResolver([
    '--root', pkg, '--target', 'js', '--package', 'src/runtime',
    '--expect-package', 'test/node-artifact/runtime', '--expect-package', 'runtime',
    '--out', jsOut,
  ]);
  assert.equal(jsRes.status, 0, jsRes.stderr + jsRes.stdout);
  assert.match(jsRes.stdout, /Resolved js artifact:/);
  assert.ok(jsRes.stdout.includes(join(pkg, '_build')));
  assert.equal(existsSync(join(ws, '_build')), false, 'parent workspace _build must not be used (js)');
  assert.equal(readFileSync(jsOut, 'utf8').includes('ok-js'), true);
});

test('stale pre-existing native artifact is moved aside and never used as the output', t => {
  const root = mkdtempSync(join(tmpdir(), 'node-mbt-artifact-stale-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = makeMiniPackage(root);
  const staleDir = join(pkg, '_build/native/release/build/native');
  mkdirSync(staleDir, { recursive: true });
  writeFileSync(join(staleDir, 'native.exe'), '#!/bin/sh\necho stale\n', { mode: 0o755 });

  const nativeOut = join(pkg, 'dist/native-bin');
  const res = runResolver([
    '--root', pkg, '--target', 'native', '--package', 'src/native',
    '--expect-package', 'test/node-artifact/native', '--expect-package', 'native',
    '--out', nativeOut,
  ]);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.equal(existsSync(join(pkg, 'build/previous-native.exe')), true);
  const run = spawnSync(nativeOut, [], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.equal(run.stdout.trim(), 'ok-native');
});

test('unexpected package selection fails closed instead of copying another artifact', t => {
  const root = mkdtempSync(join(tmpdir(), 'node-mbt-artifact-wrong-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = makeMiniPackage(root);
  const out = join(pkg, 'dist/native-bin');
  const res = runResolver([
    '--root', pkg, '--target', 'native', '--package', 'src/native',
    '--expect-package', 'wrong/package', '--out', out,
  ]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr + res.stdout, /Expected exactly 1 native artifact/);
  assert.equal(existsSync(out), false);
});
