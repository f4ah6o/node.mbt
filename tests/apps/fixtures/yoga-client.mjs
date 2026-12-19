import { attachment } from './yoga-upload.mjs';
const live = process.argv[2] !== 'memory';
const origin = live ? 'http://127.0.0.1:' + Number(process.argv[2]) : 'http://127.0.0.1';
const app = live ? null : (await import('./yoga-app.mjs')).default;
const request = live ? fetch : (...args) => app.fetch(...args);
const endpoint = origin + '/graphql';
const subscription = endpoint + '?' + new URLSearchParams({ query: 'subscription { count(top: 3) }' });
async function query(query, variables = undefined) {
  const response = await request(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
    body: JSON.stringify({ query, variables }),
  });
  console.log(JSON.stringify([response.status, await response.json()]));
}

const operation = process.argv[3] ?? 'queries';
if (operation === 'queries') {
  await query('query Inventory($name: String!) { greeting(name: $name) product(by: 7) }', { name: '東京' });
  await query('mutation { add(value: 2) }');
  const text = '?query=' + encodeURIComponent('{ total product(by: 3) }');
  const response = await request(endpoint + text, { headers: { accept: 'application/graphql-response+json' } });
  console.log(JSON.stringify([response.status, await response.json()]));
  await query('{ unknown }');
  await query('query Check($value: Int!) { product(by: $value) }', { value: 'not-a-number' });
  const missing = await request(origin + '/not-found');
  console.log(JSON.stringify([missing.status, await missing.text()]));
} else if (operation === 'upload') {
  const sent = await request(endpoint, { method: 'POST', body: attachment() });
  console.log(JSON.stringify([sent.status, await sent.json()]));
} else if (operation === 'stream') {
  const response = await request(subscription, { headers: { accept: 'text/event-stream' } });
  console.log(JSON.stringify([response.status, response.headers.get('content-type'), await response.text()]));
} else {
  const source = new EventSource(subscription);
  const values = [];
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('subscription timeout')), 5000);
      source.addEventListener('next', e => values.push(JSON.parse(e.data).data.count));
      source.addEventListener('complete', () => {
        clearTimeout(timer);
        resolve();
      });
      source.onerror = () => { clearTimeout(timer); reject(new Error('unexpected subscription error')); };
    });
  } finally { source.close(); }
  console.log(JSON.stringify([values, source.readyState]));
}
