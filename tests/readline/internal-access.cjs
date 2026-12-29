'use strict';
const Module = require('node:module');
// Loading a public facade must not opt the process into internal modules.
require('node:readline');
require('node:readline/promises');
for (const id of ['internal/readline/utils', 'internal/util/inspect']) {
  console.log(id, Module.isBuiltin(id), Module.builtinModules.includes(id));
  try { require(id); console.log('visible'); }
  catch (e) { console.log(e.name, e.code); }
}
