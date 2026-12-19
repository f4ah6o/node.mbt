'use strict';

const { connect } = require('node:http2');

async function run(authority, options, observe) {
  const session = connect(authority, options);
  observe?.(session);
  const watchdog = setTimeout(() => { throw new Error('HTTP/2 application stalled'); }, 5000);
  const closed = new Promise((resolve, reject) => {
    session.once('close', resolve);
    session.once('error', reject);
  });
  function request(path, expected, payload) {
    const headers = { ':path': path, ':method': payload ? 'POST' : 'GET' };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    return new Promise((resolve, reject) => {
      const req = session.request(headers);
      const chunks = [];
      let status, contentType;
      req.on('response', h => { status = h[':status']; contentType = h['content-type']; });
      req.on('data', chunk => chunks.push(chunk));
      req.once('error', reject);
      req.once('end', () => {
        if (status !== expected) return reject(new Error(path + ' unexpected status ' + status));
        resolve([req.id, path, status, contentType, Buffer.concat(chunks).toString()]);
      });
      if (payload) {
        req.write(payload.subarray(0, 17));
        req.end(payload.subarray(17));
      } else req.end();
    });
  }
  try {
    await new Promise((resolve, reject) => {
      session.once('connect', resolve);
      session.once('error', reject);
    });
    const payload = Buffer.from(JSON.stringify({ text: '日本語の POST', tags: ['one', 'two', 'three'] }));
    const records = await Promise.all([request('/scale/7?by=6', 200), request('/messages', 201, payload),
      request('/missing', 404)]);
    if (JSON.parse(records[0][4]).result !== 42 || JSON.parse(records[1][4]).length !== 3) {
      throw new Error('route and body processing failed');
    }
    records.push(await request('/stop', 200));
    console.log(JSON.stringify(records));
    session.close();
    await closed;
  } finally {
    if (!session.destroyed) session.destroy();
    clearTimeout(watchdog);
  }
}

module.exports = run;
if (require.main === module) {
  run('http://127.0.0.1:' + process.argv[2]).then(() => console.log('CLIENT_DONE'), err => {
    console.error(err.stack || err);
    process.exitCode = 1;
  });
}
