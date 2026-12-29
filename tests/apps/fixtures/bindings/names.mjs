import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
for (const name of process.argv.slice(2)) {
  const ns = await import(name);
  console.log(name, JSON.stringify([
    Object.keys(ns), ns.default === ns['module.exports'], ns.default === require(name), typeof ns.default,
  ]));
}
