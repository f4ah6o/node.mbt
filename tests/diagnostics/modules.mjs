import dc from 'node:diagnostics_channel';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const events = [];
for (const mode of ['require', 'import']) {
  const channel = dc.tracingChannel('module.' + mode);
  let context;
  channel.subscribe(Object.fromEntries(['start', 'end', 'error', 'asyncStart', 'asyncEnd'].map(
    phase => [phase, event => {
      if (phase === 'start') context = event;
      events.push([mode, phase, context === event, event.id ?? event.url,
        event.parentFilename === import.meta.filename || event.parentURL === import.meta.url,
        Object.keys(event), event.error?.code, typeof event.result?.basename]);
    }]
  )));
}
require('node:path');
require('node:path');
try { require('./not-a-module.cjs'); } catch (error) { events.push(['caught', error.code]); }
const mod = import('node:path');
events.push(['pending']);
await mod;
await import('node:path');
try { await import('./not-a-module.mjs'); } catch (error) { events.push(['caught', error.code]); }
console.log(JSON.stringify(events));
