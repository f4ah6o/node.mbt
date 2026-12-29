'use strict';
const { mkdirSync, writeFileSync } = require('node:fs');

// The first dependency observes CJS state after linking and before evaluation.
async function stage(name, code, modify, child) {
  mkdirSync(name);
  writeFileSync(name + '/lib.cjs', code);
  if (child) writeFileSync(name + '/child.cjs', child);
  writeFileSync(name + '/modify.mjs', `
    import { createRequire } from 'node:module';
    import fs from 'node:fs';
    const require = createRequire(import.meta.url);
    const filename = require.resolve('./lib.cjs');
    const cached = require.cache[filename];
    console.log("${name}", 'seen', !!cached, cached?.loaded,
                cached?.filename === filename, cached?.parent === undefined);
    ${modify}
  `);
  writeFileSync(name + '/main.mjs', `
    import './modify.mjs';
    import * as lib from './lib.cjs';
    console.log("${name}", lib.default?.x, lib.x);
  `);
  try { await import('./' + name + '/main.mjs'); }
  catch (e) { console.log(name, e.name, e.code, e.message.replaceAll(process.cwd(), '<cwd>')); }
}

(async () => {
  await stage('mutate', 'exports.x=1;', `
    const orig = require.extensions['.js'];
    require.extensions['.js'] = function(mod, file) {
      require.extensions['.js'] = orig;
      console.log('extension', mod === cached);
      orig(mod, file);
    };
    fs.writeFileSync(filename, 'exports.x=2;');
  `);
  await stage('erase', 'exports.x=3;', 'fs.unlinkSync(filename);');
  await stage('require', 'exports.x=4;console.log("parent",module.parent===undefined);', `
    console.log('required', require('./lib.cjs').x, require.cache[filename] === cached);
    require.cache[filename] = { exports:{x:8}, loaded:true };
  `);
  await stage('replace', 'exports.x=5;', 'require.cache[filename] = { exports:{x:8}, loaded:true };');
  await stage('patched', 'exports.x=6;', `
    const Module = require('node:module');
    const orig = Module._load;
    Module._load = function(id, parent, isMain) {
      if (id !== filename) return orig.apply(this, arguments);
      Module._load = orig;
      console.log('patched call', parent === undefined, isMain);
      return {x:9};
    };
  `);
  console.log('patched cache', require('./patched/lib.cjs').x);
  await stage('null', 'exports.x=7;module.exports=null;', '');
  await stage('forward', 'module.exports=require("./child.cjs");', `
    const child = require.resolve('./child.cjs');
    console.log('child', require.cache[child]?.loaded);
    fs.writeFileSync(child, 'exports.x=88;');
  `, 'exports.x=8;');

  writeFileSync('not-run.cjs', 'exports.x=42;globalThis.didRun=true;');
  writeFileSync('bad.mjs', 'import { y } from "./not-run.cjs";');
  try { await import('./bad.mjs'); }
  catch (e) { console.log(e.name, globalThis.didRun, require.cache[require.resolve('./not-run.cjs')]?.loaded); }
  console.log(require('./not-run.cjs').x, globalThis.didRun);
})().catch(e => { console.error(e); process.exitCode = 1; });
