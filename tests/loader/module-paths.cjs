'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const home = path.resolve('home');
const first = path.resolve('a');
const second = path.resolve('b');
function put(dir, id, value) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.js'), 'module.exports = ' + JSON.stringify(value));
}
put(first, 'duplicate', 'first');
put(second, 'duplicate', 'second');
put(path.join(home, '.node_modules'), 'from-home', 'home');
put(path.join(home, '.node_libraries'), 'from-library', 'library');
put(path.resolve('node_modules'), 'in-app', 'app');
const body = `
  const Module = require('node:module');
  const path = require('node:path');
  const base = path.resolve(path.dirname(process.execPath), '../lib/node');
  const paths = values => values?.map(value => value === base ? '<prefix>' : value);
  const show = () => {
    console.log(JSON.stringify([paths(Module.globalPaths), paths(require.resolve.paths('example')),
      require.resolve.paths('node:fs'),require.resolve.paths('./file'),Module._resolveLookupPaths('../lib')]));
    for (const id of ['duplicate','from-home','from-library','in-app']) {
      try {
        const filename = require.resolve(id);
        const value = require(id);
        console.log(id,value);
        delete require.cache[filename];
      } catch (err) { console.log(id,err.name,err.code); }
    }
  };
  show();
  Module.globalPaths.length = 0;
  console.log(JSON.stringify(paths(require.resolve.paths('example'))));
  process.env.NODE_PATH = process.env.NODE_PATH.split(':').reverse().join(':');
  Module._initPaths();
  show();
`;
fs.writeFileSync('child.cjs', body);
for (const flags of [[], ['--no-global-search-paths']]) {
  const child = spawnSync(process.execPath, [...flags, 'child.cjs'], {
    env: { HOME: home, PATH: '/nonexistent', NODE_PATH: [first, '', second].join(':') },
    encoding: 'utf8',
  });
  console.log(JSON.stringify([flags, child.status, child.signal, child.stdout, child.stderr]));
}
