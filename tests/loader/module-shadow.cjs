'use strict';
const { writeFileSync } = require('fs');
function inspect(name, source) {
  const filename = './' + name + '.js';
  writeFileSync(filename, source);
  globalThis.shadow = undefined;
  try {
    const obj = require(filename);
    console.log(name, Object.prototype.toString.call(obj), globalThis.shadow);
  } catch (e) {
    console.log(name, e.name, e.code, e.message.split('\n')[0], globalThis.shadow);
  }
}
for (const key of ['module', 'exports', 'require', '__dirname', '__filename']) {
  inspect(key, 'const ' + key + '=21;globalThis.shadow=' + key + ';');
  inspect(key + '-let', 'let /* binding */ ' + key + ' = 2;globalThis.shadow=' + key + ';');
  inspect(key + '-var', 'var ' + key + '=8;globalThis.shadow=' + key + ';');
  inspect(key + '-nested', '{const ' + key + '=99;globalThis.shadow=' + key + ';}');
}
inspect('bound', 'const { data: require } = { data:42 }; globalThis.shadow=require;');
inspect('class-binding', 'class module {}; globalThis.shadow=module.name;');
inspect('cross', 'Object.keys(exports);const require=() => {};');
inspect('escaped', 'const requ\\u0069re=3;globalThis.shadow=4;');
inspect('regular', 'globalThis.shadow = 1; module.exports = "active";');
