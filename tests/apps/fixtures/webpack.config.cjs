'use strict';
module.exports = {
  mode: 'none',
  target: 'node',
  entry: './entry.mjs',
  devtool: false,
  output: {
    path: require('node:path').join(__dirname, 'out'),
    filename: 'main.cjs',
    chunkFilename: '[name].cjs',
    hashFunction: 'sha256',
  },
  stats: { all: false, errors: true, warnings: true, errorDetails: false },
};
