'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
const outside = new WebAssembly.Module(bytes);
(async () => {
  for (const wasm of [false, true]) {
    const context = vm.createContext({ bytes, outside }, { codeGeneration:{ strings:false, wasm } });
    const run = code => vm.runInContext(code, context);
    const api = run('WebAssembly');
    assert.notEqual(api.Module, WebAssembly.Module);
    assert.notEqual(api.CompileError, WebAssembly.CompileError);
    assert.equal(run('WebAssembly.validate(bytes)'), true);
    assert.equal(run('outside instanceof WebAssembly.Module'), false);
    assert.equal(run('WebAssembly.Module.exports(outside) instanceof Array'), true);
    assert.throws(() => run('eval("1")'), run('EvalError'));
    const pending = run('WebAssembly.instantiate(outside)');
    assert(pending instanceof run('Promise'));
    assert(await pending instanceof api.Instance);
    if (wasm) {
      const {module, instance} = await run('WebAssembly.instantiate(bytes)');
      assert(module instanceof api.Module);
      assert(instance instanceof api.Instance);
      assert.equal(module instanceof WebAssembly.Module, false);
      assert.deepEqual(WebAssembly.Module.exports(module), []);
    } else {
      assert.throws(() => run('new WebAssembly.Module(bytes)'), api.CompileError);
      await assert.rejects(run('WebAssembly.compile(bytes)'), api.CompileError);
      await assert.rejects(run('WebAssembly.instantiate(bytes)'), api.CompileError);
    }
  }
  console.log('wasm contexts');
})().catch(error => { console.error(error); process.exitCode = 1; });
