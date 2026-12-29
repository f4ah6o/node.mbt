'use strict';
const { writeFileSync } = require('node:fs');
const { types } = require('node:util');
const describe = (value, name) => Object.getOwnPropertyDescriptor(value, name);
async function probe(name, source) {
  const filename = './' + name + '.mjs';
  writeFileSync(filename, source);
  const required = require(filename);
  const imported = await import(filename);
  console.log(name, JSON.stringify([
    Object.keys(required), types.isModuleNamespaceObject(required),
    required === imported, required === require(filename),
    Object.getPrototypeOf(required) === null, Object.isExtensible(required),
    required.__esModule, imported.__esModule, describe(required, '__esModule'),
    required.default === imported.default, required.item,
  ]));
  if (required.add) {
    required.add();
    console.log(required.count, imported.count, Reflect.set(required, 'count', 91),
      Reflect.set(required, '__esModule', false), JSON.stringify(describe(required, 'count')));
  }
}
(async () => {
  await probe('live', `
    export let count = 0;
    export function add() { count++; }
    export default 'ok';
    export const upper = 41;
    export const A = 1;`);
  await probe('named', 'export const n = 7;');
  await probe('yes', 'export const __esModule = true; export default function f() {}');
  await probe('no', 'export const __esModule = false; export default 12;');
  await probe('override', 'const a = { item:42 }; export { a as "module.exports" }; export default 3;');
  await probe('forward', 'export { default } from "./live.mjs"; export * from "./live.mjs";');
})().catch(e => { console.error(e); process.exitCode = 1; });
