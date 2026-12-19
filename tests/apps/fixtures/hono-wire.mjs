import { createAdaptorServer } from '@hono/node-server';
import app from './hono-app.mjs';
import exercise from './wire.cjs';

await exercise(createAdaptorServer({ fetch: app.fetch }));
