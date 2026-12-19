import { describe, it, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
describe('group', group => {
  group.log('declaring suite');
  it('member', ctx => ctx.assert.throws(() => ctx.log(10), { code: 'ERR_INVALID_ARG_TYPE' }));
});
test('concurrent', { concurrency: 2 }, async ctx => {
  await Promise.all([
    ctx.test('first', async () => { await delay(20); }),
    ctx.test('second', child => {
      child.log('log while first is pending', { source: 'child' });
      child.log('another event', { level: 'warn', values: [1, 2] });
    })
  ]);
  ctx.log('after both');
  ctx.diagnostic('end of group');
});
