'use strict';
const axios = require('axios');

async function main() {
  const url = 'data:application/json,' + encodeURIComponent(JSON.stringify({ text: '日本語' }));
  const result = await axios.get(url, { responseType: 'json', adapter: 'http' });
  console.log(JSON.stringify([result.status, Buffer.isBuffer(result.data), JSON.parse(result.data.toString())]));
  const binary = await axios.get('data:application/octet-stream;base64,/wABAg==',
    { responseType: 'arraybuffer', adapter: 'http' });
  console.log(JSON.stringify([...binary.data]));
  try { await axios.get(url, { maxContentLength: 3, adapter: 'http' }); }
  catch (error) { console.log(error.name, error.code, axios.isAxiosError(error)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
