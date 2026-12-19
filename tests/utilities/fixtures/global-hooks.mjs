import { setImmediate } from 'node:timers/promises';
export async function globalSetup() {
  await setImmediate();
  globalThis.fixtureState = 'setup';
  console.log('global setup');
}
export async function globalTeardown() {
  await setImmediate();
  console.log('global teardown', globalThis.fixtureState);
  delete globalThis.fixtureState;
}
