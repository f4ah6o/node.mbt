'use strict';
const Extract = require('mini-css-extract-plugin');
module.exports = {
  mode: 'none',
  target: 'node',
  entry: './style-entry.cjs',
  devtool: false,
  output: {
    path: require('node:path').join(__dirname, 'out'),
    filename: 'style.cjs',
    hashFunction: 'sha256',
  },
  stats: { all: false, errors: true, warnings: true, errorDetails: false },
  module: {
    rules: [{
      test: /\.css$/, use: [
        { loader: Extract.loader, options: { esModule: false } },
        { loader: 'css-loader', options: { esModule: false, modules: { localIdentName: '[name]__[local]' } } },
        { loader: 'postcss-loader', options: { postcssOptions: { config: require.resolve('./postcss.config.cjs') } } },
      ],
    }],
  },
  plugins: [new Extract({ filename: 'app.css' })],
};
