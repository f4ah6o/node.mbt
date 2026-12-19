import axios from 'axios';

// Inspect the Request passed to the public fetch adapter without opening a socket.
const client = axios.create({
  baseURL: 'http://127.0.0.1', adapter: 'fetch', proxy: false,
  env: {
    async fetch(req) {
      const type = req.headers.get('content-type').split(';')[0];
      const payload = await req.text();
      return Response.json([req.method, type, payload.includes('name="topic"'), payload.includes('日本語')]);
    },
  },
});
const form = new FormData();
form.append('topic', '日本語');
console.log(JSON.stringify((await client.post('/form', form)).data));
console.log(JSON.stringify((await client.postForm('/form', form)).data));
