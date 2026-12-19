import axios, { AxiosHeaders } from 'axios';

const events = [];
const client = axios.create({
  baseURL: 'http://127.0.0.1/',
  adapter: async config => {
    events.push(['dispatch', client.getUri(config), config.headers.get('X-Mode')]);
    return { status: 201, statusText: 'Created', headers: new AxiosHeaders({ 'X-Item': 'done' }),
      config, data: config.data };
  },
});
client.interceptors.request.use(config => {
  events.push(['request', config.method]);
  config.headers.set('X-Mode', 'local');
  return config;
});
client.interceptors.response.use(response => {
  events.push(['response', response.status, response.headers.get('x-item'), response.data]);
  return response;
});
await client.post('/items', { text: '日本語', n: 42 }, { params: { q: 'a b', page: 2 } });
console.log(JSON.stringify(events));
const control = new AbortController();
control.abort();
try { await client.get('/cancelled', { signal: control.signal }); }
catch (error) { console.log(axios.isCancel(error), error.code, error.name); }
