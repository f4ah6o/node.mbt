import { Metadata, status } from '@grpc/grpc-js';
import { fromJSON } from '@grpc/proto-loader';

const metadata = new Metadata();
metadata.add('x-tag', 'alpha');
metadata.add('x-tag', 'beta');
console.log(status.OK, status[status.UNAVAILABLE], JSON.stringify(metadata.get('x-tag')));
const api = fromJSON({ nested: {
  Note: { fields: { label: { type: 'string', id: 1 } } },
  Echo: { methods: { send: { requestType: 'Note', responseType: 'Note' } } },
} });
const send = api.Echo.send;
const request = send.requestSerialize({ label: 'hello' });
console.log(send.path, request.toString('hex'), send.requestDeserialize(request).label);
