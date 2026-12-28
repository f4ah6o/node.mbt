'use strict';
const assert = require('node:assert/strict');
const date = new Date('2024-03-10T07:15Z');
const original = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' });
for (const id of ['America/New_York', 'Asia/Kathmandu', 'Australia/Lord_Howe',
                  'Europe/London', 'Pacific/Auckland', 'Etc/UTC']) {
  process.env.TZ = id;
  const formatter = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  console.log(id, date.toString(), date.getTimezoneOffset(), formatter.resolvedOptions().timeZone,
    formatter.format(date), Temporal.Now.timeZoneId(), new Date('1900-01-01').toTimeString());
  assert.equal(original.resolvedOptions().timeZone, 'UTC');
  for (const text of ['2024-03-10T02:30', '2024-11-03T01:30', '2024-10-06T02:15',
                      '2024-03-31T01:30', '2024-10-27T01:30']) {
    const [year, month, day, hour, minute] = text.split(/[-T:]/).map(Number);
    const fromText = Date.parse(text);
    const fromFields = new Date(year, month - 1, day, hour, minute);
    const midnight = new Date(year, month - 1, day);
    assert.equal(fromFields.getTime(), fromText);
    assert.equal(midnight.setHours(hour, minute), fromText);
    console.log(text, fromText);
  }
}
assert.equal(date.toISOString(), '2024-03-10T07:15:00.000Z');
assert.equal(new Date(NaN).toString(), 'Invalid Date');
