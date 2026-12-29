'use strict';
(async () => {
  for (const name of ['internal/data_url', 'internal/util', 'internal/modules/esm/assert',
                      'internal/modules/helpers', 'internal/worker', 'internal/options']) {
    const ns = await import(name);
    const prefixed = await import('node:' + name);
    console.log(name, JSON.stringify(Object.keys(ns)), ns === prefixed, ns.default === require(name));
  }
  const publicModule = await import('node:module');
  console.log('public', publicModule.register === require('node:module').register);
})().catch(error => { console.error(error); process.exitCode = 1; });
