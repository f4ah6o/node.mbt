'use strict';
const loader = require('@grpc/proto-loader');
const options = { longs: String, enums: String, defaults: true, oneofs: true };
(async () => {
  const records = process.argv[2] === 'async'
    ? await loader.load('ledger.proto', options)
    : loader.loadSync('ledger.proto', options);
  const { Sum, Track } = records['sample.Ledger'];
  console.log(Sum.path, Sum.requestStream, Sum.responseStream, Track.path, Track.requestStream, Track.responseStream);
  const input = Sum.requestSerialize({
    name: '集計', inputs: [11, -4, 35], payload: Buffer.from([0, 1, 255]), mode: 'MODE_SUM',
  });
  const output = Track.responseSerialize({
    value: '9007199254740993', revision: 3, notes: { label: '日本語', host: 'fixture' },
  });
  console.log(input.toString('hex'), output.toString('hex'));
  console.log(JSON.stringify(Track.requestDeserialize(input)));
  console.log(JSON.stringify(Sum.responseDeserialize(output)));
})().catch(error => { console.error(error); process.exitCode = 1; });
