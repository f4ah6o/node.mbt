'use strict';
const h2 = require('node:http2');
const defaults = h2.getDefaultSettings();
const custom = {
  maxConcurrentStreams: 7, enablePush: false, maxFrameSize: 32768,
  initialWindowSize: 102400, headerTableSize: 0, maxHeaderListSize: 131072,
  enableConnectProtocol: true, customSettings: { 42: 32769 },
};
const packed = h2.getPackedSettings(custom);
const unpacked = h2.getUnpackedSettings(packed);
const errors = [];
for (const check of [
  () => h2.getPackedSettings({ maxFrameSize: 5 }),
  () => h2.getPackedSettings({ initialWindowSize: 0x80000000 }),
  () => h2.getPackedSettings({ enablePush: 1 }),
  () => h2.getUnpackedSettings(Buffer.alloc(1)),
]) {
  try { check(); errors.push('no error'); }
  catch (err) { errors.push([err.name, err.code]); }
}
const keys = ['NGHTTP2_NO_ERROR', 'NGHTTP2_CANCEL', 'HTTP2_HEADER_AUTHORITY',
  'HTTP2_HEADER_CONTENT_TYPE', 'HTTP2_METHOD_GET', 'HTTP_STATUS_OK', 'HTTP_STATUS_TEAPOT'];
console.log(JSON.stringify({
  defaults, wire: packed.toString('hex'), unpacked, errors, keys: keys.map(key => h2.constants[key]),
  max: h2.getPackedSettings({ maxConcurrentStreams: 4294967295 }).toString('hex'),
}));
