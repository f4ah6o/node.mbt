'use strict';
const path = require('node:path');
const webpack = require('webpack');
const Extract = require('mini-css-extract-plugin');
const { VueLoaderPlugin } = require('vue-loader');

function options(name, server) {
  const vue = name === 'vue';
  const kind = server ? 'server' : 'client';
  const rules = [
    { test: /\.css$/, use: [Extract.loader, 'css-loader'] },
    vue ? { test: /\.vue$/, loader: 'vue-loader' } : {
      test: /\.jsx$/, loader: 'babel-loader',
      options: {
        babelrc: false, configFile: false, envName: 'production',
        presets: [['@babel/preset-react', { runtime: 'automatic', development: false }]],
      },
    },
  ];
  return {
    name: kind, context: __dirname, mode: 'production', target: server ? 'node' : 'web',
    entry: './' + name + '-' + kind + (vue ? '.js' : '.jsx'),
    output: {
      path: path.resolve(__dirname, '../out'),
      filename: kind + (server ? '.cjs' : '.js'),
      clean: false, publicPath: '/assets/',
    },
    module: { rules },
    externals: server ? [ /^(?:react|react-dom|vue)(?:\/|$)/ ] : [],
    externalsType: 'commonjs',
    optimization: { minimize: false },
    performance: false,
    devtool: 'source-map',
    plugins: [
      new Extract({ filename: kind + '.css' }),
      ...vue ? [new VueLoaderPlugin(), new webpack.DefinePlugin({
        __VUE_OPTIONS_API__: true,
        __VUE_PROD_DEVTOOLS__: false,
        __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: false,
      })] : [],
    ],
    stats: { all: false, errors: true, warnings: true, errorDetails: false },
  };
}
module.exports = env => [options(env.app, true), options(env.app, false)];
