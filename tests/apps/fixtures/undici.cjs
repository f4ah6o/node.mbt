'use strict';
const { MockAgent, request, fetch: clientFetch, getGlobalDispatcher, setGlobalDispatcher } = require('undici');
const origin = 'http://127.0.0.1';
const method = process.argv[2];

(async () => {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const previous = getGlobalDispatcher();
  const pool = agent.get(origin);
  const match = { method: 'POST', body: 'message', headers: { 'x-sample': 'known' } };
  const opts = { dispatcher: agent, method: 'POST', body: 'message', headers: { 'x-sample': 'known' } };
  try {
    if (method === 'abort') {
      pool.intercept({ path: '/slow' }).reply(200, 'late').delay(30);
      const aborter = new AbortController();
      const pending = fetch(origin + '/slow', { dispatcher: agent, signal: aborter.signal });
      aborter.abort();
      try { await pending; } catch (error) { console.log(error.name); }
      agent.assertNoPendingInterceptors();
      return;
    }
    if (method === 'redirect') {
      pool.intercept({ ...match, path: '/start' }).reply(307, null, { headers: { location: '/echo' } });
    }
    pool.intercept({ ...match, path: '/echo' })
      .reply(201, { ok: true, label: '日本語' }, {
        headers: { 'content-type': 'application/json', 'x-sample': 'accepted' },
      });
    if (method === 'pending') {
      try { agent.assertNoPendingInterceptors(); }
      catch (error) { console.log(error.name, error.message); }
    }
    if (method === 'global') {
      setGlobalDispatcher(agent);
      delete opts.dispatcher;
    }
    if (method === 'request') {
      const response = await request(origin + '/echo', opts);
      console.log(response.statusCode, response.headers['x-sample'], JSON.stringify(await response.body.json()));
    } else {
      const read = method === 'package-fetch' ? clientFetch : globalThis.fetch;
      const response = await read(origin + (method === 'redirect' ? '/start' : '/echo'), opts);
      if (method === 'redirect') console.log(response.redirected, response.url);
      console.log(response.status, response.headers.get('x-sample'), JSON.stringify(await response.json()));
    }
    try { await request(origin + '/missing', { dispatcher: agent }); }
    catch (error) { console.log(error.code); }
    agent.assertNoPendingInterceptors();
  } finally {
    if (method === 'global') setGlobalDispatcher(previous);
    await agent.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
