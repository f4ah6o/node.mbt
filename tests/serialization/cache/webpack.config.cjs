'use strict';

const path = require('node:path');
module.exports = env => ({
  mode: 'development',
  target: 'node',
  entry: './entry.mjs',
  output: {
    path: path.join(__dirname, 'bundle'),
    filename: 'index.cjs',
    library: { type: 'commonjs2' },
    ...(env.sha256 && { hashFunction: 'sha256' })
  },
  cache: {
    type: 'filesystem',
    cacheDirectory: path.join(__dirname, 'cache'),
    buildDependencies: { config: [__filename] },
    ...(env.sha256 && { hashAlgorithm: 'sha256' })
  },
  devtool: false,
  stats: 'errors-warnings',
  plugins: [{
    apply(compiler) {
      compiler.hooks.done.tap('CacheMetrics', stats => {
        const report = stats.toJson({ all: false, modules: true, cachedModules: true }).modules;
        const rows = report.filter(row => /[.][/](entry|item|number)[.][cm]js$/.test(row.name));
        console.log('modules', JSON.stringify(rows.map(row => [row.name, row.built, row.cached]).sort()));
      });
    }
  }]
});
