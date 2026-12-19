'use strict';
const autoprefixer = require('autoprefixer');
module.exports = ctx => ({
  map: ctx.options?.map ?? false,
  plugins: [autoprefixer({ overrideBrowserslist: ['ie 11', 'Safari 8'] })],
});
