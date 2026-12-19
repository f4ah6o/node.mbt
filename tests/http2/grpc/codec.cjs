'use strict';

// Exercise the package loader and Protobuf codecs separately from the
// transport so an import failure cannot be mistaken for an HTTP/2 failure.
const { Exchange, frame, check, metadata } = require('./contract.cjs');
const results = Object.values(Exchange.service).map((method, i) => {
  const message = frame(i + 1);
  const request = method.requestDeserialize(method.requestSerialize(message));
  const response = method.responseDeserialize(method.responseSerialize(request));
  return [method.path, method.requestStream, method.responseStream, check(response, message)];
});
const meta = metadata('x-payload-bin', Buffer.from([0, 127, 128, 255]));
console.log(JSON.stringify([results, meta.clone().get('x-payload-bin')[0].toString('hex')]));
console.log('APPLICATION_DONE');
