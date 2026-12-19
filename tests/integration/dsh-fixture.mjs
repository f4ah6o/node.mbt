// This local plugin is the entire test profile. It does not start a service
// or load model providers. Exercise DSH's actual Cordis lifecycle instead.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'node-mbt-fixture';
export function apply(ctx, config) {
  const log = join(process.env.DSH_HOME, 'messages.txt');
  const record = event => appendFileSync(log, event + '\n');
  record('start ' + config.greeting);
  ctx.effect(() => () => record('disposed'));
  ctx.loader.await().then(() => {
    record('settled');
    // Exercise the launcher's JS shutdown listener in this process only.
    setTimeout(() => process.emit('SIGTERM'), 10);
  });
}
