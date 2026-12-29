'use strict';
const js = require('@tools/js');
const style = require('@tools/css');
const yaml = require('config-file');
const tree = js.parse('function print() {}', { ecmaVersion: 2024 });
const css = style.parse('a { margin: 2px }', { from: 'source.css' });
const output = css.toResult({ from: 'source.css', to: 'out.css',
                              map: { inline: false, annotation: false } });
console.log(yaml.stringify({
  fn: tree.body[0].id.name, css: output.css, sources: output.map.toJSON().sources,
}));
try { require('source-map-js'); }
catch (err) { console.log(err.code); }
