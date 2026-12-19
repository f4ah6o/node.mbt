import { tracingChannel } from 'node:diagnostics_channel';
import app from './fastify-app.cjs';
const trace = tracingChannel('fastify.request.handler');
const events = [];
const handlers = {};
for (const phase of ['start', 'end', 'asyncStart', 'asyncEnd', 'error']) {
  handlers[phase] = ({ route, async, error }) => {
    events.push([phase, route.url, async, error?.message]);
  };
}
app.get('/failure', async () => { throw new Error('expected'); });
trace.subscribe(handlers);
try {
  for (const url of ['/scale/6?by=7', '/failure']) {
    const reply = await app.inject({ method: 'GET', url });
    console.log(reply.statusCode, JSON.stringify(events.splice(0)));
  }
} finally {
  trace.unsubscribe(handlers);
  await app.close();
}
