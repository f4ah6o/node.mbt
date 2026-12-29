'use strict';
const { spawnSync } = require('node:child_process');
for (const body of [
  'export function resolve() { return { url: "data:application/json,17", importAssertions: {type:"json"}, shortCircuit:true } }',
  'export function resolve(id, c) { return { url: "data:application/json,17", importAttributes: {type:c.importAssertions.type ?? "json"}, shortCircuit:true } }',
  'export function load(id, c, next) { c.importAssertions = {type:"json"}; return next("data:application/json,17",c) }',
  'export function load(id, c, next) { return next("data:application/json,17",{importAssertions:{type:"json"}}) }',
]) {
  const loader = 'data:text/javascript,' + encodeURIComponent(body);
  const source = `
    import { register } from 'node:module';
    register(${JSON.stringify(loader)});
    console.log((await import('data:,input')).default);
  `;
  const r = spawnSync(process.execPath, ['--no-deprecation', '--input-type=module', '-e', source], { encoding: 'utf8' });
  console.log(JSON.stringify([r.status, r.signal, r.stdout, r.stderr.replace(/\(node:\d+\)/g, '(node)')]));
}
