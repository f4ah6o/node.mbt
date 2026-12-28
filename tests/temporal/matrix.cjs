const T = Temporal;
function emit(cat, key, call) {
  let obs;
  try {
    obs = ['return', call()];
  } catch (e) {
    obs = ['throw', e.name, e.code];
  }
  console.log(
    JSON.stringify([cat, key, obs], (_, v) => (typeof v === 'bigint' ? v.toString() + 'n' : v)),
  );
}
const dates = [
  '0000-01-01',
  '1900-02-28',
  '2024-02-29',
  '2021-01-31',
  '2000-12-31',
  '2019-05-01',
  '2024-03-09',
  '2024-11-03',
  '-000010-07-14',
  '2023-04-30',
  '1969-12-31',
];
const units = [
  'year',
  'month',
  'week',
  'day',
  'hour',
  'minute',
  'second',
  'millisecond',
  'microsecond',
  'nanosecond',
];
for (const a of dates) {
  const d = T.PlainDate.from(a);
  for (const calendar of ['iso8601', 'gregory', 'buddhist', 'japanese', 'roc']) {
    emit('calendar', [a, calendar], () => {
      const c = d.withCalendar(calendar);
      return [
        c.year,
        c.era,
        c.eraYear,
        c.toPlainYearMonth().toString(),
        c.toPlainMonthDay().toString(),
        c.toString(),
        c.weekOfYear,
        c.yearOfWeek,
      ];
    });
  }
  for (const unit of units.slice(0, 4))
    for (const n of [1, -1, 4, -4, 11, 15, -23]) {
      emit('date-add', [a, unit, n], () => d.add({ [unit + 's']: n }).toString());
    }
  for (const b of dates)
    for (const largestUnit of units.slice(0, 4)) {
      emit('date-until', [a, b, largestUnit], () => d.until(b, { largestUnit }).toString());
    }
  for (const suffix of ['T12:34:56.123456789', 'T23:59', 'T00:00']) {
    const dt = T.PlainDateTime.from(a + suffix);
    for (const zone of ['UTC', 'America/New_York', 'Europe/Berlin', 'Asia/Tokyo', '+05:45']) {
      emit('zone', [a, suffix, zone], () => {
        const z = dt.toZonedDateTime(zone);
        return [
          z.toString(),
          z.startOfDay().toString(),
          z.toInstant().toString(),
          z.hoursInDay,
          z.toPlainDateTime().toString(),
        ];
      });
    }
  }
}
for (const s of [
  'P1D',
  'P1Y2M3W4DT5H6M7.890123456S',
  '-P1M',
  'PT0.000000001S',
  'PT1.5H',
  '-PT32H9M',
  'PT1.234567891S',
  '-P365D',
  'P1W2D',
  'PT24H',
]) {
  const d = T.Duration.from(s);
  for (const unit of units)
    for (const relativeTo of [
      undefined,
      '2024-01-31',
      '2024-03-10T00:00[America/New_York]',
      '2024-11-03T00:00[America/New_York]',
    ]) {
      emit('duration-total', [s, unit, relativeTo], () => d.total({ unit, relativeTo }));
      emit('duration-round', [s, unit, relativeTo], () =>
        d.round({ largestUnit: unit, relativeTo }).toString(),
      );
    }
}
for (const zone of [
  'UTC',
  'America/New_York',
  'Europe/Berlin',
  'Asia/Kathmandu',
  'Australia/Lord_Howe',
  'Pacific/Apia',
  '+03:30',
  'Etc/GMT+2',
]) {
  for (const s of [
    '2024-03-10T02:30',
    '2024-11-03T01:30',
    '2024-10-06T02:10',
    '2011-12-30T11:30',
    '1910-01-01T03:45',
  ]) {
    const t = s + '[' + zone + ']';
    for (const disambiguation of ['compatible', 'earlier', 'later', 'reject']) {
      emit('transition', [t, disambiguation], () => {
        const v = T.ZonedDateTime.from(t, { disambiguation });
        return [
          v.toString(),
          v.epochNanoseconds,
          v.hoursInDay,
          v.getTimeZoneTransition('next')?.toString(),
          v.getTimeZoneTransition('previous')?.toString(),
        ];
      });
    }
  }
}
for (const s of ['2024-03-09T12:35:15.125', '2024-11-03T00:30:00', '2024-05-31T22:59:59.999999999'])
  for (const zone of ['America/New_York', 'Europe/Berlin', 'Asia/Tokyo', '+05:30']) {
    const d = T.ZonedDateTime.from(s + '[' + zone + ']');
    for (const add of [
      { days: 1 },
      { hours: 24 },
      { months: 1 },
      { years: -1, days: -15 },
      { minutes: 30 },
      { hours: -12, microseconds: -1 },
      { nanoseconds: 1 },
    ])
      for (const largestUnit of units.slice(0, 6)) {
        emit('zoned-until', [s, zone, add, largestUnit], () => {
          const end = d.add(add);
          return [
            end.toString(),
            d.until(end, { largestUnit }).toString(),
            end.since(d, { largestUnit }).toString(),
          ];
        });
      }
  }
for (const key of [
  'Instant',
  'PlainDate',
  'PlainTime',
  'PlainYearMonth',
  'PlainMonthDay',
  'ZonedDateTime',
  'PlainDateTime',
  'Duration',
]) {
  for (const arg of [
    null,
    undefined,
    true,
    0,
    -1,
    {},
    [],
    { year: 2024, day: 29, month: 2 },
    { year: 2023, month: 2, day: 29 },
    { hour: 9 },
    '',
    '1111',
    '2024',
    '2024-02-29',
    '-000000-02-29',
    '2024-02-29T12:34:56.123456789Z',
    '2024-02-29T12:34:56+02:00',
    '2024-02-29T12:34:56+02:00[UTC]',
    'T0900',
    '0900',
    '12:00:60',
    '12:00:59.1234567890',
    'PT1S',
    'PT1.5H',
    'P1DT',
    'P2W1D',
    'p1d',
    'P',
    'PT',
    'P1Y2Y',
    'P3Y-1M',
    '2023-12',
    '--02-29',
    '+275760-09-13',
    '-271821-04-19',
    '2023-11-11T00:00[Unknown/Zone]',
  ]) {
    emit('parse-' + key, arg, () => T[key].from(arg).toString());
  }
}
