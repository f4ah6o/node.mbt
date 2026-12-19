'use strict'
const read = require('node:fs').readFileSync
const { pfx } = require('./app-settings.json')
module.exports = role => pfx
  ? { pfx: read(role + '.p12'), passphrase: read('identity.pass', 'utf8') }
  : { cert: read(role + '.pem'), key: read(role + '.key') }
