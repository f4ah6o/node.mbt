const fs = require('node:fs');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const pino = require('pino');

async function run() {
  const destination = require('node:path').join(process.cwd(), 'events.log');
  const multi = process.argv.includes('--multi');
  const alerts = require('node:path').join(process.cwd(), 'alerts.log');
  const primary = { target: 'pino/file', options: { destination } };
  const transport = pino.transport(multi ? {
    targets: [primary, { target: 'pino/file', level: 'warn', options: { destination: alerts } }],
  } : primary);
  const ready = once(transport, 'ready');
  const closed = once(transport, 'close');
  const logger = pino({ base: null, timestamp: false }, transport);
  logger.info({ batch: 0 }, 'starting');
  await ready;
  // Keep the application alive while the transport runs its asynchronous
  // flush handshake. No timeout or explicit termination on the success path.
  transport.ref();
  for (let batch = 1; batch <= 4; batch++) {
    const level = multi && batch % 2 === 0 ? 'warn' : 'info';
    logger[level]({ batch, binary: Buffer.from([0, 1, 255]).toString('base64') }, '処理 🚚');
    await new Promise((resolve, reject) => logger.flush(error => error ? reject(error) : resolve()));
  }
  transport.end();
  await closed;
  const lines = fs.readFileSync(destination, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map(entry => entry.batch), [0, 1, 2, 3, 4]);
  assert.deepEqual(lines.slice(1).map(entry => entry.msg), Array(4).fill('処理 🚚'));
  if (multi) {
    const warnings = fs.readFileSync(alerts, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(warnings.map(entry => entry.batch), [2, 4]);
  }
  console.log('closed', transport.closed, JSON.stringify(lines));
}
run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
