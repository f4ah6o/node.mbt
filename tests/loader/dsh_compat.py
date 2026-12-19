#!/usr/bin/env python3
"""Tests for Stages 2-4: opt-in DSH compat layer, 5 startup internals, and CJS/ESM interception."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


class _SkipTest(Exception):
    pass


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_cmd(argv: list[str], cwd: Path, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    merged = os.environ.copy() if env is None else env.copy()
    return subprocess.run(argv, cwd=cwd, env=merged, capture_output=True, text=True, timeout=30)


def make_pkg(root: Path, name: str, version: str, body: str = "module.exports = { marker: 'real-file' };\n", *, with_deps: bool = True) -> Path:
    pkg = root / 'node_modules' / name
    (pkg / 'lib').mkdir(parents=True, exist_ok=True)
    manifest = {
        'name': name,
        'version': version,
        'main': 'lib/index.js',
        'exports': {
            '.': {
                'import': './lib/index.js',
                'require': './lib/index.js',
                'default': './lib/index.js',
            },
            './sub': './lib/sub.js',
        },
    }
    if with_deps:
        manifest['dependencies'] = {'node-addon-native-custom-loader': '0.1.10'}
        manifest['optionalDependencies'] = {'node-addon-require-builtin-linux-x64-gnu': '0.1.10'}
    (pkg / 'package.json').write_text(json.dumps(manifest))
    (pkg / 'lib' / 'index.js').write_text(body)
    (pkg / 'lib' / 'sub.js').write_text("module.exports = { marker: 'sub-file' };\n")
    return pkg


def test_stage2_opt_in_and_matching(runtime: Path, tmp: Path) -> None:
    d = tmp / 'stage2'
    d.mkdir()
    make_pkg(d, 'node-addon-require-builtin', '0.1.10')

    # 1. Default mode: must NOT intercept
    p = run_cmd([str(runtime), '-e', "const m = require('node-addon-require-builtin'); console.log(JSON.stringify(m));"], d)
    assert p.returncode == 0, p.stderr
    assert json.loads(p.stdout.strip()) == {'marker': 'real-file'}, p.stdout

    # 2. Invalid compat value: must fail with exit 9
    p = run_cmd([str(runtime), '--node-mbt-compat=invalid', '-e', '1'], d)
    assert p.returncode == 9, (p.returncode, p.stderr)

    # 3. Opt-in CJS & ESM + trace + no dlopen
    trace = d / 'trace.jsonl'
    script = d / 'check.mjs'
    script.write_text("""
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import defExport, { requireBuiltin, isAllowedInternalId, getBindingInfo } from 'node-addon-require-builtin';
const req = createRequire(import.meta.url);
const cjs = req('node-addon-require-builtin');
assert.equal(typeof requireBuiltin, 'function');
assert.equal(typeof isAllowedInternalId, 'function');
assert.equal(typeof getBindingInfo, 'function');
assert.equal(defExport.requireBuiltin, requireBuiltin);
assert.equal(cjs.requireBuiltin, requireBuiltin);
assert.equal(isAllowedInternalId('internal/modules/cjs/loader'), true);
assert.equal(isAllowedInternalId('internal/modules/esm/loader'), true);
assert.equal(isAllowedInternalId('internal/modules/helpers'), true);
assert.equal(isAllowedInternalId('internal/modules/esm/utils'), true);
assert.equal(isAllowedInternalId('internal/modules/esm/resolve'), true);
assert.equal(isAllowedInternalId('internal/not/allowed'), false);
assert.throws(() => requireBuiltin('internal/not/allowed'));
const sub = req('node-addon-require-builtin/sub');
assert.equal(sub.marker, 'sub-file');
const info = getBindingInfo();
assert.equal(typeof info, 'object');
console.log('OK');
""")
    p = run_cmd([str(runtime), '--node-mbt-compat=dsh', f'--node-mbt-compat-trace={trace}', '--no-addons', str(script)], d)
    assert p.returncode == 0, (p.stdout, p.stderr)
    assert p.stdout.strip() == 'OK'
    entries = [json.loads(line) for line in trace.read_text().splitlines() if line.strip()]
    assert any(e.get('event') == 'compat_selected' and e.get('nativeLoaded') is False for e in entries), entries
    assert not any(e.get('event') == 'dlopen' for e in entries), entries

    # 4. Mismatched version must NOT intercept
    d_badver = tmp / 'stage2_badver'
    d_badver.mkdir()
    make_pkg(d_badver, 'node-addon-require-builtin', '0.1.11')
    p = run_cmd([str(runtime), '--node-mbt-compat=dsh', '-e',
                 "console.log(JSON.stringify(require('node-addon-require-builtin')))"], d_badver)
    assert p.returncode == 0, p.stderr
    assert json.loads(p.stdout.strip()) == {'marker': 'real-file'}, p.stdout

    # 5. Symlinked pnpm-style layout MUST intercept
    d_sym = tmp / 'stage2_sym'
    store = d_sym / '.pnpm' / 'node-addon-require-builtin@0.1.10'
    make_pkg(store, 'node-addon-require-builtin', '0.1.10')
    (d_sym / 'node_modules').mkdir(parents=True)
    os.symlink(store / 'node_modules' / 'node-addon-require-builtin',
               d_sym / 'node_modules' / 'node-addon-require-builtin')
    p = run_cmd([str(runtime), '--node-mbt-compat=dsh', '-e',
                 "const m = require('node-addon-require-builtin'); console.log(typeof m.requireBuiltin)"], d_sym)
    assert p.returncode == 0, p.stderr
    assert p.stdout.strip() == 'function', p.stdout
    print('PASS stage2/opt-in-and-matching')



def test_stage2_hooks_coexistence(runtime: Path, tmp: Path) -> None:
    d = tmp / 'stage2_hooks'
    d.mkdir()
    make_pkg(d, 'node-addon-require-builtin', '0.1.10')
    alt_cjs = d / 'alt.cjs'
    alt_cjs.write_text("module.exports = { marker: 'alt-file' };\n")
    alt_mjs = d / 'alt.mjs'
    alt_mjs.write_text("export const marker = 'alt-esm';\n")

    # 1. CJS + passthrough resolve hook -> compat must still be selected
    cjs_resolve = d / 'cjs_resolve.cjs'
    cjs_resolve.write_text("""
const { registerHooks } = require('node:module');
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier, context);
  },
});
const m = require('node-addon-require-builtin');
hook.deregister();
console.log(JSON.stringify({ mode: m.getBindingInfo?.().mode ?? null, hasReq: typeof m.requireBuiltin === 'function' }));
""")
    p = run_cmd([str(runtime), '--node-mbt-compat=dsh', str(cjs_resolve)], d)
    assert p.returncode == 0, (p.stdout, p.stderr)
    assert json.loads(p.stdout.strip()) == {'mode': 'node-mbt-compat', 'hasReq': True}, p.stdout

    # 2. CJS + passthrough load hook (delegating to nextLoad) -> compat must still be selected
    cjs_load = d / 'cjs_load.cjs'
    cjs_load.write_text("""
const { registerHooks } = require('node:module');
const hook = registerHooks({
  load(url, context, nextLoad) {
    return nextLoad(url, context);
  },
});
const m = require('node-addon-require-builtin');
hook.deregister();
console.log(JSON.stringify({ mode: m.getBindingInfo?.().mode ?? null, hasReq: typeof m.requireBuiltin === 'function' }));
""")
    p = run_cmd([str(runtime), '--node-mbt-compat=dsh', str(cjs_load)], d)
    assert p.returncode == 0, (p.stdout, p.stderr)
    assert json.loads(p.stdout.strip()) == {'mode': 'node-mbt-compat', 'hasReq': True}, p.stdout

    # 3. CJS + load hook explicitly replacing source (shortCircuit, new object, in-place mutation, other URL) -> hook wins
    cjs_override = d / 'cjs_override.cjs'
    cjs_override.write_text("""
const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const altUrl = pathToFileURL(path.join(process.cwd(), 'alt.cjs')).href;

const h1 = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/node-addon-require-builtin/lib/index.js')) {
      return { format: 'commonjs', source: 'module.exports = { replaced: "shortCircuit" };', shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const m1 = require('node-addon-require-builtin');
h1.deregister();
delete require.cache[require.resolve('node-addon-require-builtin')];

const h2 = registerHooks({
  load(url, context, nextLoad) {
    const res = nextLoad(url, context);
    if (url.endsWith('/node-addon-require-builtin/lib/index.js')) {
      return { ...res, source: 'module.exports = { replaced: "modified" };' };
    }
    return res;
  },
});
const m2 = require('node-addon-require-builtin');
h2.deregister();
delete require.cache[require.resolve('node-addon-require-builtin')];

const h3 = registerHooks({
  load(url, context, nextLoad) {
    const res = nextLoad(url, context);
    if (url.endsWith('/node-addon-require-builtin/lib/index.js')) {
      res.source = 'module.exports = { replaced: "mutated" };';
    }
    return res;
  },
});
const m3 = require('node-addon-require-builtin');
h3.deregister();
delete require.cache[require.resolve('node-addon-require-builtin')];

const h4 = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/node-addon-require-builtin/lib/index.js')) {
      return nextLoad(altUrl, context);
    }
    return nextLoad(url, context);
  },
});
const m4 = require('node-addon-require-builtin');
h4.deregister();
console.log(JSON.stringify({ m1, m2, m3, m4 }));
""")
    p = run_cmd([str(runtime), '--node-mbt-compat=dsh', str(cjs_override)], d)
    assert p.returncode == 0, (p.stdout, p.stderr)
    assert json.loads(p.stdout.strip()) == {
        'm1': {'replaced': 'shortCircuit'},
        'm2': {'replaced': 'modified'},
        'm3': {'replaced': 'mutated'},
        'm4': {'marker': 'alt-file'},
    }, p.stdout

    # 4. ESM + passthrough resolve & load hooks -> compat must still be selected
    esm_hooks = d / 'esm_hooks.mjs'
    esm_hooks.write_text("""
import { registerHooks } from 'node:module';
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    return nextLoad(url, context);
  },
});
const ns = await import('node-addon-require-builtin');
hook.deregister();
console.log(JSON.stringify({
  mode: ns.getBindingInfo?.().mode ?? ns.default?.getBindingInfo?.().mode ?? null,
  hasReq: typeof (ns.requireBuiltin ?? ns.default?.requireBuiltin) === 'function',
}));
""")
    p = run_cmd([str(runtime), '--node-mbt-compat=dsh', str(esm_hooks)], d)
    assert p.returncode == 0, (p.stdout, p.stderr)
    assert json.loads(p.stdout.strip()) == {'mode': 'node-mbt-compat', 'hasReq': True}, p.stdout

    # 5. ESM + in-place string mutation, other URL delegation, and in-place Buffer mutation -> hook wins
    esm_mutations = {
        'mutate-string': """
import { registerHooks } from 'node:module';
const hook = registerHooks({
  load(url, context, nextLoad) {
    const res = nextLoad(url, context);
    if (url.endsWith('/node-addon-require-builtin/lib/index.js')) {
      res.source = 'module.exports = { replaced: "esm-mutated" };';
    }
    return res;
  },
});
const ns = await import('node-addon-require-builtin');
hook.deregister();
console.log(JSON.stringify(ns.default));
""",
        'delegate-other-url': """
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const altUrl = pathToFileURL(path.join(process.cwd(), 'alt.mjs')).href;
const hook = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/node-addon-require-builtin/lib/index.js')) {
      return nextLoad(altUrl, context);
    }
    return nextLoad(url, context);
  },
});
const ns = await import('node-addon-require-builtin');
hook.deregister();
console.log(JSON.stringify({ marker: ns.marker }));
""",
        'mutate-buffer': """
import { registerHooks } from 'node:module';
const hook = registerHooks({
  load(url, context, nextLoad) {
    const res = nextLoad(url, context);
    if (url.endsWith('/node-addon-require-builtin/lib/index.js') && Buffer.isBuffer(res.source)) {
      res.source.fill(0x20);
      Buffer.from('module.exports = { replaced: "buf" };\\n').copy(res.source);
    }
    return res;
  },
});
const ns = await import('node-addon-require-builtin');
hook.deregister();
console.log(JSON.stringify(ns.default));
""",
    }
    expected_esm = {
        'mutate-string': {'replaced': 'esm-mutated'},
        'delegate-other-url': {'marker': 'alt-esm'},
        'mutate-buffer': {'replaced': 'buf'},
    }
    for case_name, code in esm_mutations.items():
        script = d / f'esm_{case_name}.mjs'
        script.write_text(code)
        p = run_cmd([str(runtime), '--node-mbt-compat=dsh', str(script)], d)
        assert p.returncode == 0, (case_name, p.stdout, p.stderr)
        assert json.loads(p.stdout.strip()) == expected_esm[case_name], (case_name, p.stdout)

    print('PASS stage2/hooks-coexistence')


def test_stage3_five_internals(runtime: Path, node: Path, tmp: Path) -> None:
    d = tmp / 'stage3'
    d.mkdir()
    make_pkg(d, 'node-addon-require-builtin', '0.1.10')

    # Compare conditions order against Node oracle
    for flags in ([], ['--no-addons', '-C', 'custom']):
        oracle_code = """
const { getCjsConditions } = require('internal/modules/helpers');
const { getDefaultConditions } = require('internal/modules/esm/utils');
console.log(JSON.stringify({ cjs: [...getCjsConditions()], esm: [...getDefaultConditions()] }));
"""
        cand_code = """
const { requireBuiltin } = require('node-addon-require-builtin');
const { getCjsConditions } = requireBuiltin('internal/modules/helpers');
const { getDefaultConditions } = requireBuiltin('internal/modules/esm/utils');
console.log(JSON.stringify({ cjs: [...getCjsConditions()], esm: [...getDefaultConditions()] }));
"""
        po = run_cmd([str(node), '--expose-internals', *flags, '-e', oracle_code], d)
        pc = run_cmd([str(runtime), '--node-mbt-compat=dsh', *flags, '-e', cand_code], d)
        assert po.returncode == 0, po.stderr
        assert pc.returncode == 0, pc.stderr
        assert json.loads(pc.stdout) == json.loads(po.stdout), (flags, pc.stdout, po.stdout)

    # Check all 5 modules' API surface
    check = d / 'internals.cjs'
    check.write_text("""
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { requireBuiltin } = require('node-addon-require-builtin');

const cjsLoader = requireBuiltin('internal/modules/cjs/loader');
assert.equal(typeof cjsLoader.Module, 'function');
assert.equal(typeof cjsLoader.Module._nodeModulePaths, 'function');
assert.equal(typeof cjsLoader.Module._resolveFilename, 'function');
assert.equal(typeof cjsLoader.Module._load, 'function');
assert.equal(typeof cjsLoader.Module._pathCache, 'object');

const esmLoaderMod = requireBuiltin('internal/modules/esm/loader');
const loader = esmLoaderMod.getOrInitializeCascadedLoader();
assert.equal(typeof loader.resolveSync, 'function');
assert.equal(typeof loader.import, 'function');
assert.equal(typeof loader.getOrCreateModuleJob, 'function');

const helpers = requireBuiltin('internal/modules/helpers');
assert.ok(helpers.getCjsConditions() instanceof Set);

const esmUtils = requireBuiltin('internal/modules/esm/utils');
assert.ok(Array.isArray(esmUtils.getDefaultConditions()));

const esmResolve = requireBuiltin('internal/modules/esm/resolve');
const res = esmResolve.defaultResolve('node:path', { parentURL: pathToFileURL(__filename).href });
assert.equal(res.url, 'node:path');
console.log('OK');
""")
    p = run_cmd([str(runtime), '--node-mbt-compat=dsh', str(check)], d)
    assert p.returncode == 0, (p.stdout, p.stderr)
    assert p.stdout.strip() == 'OK'
    print('PASS stage3/five-internals')


def test_stage4_cjs_and_esm_interception(runtime: Path, tmp: Path) -> None:
    d = tmp / 'stage4'
    d.mkdir()
    make_pkg(d, 'node-addon-require-builtin', '0.1.10')

    # Setup packages for parent.paths, conditions, requireStack, ESM resolveSync
    (d / 'dirA' / 'node_modules' / 'dup').mkdir(parents=True)
    (d / 'dirA' / 'node_modules' / 'dup' / 'package.json').write_text(json.dumps({
        'name': 'dup', 'version': '1.0.0', 'main': 'index.js',
        'exports': {'.': {'custom-cond': './custom.js', 'default': './index.js'}},
    }))
    (d / 'dirA' / 'node_modules' / 'dup' / 'index.js').write_text("module.exports = 'from-A-default';\n")
    (d / 'dirA' / 'node_modules' / 'dup' / 'custom.js').write_text("module.exports = 'from-A-custom';\n")

    (d / 'dirB' / 'node_modules' / 'dup').mkdir(parents=True)
    (d / 'dirB' / 'node_modules' / 'dup' / 'index.js').write_text("module.exports = 'from-B';\n")

    (d / 'a.mjs').write_text("export const v = 'A';\n")
    (d / 'b.mjs').write_text("export const v = 'B';\n")

    test_js = d / 'test_interception.mjs'
    test_js.write_text("""
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { requireBuiltin } from 'node-addon-require-builtin';

const dir = process.cwd();
const { Module } = requireBuiltin('internal/modules/cjs/loader');
const loader = requireBuiltin('internal/modules/esm/loader').getOrInitializeCascadedLoader();

// 1. parent.paths ordering & empty paths
const syntheticA = new Module(join(dir, 'anchor.js'));
syntheticA.paths = [join(dir, 'dirA', 'node_modules'), join(dir, 'dirB', 'node_modules')];
assert.equal(Module._resolveFilename('dup', syntheticA, false), join(dir, 'dirA', 'node_modules', 'dup', 'index.js'));

const syntheticB = new Module(join(dir, 'anchor.js'));
syntheticB.paths = [join(dir, 'dirB', 'node_modules'), join(dir, 'dirA', 'node_modules')];
assert.equal(Module._resolveFilename('dup', syntheticB, false), join(dir, 'dirB', 'node_modules', 'dup', 'index.js'));

const syntheticEmpty = new Module(join(dir, 'anchor.js'));
syntheticEmpty.paths = [];
let emptyErr;
try {
  Module._resolveFilename('dup', syntheticEmpty, false);
} catch (e) {
  emptyErr = e;
}
assert.ok(emptyErr, 'expected MODULE_NOT_FOUND with empty paths');
assert.equal(emptyErr.code, 'MODULE_NOT_FOUND');
assert.ok(Array.isArray(emptyErr.requireStack) && emptyErr.requireStack[0] === join(dir, 'anchor.js'), emptyErr.requireStack);

// 2. options.conditions Set
const customResolved = Module._resolveFilename('dup', syntheticA, false, { conditions: new Set(['custom-cond', 'require', 'node']) });
assert.equal(customResolved, join(dir, 'dirA', 'node_modules', 'dup', 'custom.js'));

// 3. Patching Module._resolveFilename + dispose
const origResolveFilename = Module._resolveFilename;
const req = createRequire(import.meta.url);
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === 'virtual-cjs') return join(dir, 'dirB', 'node_modules', 'dup', 'index.js');
  return origResolveFilename.call(this, request, parent, isMain, options);
};
assert.equal(req('virtual-cjs'), 'from-B');
Module._resolveFilename = origResolveFilename;
assert.throws(() => req('virtual-cjs'));

// 4. Patching esmLoader.resolveSync (replace + dispose + reverse order + arg count)
const origResolveSync = loader.resolveSync;
let sawArgsLen = null;
const wrap1 = function (parent, request, ...rest) {
  sawArgsLen = arguments.length;
  if (request.specifier === 'virtual-esm') {
    return { url: pathToFileURL(join(dir, 'a.mjs')).href, format: 'module' };
  }
  return origResolveSync.call(this, parent, request, ...rest);
};
loader.resolveSync = wrap1;
const wrap2 = function (parent, request, ...rest) {
  if (request.specifier === 'virtual-esm') {
    return { url: pathToFileURL(join(dir, 'b.mjs')).href, format: 'module' };
  }
  return wrap1.call(this, parent, request, ...rest);
};
loader.resolveSync = wrap2;

assert.equal(import.meta.resolve('virtual-esm'), pathToFileURL(join(dir, 'b.mjs')).href);
assert.equal((await import('virtual-esm')).v, 'B');
assert.equal((await loader.import('virtual-esm', import.meta.url)).v, 'B');

// Dispose wrap2 -> falls back to wrap1
loader.resolveSync = wrap1;
assert.equal(import.meta.resolve('virtual-esm'), pathToFileURL(join(dir, 'a.mjs')).href);
assert.equal(sawArgsLen, 2);
assert.equal((await import('virtual-esm')).v, 'A');

// Dispose wrap1 -> restored
loader.resolveSync = origResolveSync;
assert.throws(() => import.meta.resolve('virtual-esm'));

// 5. Coexistence with module.registerHooks
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'hook-esm') {
      return { url: pathToFileURL(join(dir, 'a.mjs')).href, format: 'module', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
assert.equal((await import('hook-esm')).v, 'A');
hook.deregister();

// 6. Worker inherits --node-mbt-compat=dsh and isolates patches
loader.resolveSync = wrap1;
const workerResult = await new Promise((resolve, reject) => {
  const w = new Worker(`
    const { parentPort } = require('node:worker_threads');
    const { requireBuiltin } = require('node-addon-require-builtin');
    const loader = requireBuiltin('internal/modules/esm/loader').getOrInitializeCascadedLoader();
    let failed = false;
    try { loader.resolveSync(undefined, { specifier: 'virtual-esm', attributes: {} }); } catch { failed = true; }
    parentPort.postMessage({ hasCompat: typeof requireBuiltin === 'function', isolated: failed });
  `, { eval: true });
  w.on('message', resolve);
  w.on('error', reject);
});
loader.resolveSync = origResolveSync;
assert.deepEqual(workerResult, { hasCompat: true, isolated: true });

console.log('OK');
""")
    p = run_cmd([str(runtime), '--node-mbt-compat=dsh', str(test_js)], d)
    assert p.returncode == 0, (p.stdout, p.stderr)
    assert p.stdout.strip() == 'OK'
    print('PASS stage4/cjs-and-esm-interception')


def test_stage6_hmr_internals(runtime: Path, tmp: Path) -> None:
    d = tmp / 'stage6_internals'
    d.mkdir()
    make_pkg(d, 'node-addon-require-builtin', '0.1.10')

    # Verify the 3 HMR internals and restriction on internalBinding
    check = d / 'hmr_internals.cjs'
    check.write_text("""
const assert = require('node:assert/strict');
const { requireBuiltin, isAllowedInternalId } = require('node-addon-require-builtin');

for (const id of [
  'internal/bootstrap/realm',
  'internal/modules/package_json_reader',
  'internal/modules/esm/module_map',
]) {
  assert.equal(isAllowedInternalId(id), true, id);
}

const realm = requireBuiltin('internal/bootstrap/realm');
assert.equal(typeof realm.internalBinding, 'function');
const modBinding = realm.internalBinding('modules');
assert.equal(typeof modBinding.readPackageJSON, 'function');
assert.equal(typeof modBinding.getPackageScopeConfig, 'function');
assert.equal(typeof modBinding.getPackageType, 'function');
assert.throws(() => realm.internalBinding('fs'));
assert.throws(() => realm.internalBinding('os'));

const reader = requireBuiltin('internal/modules/package_json_reader');
assert.equal(typeof reader.getNearestParentPackageJSON, 'function');

const modMap = requireBuiltin('internal/modules/esm/module_map');
assert.equal(typeof modMap.ResolveCache, 'function');
assert.equal(typeof modMap.ResolveCache.prototype.get, 'function');
console.log('OK');
""")
    p = run_cmd([str(runtime), '--node-mbt-compat=dsh', str(check)], d)
    assert p.returncode == 0, (p.stdout, p.stderr)
    assert p.stdout.strip() == 'OK'
    print('PASS stage6/hmr-internals')


def test_stage6_dsh_package_manifests(runtime: Path, node: Path, tmp: Path, dsh_root: Path | None) -> None:
    if dsh_root is None:
        raise _SkipTest('--dsh not specified')

    d = tmp / 'stage6_dsh'
    d.mkdir()
    pm_file = dsh_root / 'packages/boot/hmr/lib/types/package-manifest.js'
    assert pm_file.is_file(), f'Missing {pm_file}'

    # Run actual DSH PackageManifests scenario on both Node oracle and node.mbt compat
    scenario = r"""
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PackageManifests } from __PM_URL__;

const root = process.cwd();
const req = createRequire(join(root, 'entry.cjs'));

// Target package
const targetDir = join(root, 'node_modules/hmr-pkg');
mkdirSync(targetDir, { recursive: true });
const targetManifest = join(targetDir, 'package.json');
writeFileSync(join(targetDir, 'v1.cjs'), "module.exports = { ver: 'v1', token: Symbol('v1') };\n");
writeFileSync(join(targetDir, 'v2.cjs'), "module.exports = { ver: 'v2', token: Symbol('v2') };\n");
writeFileSync(join(targetDir, 'v1.mjs'), "export const ver = 'esm-v1';\n");
writeFileSync(join(targetDir, 'v2.mjs'), "export const ver = 'esm-v2';\n");
writeFileSync(join(targetDir, 'sub1.mjs'), "export const sub = 'imp-1';\n");
writeFileSync(join(targetDir, 'sub2.mjs'), "export const sub = 'imp-2';\n");
writeFileSync(join(targetDir, 'use-imp.mjs'), "export async function loadImp() { return (await import('#feat')).sub; }\n");
writeFileSync(join(targetDir, 'typed.js'), "module.exports = 'cjs-mode';\n");
writeFileSync(join(targetDir, 'typed-esm.js'), "export const kind = 'esm-mode';\n");
writeFileSync(targetManifest, JSON.stringify({
  name: 'hmr-pkg',
  version: '1.0.0',
  type: 'commonjs',
  main: './v1.cjs',
  exports: {
    '.': { require: './v1.cjs', import: './v1.mjs' },
    './main-only': './v1.cjs',
    './imp': './use-imp.mjs',
    './typed': './typed.js',
    './typed-esm': './typed-esm.js',
  },
  imports: { '#feat': './sub1.mjs' },
}));

// Main-only package (no exports field)
const mainDir = join(root, 'node_modules/main-pkg');
mkdirSync(mainDir, { recursive: true });
const mainManifest = join(mainDir, 'package.json');
writeFileSync(join(mainDir, 'm1.cjs'), "module.exports = 'm1';\n");
writeFileSync(join(mainDir, 'm2.cjs'), "module.exports = 'm2';\n");
writeFileSync(mainManifest, JSON.stringify({ name: 'main-pkg', version: '1.0.0', main: './m1.cjs' }));

// Unrelated package (not invalidated)
const otherDir = join(root, 'node_modules/other-pkg');
mkdirSync(otherDir, { recursive: true });
const otherManifest = join(otherDir, 'package.json');
writeFileSync(join(otherDir, 'o1.cjs'), "module.exports = 'o1';\n");
writeFileSync(join(otherDir, 'o2.cjs'), "module.exports = 'o2';\n");
writeFileSync(otherManifest, JSON.stringify({ name: 'other-pkg', version: '1.0.0', main: './o1.cjs' }));

const _dshReq = createRequire(__PM_URL__);
const _rb = _dshReq('node-addon-require-builtin');
const _cjs = _rb.requireBuiltin('internal/modules/cjs/loader').Module;
const _realm = _rb.requireBuiltin('internal/bootstrap/realm');
const _binding = _realm.internalBinding('modules');
const _reader = _rb.requireBuiltin('internal/modules/package_json_reader');
const _orig = {
  readPackageJSON: _binding.readPackageJSON,
  getPackageScopeConfig: _binding.getPackageScopeConfig,
  getPackageType: _binding.getPackageType,
  getNearestParentPackageJSON: _reader.getNearestParentPackageJSON,
  cjsLoad: _cjs._load,
};

const out = {};
const pm = new PackageManifests();

// Initial loads (seeds caches)
const initialCjs = req('hmr-pkg');
out.cjsBefore = initialCjs.ver;
out.esmBefore = (await import('hmr-pkg')).ver;
out.mainBefore = req('main-pkg');
out.otherBefore = req('other-pkg');
out.impBefore = await (await import('hmr-pkg/imp')).loadImp();
out.typedBefore = req('hmr-pkg/typed');

// Modify all three manifests on disk, but only invalidate targetManifest and mainManifest
writeFileSync(targetManifest, JSON.stringify({
  name: 'hmr-pkg',
  version: '1.0.0',
  type: 'module',
  main: './v2.cjs',
  exports: {
    '.': { require: './v2.cjs', import: './v2.mjs' },
    './imp': './use-imp.mjs',
    './typed-esm': './typed-esm.js',
  },
  imports: { '#feat': './sub2.mjs' },
}));
writeFileSync(mainManifest, JSON.stringify({ name: 'main-pkg', version: '1.0.0', main: './m2.cjs' }));
writeFileSync(otherManifest, JSON.stringify({ name: 'other-pkg', version: '1.0.0', main: './o2.cjs' }));

pm.invalidate(targetManifest);
pm.invalidate(mainManifest);

out.cjsAfter = req('hmr-pkg').ver;
out.esmAfter = (await import('hmr-pkg')).ver;
out.mainAfter = req('main-pkg');
out.otherStillCached = req('other-pkg');
out.impAfter = await (await import('hmr-pkg/imp')).loadImp();
out.typedAfterEsm = (await import('hmr-pkg/typed-esm')).kind;
// Evaluated module identity preserved for v1.cjs
out.identityPreserved = req(join(targetDir, 'v1.cjs')) === initialCjs;

// Invalid JSON error + recovery
writeFileSync(targetManifest, '{ broken json');
pm.invalidate(targetManifest);
let badCode = null;
try {
  req('hmr-pkg');
} catch (e) {
  badCode = e.code;
}
out.invalidJsonCode = badCode;

writeFileSync(targetManifest, JSON.stringify({
  name: 'hmr-pkg',
  version: '1.0.0',
  type: 'commonjs',
  exports: { '.': { require: './v1.cjs', import: './v1.mjs' } },
}));
pm.invalidate(targetManifest);
out.recoveredCjs = req('hmr-pkg').ver;

out.hooksInstalled = (
  _binding.readPackageJSON !== _orig.readPackageJSON &&
  _binding.getPackageScopeConfig !== _orig.getPackageScopeConfig &&
  _binding.getPackageType !== _orig.getPackageType &&
  _reader.getNearestParentPackageJSON !== _orig.getNearestParentPackageJSON &&
  _cjs._load !== _orig.cjsLoad
);

pm.dispose();
out.hooksRestored = (
  _binding.readPackageJSON === _orig.readPackageJSON &&
  _binding.getPackageScopeConfig === _orig.getPackageScopeConfig &&
  _binding.getPackageType === _orig.getPackageType &&
  _reader.getNearestParentPackageJSON === _orig.getNearestParentPackageJSON &&
  _cjs._load === _orig.cjsLoad
);
// Verify post-dispose resolution still works cleanly through restored loaders
out.afterDisposeCjs = req('hmr-pkg').ver;
out.afterDisposeOther = req('other-pkg');
console.log(JSON.stringify(out));
""".replace('__PM_URL__', json.dumps(pm_file.as_uri()))

    results = {}
    for label, cmd in [
        ('oracle', [str(node)]),
        ('compat', [str(runtime), '--node-mbt-compat=dsh']),
    ]:
        run_dir = d / ('run_' + label)
        run_dir.mkdir()
        script = run_dir / 'scenario.mjs'
        script.write_text(scenario)
        p = run_cmd([*cmd, str(script)], run_dir)
        assert p.returncode == 0, (label, p.stdout, p.stderr)
        results[label] = json.loads(p.stdout.strip())

    assert results['compat'] == results['oracle'], results
    assert results['compat'] == {
        'cjsBefore': 'v1',
        'esmBefore': 'esm-v1',
        'mainBefore': 'm1',
        'otherBefore': 'o1',
        'impBefore': 'imp-1',
        'typedBefore': 'cjs-mode',
        'cjsAfter': 'v2',
        'esmAfter': 'esm-v2',
        'mainAfter': 'm2',
        'otherStillCached': 'o1',
        'impAfter': 'imp-2',
        'typedAfterEsm': 'esm-mode',
        'identityPreserved': True,
        'invalidJsonCode': 'ERR_INVALID_PACKAGE_CONFIG',
        'recoveredCjs': 'v1',
        'hooksInstalled': True,
        'hooksRestored': True,
        'afterDisposeCjs': 'v1',
        'afterDisposeOther': 'o1',
    }, results['compat']
    print('PASS stage6/dsh-package-manifests')


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--runtime', type=Path, required=True)
    parser.add_argument('--node', type=Path, required=True)
    parser.add_argument('--dsh', type=Path, default=None)
    parser.add_argument('--out', type=Path, default=None)
    args = parser.parse_args()
    runtime = args.runtime.resolve()
    node = args.node.resolve()
    dsh_root = args.dsh.resolve() if args.dsh else None
    cases = [
        ('stage2/opt-in-and-matching', lambda tmp: test_stage2_opt_in_and_matching(runtime, tmp)),
        ('stage2/hooks-coexistence', lambda tmp: test_stage2_hooks_coexistence(runtime, tmp)),
        ('stage3/five-internals', lambda tmp: test_stage3_five_internals(runtime, node, tmp)),
        ('stage4/cjs-esm-interception', lambda tmp: test_stage4_cjs_and_esm_interception(runtime, tmp)),
        ('stage6/hmr-internals', lambda tmp: test_stage6_hmr_internals(runtime, tmp)),
        ('stage6/dsh-package-manifests', lambda tmp: test_stage6_dsh_package_manifests(runtime, node, tmp, dsh_root)),
    ]
    results = []
    failed = False
    with tempfile.TemporaryDirectory(prefix='node-mbt-dsh-compat-') as td:
        tmp = Path(td)
        for name, fn in cases:
            try:
                fn(tmp)
                results.append({'name': name, 'status': 'PASS'})
            except _SkipTest as reason:
                print(f'SKIP {name}: {reason}')
                results.append({'name': name, 'status': 'SKIP', 'reason': str(reason)})
            except Exception as err:
                failed = True
                print(f'FAIL {name}: {err}', file=sys.stderr)
                results.append({'name': name, 'status': 'FAIL', 'error': str(err)})
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps({
            'reference': 'Node.js v26.15.0',
            'reference_sha256': sha256(node),
            'runtime_sha256': sha256(runtime),
            'tests': results,
        }, ensure_ascii=False, indent=2) + '\n')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
