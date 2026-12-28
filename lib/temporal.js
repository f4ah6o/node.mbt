// Calendar arithmetic, ISO parsing, fractional precision, disambiguation and
// exact duration arithmetic are MoonBit operations. ICU supplies zone rules.
// Only the JS realm owns the brands, property reads and option conversions.
if (globalThis.Temporal === undefined && H.intl) {
const C = R.temporalCore;
const system = H.intl;
const slots = new WeakMap();
const names = ['year', 'month', 'week', 'day', 'hour', 'minute', 'second',
  'millisecond', 'microsecond', 'nanosecond'];
const durationKeys = names.map(key => key + 's');
const clocks = names.slice(4);
const ISO = 'iso8601';
const MAX_DAY = 8640000000000000;
const zeros = () => Array(10).fill(0);
const invalid = message => { throw new RangeError(message); };
const wrong = message => { throw new TypeError(message); };
const object = value => value !== null && (typeof value === 'object' || typeof value === 'function');
const options = input => input === undefined ? {} :
  object(input) ? input : wrong('Temporal options must be an object');
const text = value => typeof value === 'symbol' ? wrong('Cannot convert symbol to string') : String(value);
const compare = (x, y) => x < y ? -1 : x > y ? 1 : 0;
const asBigInts = values => values.map(v => BigInt(v));
function integer(value, exact = false) {
  const number = +value;
  if (!Number.isFinite(number) || (exact && !Number.isInteger(number))) invalid('Expected a finite integer');
  return Math.trunc(number) || 0;
}
function field(value) {
  // Keep values outside the supported range out of Int32 coercion. A
  // constrained month still saturates instead of wrapping modulo 2^32.
  return Math.min(0x7fffffff, Math.max(-0x7fffffff, integer(value)));
}
function primitive(input, hint) {
  if (!object(input)) return input;
  const exotic = input[Symbol.toPrimitive];
  if (exotic != null) {
    const value = Reflect.apply(exotic, input, [hint]);
    if (!object(value)) return value;
  } else for (const key of hint === 'string' ? ['toString', 'valueOf'] : ['valueOf', 'toString']) {
    const fn = input[key];
    if (typeof fn !== 'function') continue;
    const value = Reflect.apply(fn, input, []);
    if (!object(value)) return value;
  }
  wrong('Cannot convert object to primitive value');
}
function big(value) {
  const n = primitive(value, 'number');
  if (typeof n === 'number') wrong('Cannot convert Number to BigInt');
  return BigInt(n);
}
function choice(opts, key, list, fallback) {
  const raw = opts[key];
  if (raw === undefined) return fallback;
  const selected = text(raw);
  if (!list.includes(selected)) invalid('Invalid ' + key);
  return selected;
}
function rejecting(opts) { return choice(opts, 'overflow', ['constrain', 'reject'], 'constrain') === 'reject'; }
function disambiguation(opts) {
  return choice(opts, 'disambiguation', ['compatible', 'earlier', 'later', 'reject'], 'compatible');
}
function offsetPolicy(opts, fallback) {
  return choice(opts, 'offset', ['use', 'ignore', 'prefer', 'reject'], fallback);
}
function unit(value, low, high, fallback) {
  if (value === undefined && fallback !== undefined) return fallback;
  const n = C.unit(text(value));
  if (n < low || n > high) invalid('Invalid Temporal unit');
  return n;
}
function roundingMode(opts, fallback) {
  const raw = opts.roundingMode;
  if (raw === undefined) return fallback;
  const result = text(raw);
  if (!C.validMode(result)) invalid('Invalid rounding mode');
  return result;
}
function increment(value, size, instant = false) {
  if (value === undefined) return 1;
  const n = field(value);
  if (!C.validIncrement(size, n, instant)) invalid('Invalid rounding increment');
  return n;
}
function rounding(input, low, instant = false) {
  if (input === undefined) wrong('Missing rounding options');
  const opts = typeof input === 'string' ? { smallestUnit: input } : options(input);
  const step = opts.roundingIncrement;
  const mode = roundingMode(opts, 'halfExpand');
  const size = unit(opts.smallestUnit, low, 9);
  const count = increment(step, size, instant);
  if (size === 3 && count !== 1) invalid('Invalid rounding increment');
  return { size, factor: C.unitSize(size) * BigInt(count), mode };
}
function precision(opts, kind) {
  const zoned = kind === 'ZonedDateTime';
  const low = kind === 'Duration' ? 6 : 5;
  const raw = opts.fractionalSecondDigits;
  let digits = -1;
  if (raw !== undefined) {
    if (typeof raw === 'number') {
      digits = Math.floor(raw);
      if (!(digits >= 0 && digits <= 9)) invalid('Invalid fractionalSecondDigits');
    } else if (text(raw) !== 'auto') invalid('Invalid fractionalSecondDigits');
  }
  const offset = zoned ? choice(opts, 'offset', ['auto', 'never'], 'auto') : undefined;
  const mode = roundingMode(opts, 'trunc');
  const smallest = opts.smallestUnit;
  const size = unit(smallest, 4, 9, 9);
  const zone = kind === 'Instant' ? opts.timeZone : undefined;
  const id = zoned ? choice(opts, 'timeZoneName', ['auto', 'never', 'critical'], 'auto') : undefined;
  if (smallest !== undefined) {
    if (size < low) invalid('Invalid display precision');
    digits = size === 5 ? -2 : (size - 6) * 3;
    return { digits, factor: C.unitSize(size), mode, offset, zone, id };
  }
  return { digits, factor: digits === -1 ? 1n : 10n ** BigInt(9 - digits), mode, offset, zone, id };
}
function validEpoch(ns, local = false) {
  if (!C.validEpoch(ns, local)) invalid('Temporal value is outside the supported range');
  return ns;
}
function validDay(day, partial = false) {
  if (!Number.isInteger(day) || day < C.minDay - (partial ? 18 : 0) || day > C.maxDay + (partial ? 17 : 0))
    invalid('Invalid ISO calendar date');
  return day;
}
function makeDay(y, m, d, reject, partial = false) {
  const factory = partial ? C.partialDay : C.day;
  return validDay(factory(field(y), field(m), field(d), reject), partial);
}
function makeTime(fields, reject) {
  const time = C.clock(fields.map(field), reject);
  if (time < 0n) invalid('Invalid clock time');
  return time;
}
function checked(input, kind) {
  const value = slots.get(input);
  if (!value || value.kind !== kind) wrong('Incompatible Temporal receiver');
  return value;
}
function init(target, kind, data) {
  slots.set(target, { ...data, kind });
  return target;
}
function create(kind, state) {
  return init(Object.create(types[kind].prototype), kind, state);
}
function parse(input, kind) {
  if (typeof input !== 'string') wrong('Expected a Temporal object or ISO string');
  let parsed;
  if (!C.read(input, kind, (year, month, day, time, offsetKind, offset, zone, calendar) => {
    parsed = { year, month, day, time, offsetKind, offset, zone, calendar };
  })) invalid('Invalid ISO ' + kind);
  return parsed;
}
function offsetValue(input, identifier) {
  const n = C.parseOffset(input, identifier);
  if (n === C.dayNS) invalid('Invalid UTC offset');
  return n;
}
const zoneNames = new Map();
function zoneName(input) {
  const source = slots.get(input);
  if (source?.kind === 'ZonedDateTime') return source.zone;
  if (typeof input !== 'string') wrong('Invalid time zone argument');
  if (zoneNames.has(input)) return zoneNames.get(input);
  let id = input;
  if (/^[+-]?\d{4}/.test(id) && !/^[+-]\d{4}$/.test(id)) {
    const parsed = parse(id, 'zone');
    id = parsed.zone || (parsed.offsetKind === 2 ? 'UTC' : C.offsetText(parsed.offset, false));
  }
  if (/^[+-]/.test(id)) id = C.offsetText(offsetValue(id, true), true);
  else {
    if (!/^[A-Za-z._][A-Za-z._+\d/-]*$/.test(id)) invalid('Invalid time zone');
    id = system('temporal', 'id', id);
  }
  if (zoneNames.size < 256) zoneNames.set(input, id);
  return id;
}
function fixed(id) { return id[0] === '+' || id[0] === '-'; }
function sameZone(a, b) {
  return a === b || (!fixed(a) && !fixed(b) && system('zone', 'en', a) === system('zone', 'en', b));
}
function zoneOffset(id, ns, operation = 'offset') {
  if (fixed(id)) return C.parseOffset(id, true);
  return BigInt(system('temporal', operation, id, C.milliseconds(ns))) * 1000000n;
}
function transition(id, ns, next) {
  if (fixed(id)) return null;
  const raw = system('temporal', next ? 'next' : 'previous', id, C.milliseconds(ns),
    !next && ns % 1000000n !== 0n);
  return raw == null || Math.abs(raw) > MAX_DAY ? null : BigInt(raw) * 1000000n;
}
function wallInstant(day, time, id, ambiguity = 'compatible', policy = 'reject',
                     supplied = 0n, offsetKind = 0, minutes = false) {
  const wall = C.epoch(day, time);
  return validEpoch(C.resolve(wall, zoneOffset(id, wall, 'former'), zoneOffset(id, wall, 'latter'),
    supplied, offsetKind, ambiguity, policy, minutes));
}
function startDay(day, id) {
  const ns = wallInstant(day, 0n, id);
  if (C.clockOf(ns + zoneOffset(id, ns)) === 0n) return ns;
  // Some zones change offset across midnight. The day starts at the
  // transition, not at the old offset projected into the following day.
  return transition(id, ns + 1n, false) ?? ns;
}
function zoned(epoch, zone, calendar = ISO) {
  validEpoch(epoch);
  const offset = zoneOffset(zone, epoch);
  const local = epoch + offset;
  return { day: C.splitDays(local), time: C.clockOf(local), epoch, zone, calendar, offset };
}
function localDateTime(ns, calendar = ISO) {
  validEpoch(ns, true);
  return { day: C.splitDays(ns), time: C.clockOf(ns), calendar };
}
function calendarName(input = ISO) {
  const obj = slots.get(input);
  if (obj && obj.calendar) return obj.calendar;
  if (typeof input !== 'string') wrong('Expected a calendar identifier');
  const name = (/^[+-]?\d/.test(input) ? parse(input, 'date').calendar : input).toLowerCase();
  if (name === ISO || name === 'gregory' || name === 'japanese' || name === 'buddhist' || name === 'roc')
    return name;
  invalid('Unsupported calendar ' + input);
}
function canonicalDate(calendar, year, month, day, reject, partial = false) {
  if (calendar === 'buddhist') year -= 543;
  if (calendar === 'roc') year += 1911;
  return makeDay(year, month, day, reject, partial);
}
const eras = [
  [C.day(2019, 5, 1, true), 'reiwa', 2018],
  [C.day(1989, 1, 8, true), 'heisei', 1988],
  [C.day(1926, 12, 25, true), 'showa', 1925],
  [C.day(1912, 7, 30, true), 'taisho', 1911],
  [C.day(1868, 9, 8, true), 'meiji', 1867],
];
function calendarFields(value) {
  const p = C.parts(value.day);
  const { calendar } = value;
  let year = p[0], era, eraYear;
  if (calendar === 'japanese') {
    const info = eras.find(([day]) => day <= value.day);
    if (info) { era = info[1]; eraYear = year - info[2]; }
  } else if (calendar === 'buddhist') {
    year += 543;
    era = 'be';
    eraYear = year;
  } else if (calendar === 'roc') {
    year -= 1911;
    era = year > 0 ? 'roc' : 'broc';
    eraYear = year > 0 ? year : 1 - year;
  }
  if (calendar !== ISO && !era) {
    era = year > 0 ? 'ce' : 'bce';
    eraYear = year > 0 ? year : 1 - year;
  }
  return {
    year, month: p[1], day: p[2], era, eraYear, monthCode: 'M' + String(p[1]).padStart(2, '0'),
    dayOfWeek: p[3], dayOfYear: p[4], weekOfYear: calendar === ISO ? p[5] : undefined,
    yearOfWeek: calendar === ISO ? p[6] : undefined,
    daysInWeek: 7, daysInMonth: p[7], daysInYear: p[8], monthsInYear: 12, inLeapYear: p[8] === 366,
  };
}
function dateValue(year, month, day, calendar, partial = false) {
  const n = makeDay(year, month, day, true, partial);
  return { day: n, calendar: calendarName(calendar) };
}
function durationData(parts) {
  const values = Array.from(parts);
  if (values.length !== 10 || !C.validDuration(asBigInts(values))) invalid('Invalid Temporal duration');
  return { values };
}
function timeTotal(values, first = 4) { return C.sum(asBigInts(values), first); }
function duration(values) { return create('Duration', durationData(values)); }
function durationInput(value) {
  const previous = slots.get(value);
  if (previous?.kind === 'Duration') return previous.values.slice();
  if (!object(value)) {
    if (typeof value !== 'string') wrong('Invalid duration');
    return durationData(C.duration(value)).values;
  }
  return durationBag(value, zeros());
}
function durationBag(input, previous) {
  if (!object(input)) wrong('Expected duration fields');
  const result = previous.slice();
  let seen = false;
  for (const key of ['days', 'hours', 'microseconds', 'milliseconds', 'minutes', 'months',
                     'nanoseconds', 'seconds', 'weeks', 'years']) {
    const value = input[key];
    if (value !== undefined) {
      seen = true;
      result[durationKeys.indexOf(key)] = integer(value, true);
    }
  }
  if (!seen) wrong('No duration fields supplied');
  return durationData(result).values;
}

// Accessors can have side effects. Read each optional field once, in the
// order in which the Temporal field bag is prepared.
function bag(kind, input, opts, previous) {
  if (!object(input)) wrong('Expected Temporal fields');
  const timeOnly = kind === 'PlainTime';
  const yearMonth = kind === 'PlainYearMonth';
  const monthDay = kind === 'PlainMonthDay';
  const isZoned = kind === 'ZonedDateTime';
  const clock = timeOnly || isZoned || kind === 'PlainDateTime';
  const keys = [];
  const calendar = timeOnly ? ISO : previous?.calendar ?? calendarName(input.calendar);
  if (!timeOnly) {
    if (!yearMonth) keys.push('day');
    if (calendar !== ISO) keys.push('era', 'eraYear');
    keys.push('month', 'monthCode', 'year');
  }
  if (clock) keys.push(...clocks);
  if (isZoned) {
    keys.push('offset');
    if (!previous) keys.push('timeZone');
  }
  const fields = Object.create(null);
  let present = false;
  for (const key of keys.sort()) {
    const value = input[key];
    if (value === undefined) continue;
    present = true;
    if (key === 'offset') {
      if (typeof value !== 'string') wrong('Expected an offset string');
      fields[key] = offsetValue(value, false);
    } else if (key === 'monthCode' || key === 'era') fields[key] = text(value);
    else if (key === 'timeZone') fields[key] = zoneName(value);
    else {
      fields[key] = field(value);
      if ((key === 'day' || key === 'month') && fields[key] < 1) invalid('Expected a positive field');
    }
  }
  if (!present) wrong('No applicable Temporal fields');
  const zone = fields.timeZone ?? previous?.zone;
  if (isZoned && !zone) wrong('Missing timeZone');
  const ambiguity = isZoned && disambiguation(opts);
  const policy = isZoned && offsetPolicy(opts, previous ? 'prefer' : 'reject');
  const reject = rejecting(opts);
  let time = 0n;
  if (clock) {
    const old = previous ? C.clockFields(previous.time) : [];
    time = makeTime(clocks.map((key, i) => fields[key] ?? old[i] ?? 0), reject);
  }
  if (timeOnly) return { time };
  const old = previous ? calendarFields(previous) : {};
  let year = fields.year;
  if (fields.era !== undefined || fields.eraYear !== undefined) {
    if (fields.era === undefined || fields.eraYear === undefined) wrong('Both era and eraYear are required');
    const era = fields.era.toLowerCase();
    const base = eras.find(([, id]) => id === era);
    let absolute;
    if (base && calendar === 'japanese') absolute = fields.eraYear + base[2];
    else if ((calendar === 'gregory' || calendar === 'japanese') && ['ce', 'bce'].includes(era))
      absolute = era === 'bce' ? 1 - fields.eraYear : fields.eraYear;
    else if (calendar === 'buddhist' && era === 'be') absolute = fields.eraYear;
    else if (calendar === 'roc' && ['roc', 'broc'].includes(era))
      absolute = era === 'broc' ? 1 - fields.eraYear : fields.eraYear;
    else invalid('Invalid calendar era');
    if (year !== undefined && year !== absolute) invalid('Inconsistent era and year');
    year = absolute;
  }
  year ??= old.year ?? (monthDay ? 1972 : undefined);
  let month = fields.month;
  if (fields.monthCode !== undefined) {
    if (!/^M(0[1-9]|1[0-2])$/.test(fields.monthCode)) invalid('Invalid month code');
    const n = +fields.monthCode.slice(1);
    if (month !== undefined && month !== n) invalid('Inconsistent month and monthCode');
    month = n;
  }
  month ??= old.month;
  const date = yearMonth ? 1 : fields.day ?? old.day;
  if (year === undefined || month === undefined || date === undefined) wrong('Incomplete date fields');
  let day = canonicalDate(calendar, year, month, date, reject, yearMonth);
  if (monthDay) {
    const fields = C.parts(day);
    day = makeDay(1972, fields[1], fields[2], true);
  }
  if (isZoned) {
    const offset = fields.offset ?? previous?.offset;
    const epoch = wallInstant(day, time, zone, ambiguity, policy, offset ?? 0n, offset === undefined ? 0 : 1);
    return zoned(epoch, zone, calendar);
  }
  if (kind === 'PlainDateTime') return localDateTime(C.epoch(day, time), calendar);
  return { day, calendar };
}
function toInstant(input) {
  const record = slots.get(input);
  if (record?.epoch !== undefined) return record.epoch;
  const parsed = parse(primitive(input, 'string'), 'instant');
  const day = makeDay(parsed.year, parsed.month, parsed.day, true);
  return validEpoch(C.epoch(day, parsed.time) - parsed.offset);
}
function convert(kind, input, config) {
  if (kind === 'Instant') return { epoch: toInstant(input) };
  if (kind === 'Duration') return { values: durationInput(input) };
  const opts = options(config);
  const previous = slots.get(input);
  if (previous?.kind === kind) {
    if (kind === 'ZonedDateTime') { disambiguation(opts); offsetPolicy(opts, 'reject'); }
    rejecting(opts);
    return { ...previous };
  }
  if (previous && ['PlainDate', 'PlainDateTime', 'ZonedDateTime'].includes(previous.kind)) {
    const { day, time = 0n, calendar } = previous;
    if (kind === 'PlainDate') { rejecting(opts); return { day, calendar }; }
    if (kind === 'PlainDateTime') { rejecting(opts); return localDateTime(C.epoch(day, time), calendar); }
    if (kind === 'PlainTime' && previous.kind !== 'PlainDate') { rejecting(opts); return { time }; }
  }
  if (object(input)) return bag(kind, input, opts);
  const type = kind.replace('Plain', '').replace('ZonedDateTime', 'zoned').toLowerCase();
  const p = parse(input, type);
  const ambiguity = kind === 'ZonedDateTime' && disambiguation(opts);
  const policy = kind === 'ZonedDateTime' && offsetPolicy(opts, 'reject');
  rejecting(opts);
  if (kind === 'PlainTime') return { time: p.time };
  const calendar = calendarName(p.calendar);
  if (kind === 'PlainYearMonth') return { day: makeDay(p.year, p.month, 1, true, true), calendar };
  if (kind === 'PlainMonthDay') return { day: makeDay(1972, p.month, p.day, true), calendar };
  const day = makeDay(p.year, p.month, p.day, true);
  if (kind === 'PlainDate') return { day, calendar };
  if (kind === 'PlainDateTime') return localDateTime(C.epoch(day, p.time), calendar);
  const zone = zoneName(p.zone);
  const epoch = wallInstant(day, p.time, zone, ambiguity, policy, p.offset, p.offsetKind, true);
  return zoned(epoch, zone, calendar);
}
function changed(value, input, config) {
  if (!object(input) || slots.has(input) || input.calendar !== undefined || input.timeZone !== undefined)
    wrong('Expected a partial Temporal object');
  return create(value.kind, bag(value.kind, input, options(config), value));
}
function withCalendar(value, input) {
  return create(value.kind, { ...value, calendar: calendarName(input) });
}
function withTime(value, input) {
  const time = input === undefined ? 0n : convert('PlainTime', input).time;
  if (value.zone !== undefined) {
    const epoch = input === undefined ? startDay(value.day, value.zone) :
      wallInstant(value.day, time, value.zone);
    return create(value.kind, zoned(epoch, value.zone, value.calendar));
  }
  return create('PlainDateTime', localDateTime(C.epoch(value.day, time), value.calendar));
}
function atZone(value, input, config) {
  let target = input, time = value.time, ambiguity = 'compatible';
  if (value.kind === 'PlainDate') {
    if (object(input) && !slots.has(input)) {
      const id = input.timeZone;
      if (id !== undefined) {
        target = id;
        const specified = input.plainTime;
        if (specified !== undefined) time = convert('PlainTime', specified).time;
      }
    }
  } else ambiguity = disambiguation(options(config));
  const zone = zoneName(target);
  const epoch = time === undefined ? startDay(value.day, zone) :
    wallInstant(value.day, time, zone, ambiguity);
  return create('ZonedDateTime', zoned(epoch, zone, value.calendar));
}
function dateFromPartial(value, input) {
  if (!object(input)) wrong('Expected additional date fields');
  const result = calendarFields(value);
  if (value.kind === 'PlainYearMonth') {
    result.day = input.day;
    if (result.day === undefined) wrong('Missing day');
  } else {
    result.year = input.year;
    if (result.year === undefined) wrong('Missing year');
  }
  return create('PlainDate', bag('PlainDate', {
    calendar: value.calendar, year: result.year, month: result.month, day: result.day,
  }, {}));
}
function partialFromDate(value, kind) {
  const [year, month, day] = C.parts(value.day);
  return create(kind, { day: kind === 'PlainYearMonth'
    ? makeDay(year, month, 1, true, true) : makeDay(1972, month, day, true), calendar: value.calendar });
}
function compareRecords(a, b) {
  if (a.epoch !== undefined) return compare(a.epoch, b.epoch);
  if (a.day !== b.day) return compare(a.day, b.day);
  return compare(a.time, b.time);
}
function equal(value, other) {
  const record = convert(value.kind, other);
  return compareRecords(value, record) === 0 && value.calendar === record.calendar &&
    (value.zone === undefined || sameZone(value.zone, record.zone));
}
function durationSign(values) { return Math.sign(values.find(v => v !== 0) || 0); }
function leading(values) {
  const index = values.findIndex(v => v !== 0);
  return index === -1 ? 9 : index;
}
function negate(values) { return values.map(n => n === 0 ? 0 : -n); }
function addUnit(value, parts, config) {
  const kind = value.kind;
  const total = timeTotal(parts);
  if (kind === 'Instant') {
    if (parts.slice(0, 4).some(Boolean)) invalid('Instants require time units');
    return create(kind, { epoch: validEpoch(value.epoch + total) });
  }
  if (kind === 'PlainTime') return create(kind, { time: C.clockOf(value.time + total) });
  const reject = rejecting(options(config));
  if (parts[0] > 600000 || parts[0] < -600000 || Math.abs(parts[1]) > 7000000 ||
      Math.abs(parts[2]) > 30000000 || Math.abs(parts[3]) > 200000001) invalid('Date out of range');
  let day = value.day;
  let time = value.time ?? 0n;
  let carry = 0;
  if (kind === 'PlainDateTime') {
    if (total < -C.maximum * 3n || total > C.maximum * 3n) invalid('Date out of range');
    carry = C.splitDays(time + total);
    time = C.clockOf(time + total);
  } else if (kind === 'PlainDate' || kind === 'PlainYearMonth') {
    carry = Number(total / C.dayNS);
    if (Math.abs(carry) > 200000001) invalid('Date out of range');
  }
  if (kind === 'PlainYearMonth') {
    const [year, month, , , , , , last] = C.parts(day);
    day = makeDay(year, month, durationSign(parts) < 0 ? last : 1, true, true);
  }
  if (kind === 'ZonedDateTime' && !parts.slice(0, 4).some(Boolean))
    return create(kind, zoned(value.epoch + total, value.zone, value.calendar));
  day = validDay(C.add(day, parts[0], parts[1], parts[2], parts[3] + carry, reject));
  if (kind === 'ZonedDateTime') {
    const epoch = wallInstant(day, time, value.zone);
    return create(kind, zoned(epoch + total, value.zone, value.calendar));
  }
  if (kind === 'PlainYearMonth') return partialFromDate({ ...value, day }, kind);
  if (kind === 'PlainDateTime') return create(kind, localDateTime(C.epoch(day, time), value.calendar));
  return create(kind, { day, calendar: value.calendar });
}
function plus(value, input, options, subtract) {
  const parts = durationInput(input);
  return addUnit(value, subtract ? negate(parts) : parts, options);
}
function durationPlus(value, input, subtract) {
  const other = durationInput(input);
  const largest = Math.min(leading(value.values), leading(other));
  if (largest < 3) invalid('Calendar units require a reference date');
  const delta = timeTotal(other, 3);
  return duration(C.balance(timeTotal(value.values, 3) + (subtract ? -delta : delta), largest));
}

// Calendar differences use a local-date anchor followed by an exact time
// remainder. Adjacent wall-clock days may be different lengths. In particular
// adding a calendar day and adding 24 hours are distinct operations.
function position(value) {
  if (value.epoch !== undefined) return value.epoch;
  if (value.day !== undefined) return C.epoch(value.day, value.time ?? 0n);
  return value.time;
}
function atDelta(value, fields) { return slots.get(addUnit(value, fields)); }
function calendarDifference(a, b, largest) {
  const target = position(b);
  const direction = compare(target, position(a));
  if (!direction) return { fields: zeros(), anchor: a, rest: 0n };
  let end = b.day;
  for (let i = 0; i < 3; ++i) {
    const fields = zeros();
    fields.splice(0, 4, ...C.difference(a.day, end, largest));
    const anchor = atDelta(a, fields);
    const rest = target - position(anchor);
    if (rest === 0n || compare(rest, 0n) === direction) return { fields, anchor, rest };
    end -= direction;
  }
  invalid('Could not resolve the calendar difference');
}
function endpoints(a, b, fields, size, count) {
  const sign = compare(position(b), position(a)) || 1;
  const near = fields.slice();
  if (size === 2) near[2] += Math.trunc(near[3] / 7);
  near.fill(0, size + 1);
  near[size] = Math.trunc(near[size] / count) * count;
  const base = position(atDelta(a, near));
  const rest = position(b) - base;
  if (rest === 0n) return { near, far: near, rest, span: 1n };
  const far = near.slice();
  far[size] += count * sign;
  const span = (position(atDelta(a, far)) - base) * BigInt(sign);
  if (span <= 0n) invalid('Invalid calendar span');
  return { near, far, rest, span };
}
function roundedDifference(a, b, largest, smallest, count, mode) {
  if (largest >= 4) {
    const delta = position(b) - position(a);
    return C.balance(C.rounded(delta, C.unitSize(smallest) * BigInt(count), mode, false), largest);
  }
  if (a.zone && !sameZone(a.zone, b.zone)) invalid('Different time zones require time units');
  const { fields, anchor, rest } = calendarDifference(a, b, largest);
  if (smallest <= 3) {
    if (smallest === 3 && count === 1 && rest === 0n) return fields;
    const bounds = endpoints(a, b, fields, smallest, count);
    const step = BigInt(bounds.near[smallest] / count);
    const rounded = C.rounded(step * bounds.span + bounds.rest, bounds.span, mode, false);
    const result = rounded === step * bounds.span ? bounds.near : bounds.far;
    // Promote a complete year after rounding months. A constrained last
    // day remains a whole month here even when the day numbers differ.
    if (smallest === 1 && largest === 0) {
      result[0] += Math.trunc(result[1] / 12);
      result[1] %= 12;
    } else if (smallest === 3 && largest < 3 && result === bounds.far && bounds.rest !== 0n) {
      return calendarDifference(a, atDelta(a, result), largest).fields;
    }
    return result;
  }
  let delta = C.rounded(rest, C.unitSize(smallest) * BigInt(count), mode, false);
  if (delta !== 0n) {
    const sign = compare(delta, 0n);
    let length = C.dayNS;
    if (a.zone) {
      const next = wallInstant(anchor.day + sign, anchor.time, anchor.zone);
      length = (next - anchor.epoch) * BigInt(sign);
    }
    if (delta * BigInt(sign) >= length) {
      fields[3] += sign;
      delta -= length * BigInt(sign);
      fields.splice(0, 4, ...calendarDifference(a, atDelta(a, fields), largest).fields.slice(0, 4));
    }
  }
  fields.splice(4, 6, ...C.balance(delta, 4).slice(4));
  return fields;
}
const differenceRange = {
  PlainDate: [0, 3, 3],
  PlainYearMonth: [0, 1, 0],
  PlainDateTime: [0, 9, 3],
  PlainTime: [4, 9, 4],
  ZonedDateTime: [0, 9, 4],
  Instant: [4, 9, 6],
};
function limits(opts, low, high, fallback, roundDuration) {
  const largestName = opts.largestUnit;
  const anchor = roundDuration ? relativeTo(opts.relativeTo) : undefined;
  const step = opts.roundingIncrement;
  const mode = roundingMode(opts, roundDuration ? 'halfExpand' : 'trunc');
  const smallestName = opts.smallestUnit;
  if (roundDuration && smallestName === undefined && largestName === undefined)
    invalid('Missing rounding unit');
  const smallest = unit(smallestName, low, high, high);
  const largest = largestName === undefined || text(largestName) === 'auto'
    ? Math.min(fallback, smallest) : unit(largestName, low, high);
  if (largest > smallest) invalid('Invalid range of units');
  const count = increment(step, smallest);
  if (roundDuration && count > 1 && smallest < 4 && largest !== smallest)
    invalid('Calendar increments require matching units');
  return { largest, smallest, count, mode, anchor };
}
const reverseModes = { ceil: 'floor', floor: 'ceil', halfCeil: 'halfFloor', halfFloor: 'halfCeil' };
function difference(a, input, config, since) {
  let b = { ...convert(a.kind, input), kind: a.kind };
  if (a.calendar !== b.calendar) invalid('Calendar mismatch');
  if (a.kind === 'PlainYearMonth') {
    a = slots.get(partialFromDate(a, a.kind));
    b = slots.get(partialFromDate(b, b.kind));
  }
  const { largest, smallest, count, mode } = limits(options(config), ...differenceRange[a.kind], false);
  const fields = roundedDifference(a, b, largest, smallest, count, since ? reverseModes[mode] ?? mode : mode);
  return duration(since ? negate(fields) : fields);
}
function relativeTo(input) {
  if (input === undefined) return;
  const state = slots.get(input);
  if (state?.kind === 'ZonedDateTime') return state;
  if (typeof input === 'string' ? /\[!?[^\]=]+\]/.test(input) : object(input) && input.timeZone !== undefined)
    return { kind: 'ZonedDateTime', ...convert('ZonedDateTime', input) };
  const { day, calendar } = convert('PlainDate', input);
  return { kind: 'PlainDateTime', day, calendar, time: 0n };
}
function compareDurations(one, other, config) {
  const a = durationInput(one), b = durationInput(other);
  const anchor = relativeTo(options(config).relativeTo);
  if (a.every((v, i) => v === b[i])) return 0;
  if (anchor) return compare(position(atDelta(anchor, a)), position(atDelta(anchor, b)));
  if (leading(a) < 3 || leading(b) < 3) invalid('A reference date is required');
  return compare(timeTotal(a, 3), timeTotal(b, 3));
}
function totalDuration(value, input) {
  if (input === undefined) wrong('Missing unit');
  const opts = typeof input === 'string' ? { unit: input } : options(input);
  const anchor = relativeTo(opts.relativeTo);
  const size = unit(opts.unit, 0, 9);
  if (!anchor) {
    if (size < 3 || leading(value.values) < 3) invalid('A reference date is required');
    return C.ratio(timeTotal(value.values, 3), C.unitSize(size));
  }
  const end = atDelta(anchor, value.values);
  if (size >= 4) return C.ratio(position(end) - position(anchor), C.unitSize(size));
  const { fields } = calendarDifference(anchor, end, size);
  const { near, span, rest } = endpoints(anchor, end, fields, size, 1);
  return C.ratio(BigInt(near[size]) * span + rest, span);
}
function roundDuration(value, input) {
  if (input === undefined) wrong('Missing rounding options');
  const opts = typeof input === 'string' ? { smallestUnit: input } : options(input);
  const first = leading(value.values);
  const { largest, smallest, count, mode, anchor } = limits(opts, 0, 9, first, true);
  if (anchor)
    return duration(roundedDifference(anchor, atDelta(anchor, value.values), largest, smallest, count, mode));
  if (largest < 3 || first < 3) invalid('A reference date is required');
  return duration(C.balance(C.rounded(timeTotal(value.values, 3), C.unitSize(smallest) * BigInt(count),
    mode, false), largest));
}
function roundTime(value, input) {
  const { kind } = value;
  const { size, factor, mode } = rounding(input, kind === 'PlainTime' || kind === 'Instant' ? 4 : 3,
    kind === 'Instant');
  if (kind === 'Instant') return create(kind, { epoch: validEpoch(C.rounded(value.epoch, factor, mode, true)) });
  if (kind === 'ZonedDateTime' && size === 3) {
    const start = startDay(value.day, value.zone);
    const length = startDay(value.day + 1, value.zone) - start;
    return create(kind, zoned(start + C.rounded(value.epoch - start, length, mode, false),
      value.zone, value.calendar));
  }
  const rounded = C.rounded(value.time, factor, mode, false);
  if (kind === 'PlainTime') return create(kind, { time: C.clockOf(rounded) });
  const local = localDateTime(C.epoch(value.day, rounded), value.calendar);
  if (kind === 'PlainDateTime') return create(kind, local);
  const epoch = wallInstant(local.day, local.time, value.zone, 'compatible', 'prefer', value.offset, 1);
  return create(kind, zoned(epoch, value.zone, value.calendar));
}

function dateAnnotation(value, name) {
  return name === 'never' || (name === 'auto' && value.calendar === ISO)
    ? '' : '[' + (name === 'critical' ? '!' : '') + 'u-ca=' + value.calendar + ']';
}
function format(value, config) {
  const opts = options(config);
  const { kind } = value;
  if (kind === 'Duration') {
    const { digits, factor, mode } = precision(opts, kind);
    let values = value.values;
    if (factor !== 1n) {
      const largest = Math.max(3, leading(values));
      const rounded = C.rounded(timeTotal(values, 3), factor, mode, false);
      values = values.slice(0, 3).concat(...C.balance(rounded, largest).slice(3));
      durationData(values);
    }
    return C.durationText(asBigInts(values), digits);
  }
  const calendar = value.calendar && choice(opts, 'calendarName', ['auto', 'always', 'never', 'critical'], 'auto');
  if (kind === 'PlainDate' || kind === 'PlainYearMonth' || kind === 'PlainMonthDay') {
    const full = calendar === 'always' || calendar === 'critical' || value.calendar !== ISO;
    const partial = full || kind === 'PlainDate' ? 0 : kind === 'PlainYearMonth' ? 1 : 2;
    return C.dateText(value.day, partial) + dateAnnotation(value, calendar);
  }
  const { digits, factor, mode, offset, zone, id } = precision(opts, kind);
  if (kind === 'PlainTime') return C.clockText(C.rounded(value.time, factor, mode, false), digits);
  const wallText = v => C.dateText(v.day, 0) + 'T' + C.clockText(v.time, digits);
  if (kind === 'Instant') {
    const epoch = validEpoch(C.rounded(value.epoch, factor, mode, true));
    if (zone === undefined) return wallText(localDateTime(epoch)) + 'Z';
    const result = zoned(epoch, zoneName(zone));
    return wallText(result) + C.offsetText(result.offset, true);
  }
  if (kind === 'PlainDateTime') {
    const local = localDateTime(C.epoch(value.day, C.rounded(value.time, factor, mode, false)));
    return wallText(local) + dateAnnotation(value, calendar);
  }
  const v = factor === 1n ? value : zoned(C.rounded(value.epoch, factor, mode, true), value.zone);
  return wallText(v) + (offset === 'never' ? '' : C.offsetText(v.offset, true)) +
    (id === 'never' ? '' : '[' + (id === 'critical' ? '!' : '') + value.zone + ']') +
    dateAnnotation(value, calendar);
}
function formatDuration(value, locales, config) {
  const opts = options(config);
  const style = choice(opts, 'style', ['long', 'short', 'narrow', 'digital'], 'short');
  const units = [];
  let negative = durationSign(value.values) < 0;
  const number = (n, settings) => {
    const result = new Intl.NumberFormat(locales, settings).format(negative ? -Math.abs(n) : Math.abs(n));
    negative = false;
    return result;
  };
  for (const [i, n] of value.values.entries()) {
    if (i === 4 && style === 'digital') {
      const clock = value.values.slice(4, 7);
      const fraction = Number(timeTotal(value.values, 7)) / 1e9;
      clock[2] += fraction;
      units.push(clock.map((v, j) => number(v, {
        minimumIntegerDigits: j === 0 ? 1 : 2, useGrouping: false,
        minimumFractionDigits: j === 2 ? opts.fractionalDigits : undefined,
        maximumFractionDigits: j === 2 ? opts.fractionalDigits ?? 9 : undefined,
      })).join(':'));
      break;
    }
    if (n === 0 && opts[durationKeys[i] + 'Display'] !== 'always') continue;
    units.push(number(n, { style: 'unit', unit: names[i],
      unitDisplay: opts[durationKeys[i]] ?? (style === 'digital' ? 'short' : style) }));
  }
  return new Intl.ListFormat(locales, { type: 'unit', style: style === 'digital' ? 'short' : style }).format(units);
}
function localeString(value, locales, config) {
  if (value.kind === 'Duration') return formatDuration(value, locales, config);
  return R.temporalLocaleString(temporalFields(value), locales, config);
}
function getTransition(value, input) {
  if (input === undefined) wrong('Missing direction');
  const opts = typeof input === 'string' ? { direction: input } : options(input);
  const direction = choice(opts, 'direction', ['next', 'previous']);
  if (direction === undefined) invalid('Missing direction');
  const found = transition(value.zone, value.epoch, direction === 'next');
  return found === null ? null : create(value.kind, zoned(found, value.zone, value.calendar));
}
function readProperty(value, key) {
  switch (key) {
    case 'calendarId': return value.calendar;
    case 'timeZoneId': return value.zone;
    case 'epochMilliseconds': return C.milliseconds(value.epoch);
    case 'epochNanoseconds': return value.epoch;
    case 'offset': return C.offsetText(value.offset, false);
    case 'offsetNanoseconds': return Number(value.offset);
    case 'hoursInDay': return Number(startDay(value.day + 1, value.zone) - startDay(value.day, value.zone)) / 3.6e12;
    case 'sign': return durationSign(value.values);
    case 'blank': return durationSign(value.values) === 0;
  }
  if (value.kind === 'Duration') return value.values[durationKeys.indexOf(key)];
  const n = clocks.indexOf(key);
  return n >= 0 ? C.clockFields(value.time)[n] : calendarFields(value)[key];
}
function millisEpoch(milliseconds) {
  const n = integer(milliseconds, true);
  return validEpoch(BigInt(n) * 1000000n);
}
class PlainDate {
  constructor(year, month, day, calendar = ISO) {
    init(this, 'PlainDate', dateValue(year, month, day, calendar));
  }
}
class PlainYearMonth {
  constructor(year, month, calendar = ISO, referenceDay = 1) {
    init(this, 'PlainYearMonth', dateValue(year, month, referenceDay, calendar, true));
  }
}
class PlainMonthDay {
  constructor(month, day, calendar = ISO, referenceYear = 1972) {
    init(this, 'PlainMonthDay', dateValue(referenceYear, month, day, calendar));
  }
}
class PlainTime {
  constructor(hour = 0, minute = 0, second = 0, millisecond = 0, microsecond = 0, nanosecond = 0) {
    init(this, 'PlainTime', { time: makeTime([hour, minute, second, millisecond, microsecond, nanosecond], true) });
  }
}
class PlainDateTime {
  constructor(year, month, day, hour = 0, minute = 0, second = 0, millisecond = 0,
              microsecond = 0, nanosecond = 0, calendar = ISO) {
    const date = makeDay(year, month, day, true);
    const time = makeTime([hour, minute, second, millisecond, microsecond, nanosecond], true);
    init(this, 'PlainDateTime', localDateTime(C.epoch(date, time), calendarName(calendar)));
  }
}
class Instant {
  constructor(epochNanoseconds) {
    init(this, 'Instant', { epoch: validEpoch(big(epochNanoseconds)) });
  }
}
class ZonedDateTime {
  constructor(epochNanoseconds, timeZone, calendar = ISO) {
    const epoch = validEpoch(big(epochNanoseconds));
    if (typeof timeZone !== 'string') wrong('Expected a time zone identifier');
    init(this, 'ZonedDateTime', zoned(epoch, zoneName(timeZone), calendarName(calendar)));
  }
}
class Duration {
  constructor(years = 0, months = 0, weeks = 0, days = 0, hours = 0, minutes = 0, seconds = 0,
              milliseconds = 0, microseconds = 0, nanoseconds = 0) {
    init(this, 'Duration', durationData([years, months, weeks, days, hours, minutes, seconds,
      milliseconds, microseconds, nanoseconds].map(n => integer(n, true))));
  }
}
const types = { PlainDate, PlainTime, PlainDateTime, ZonedDateTime, Duration, Instant, PlainYearMonth, PlainMonthDay };

const builtinTags = new WeakMap();
function tag(target, name) {
  builtinTags.set(target, name);
  Object.defineProperty(target, Symbol.toStringTag, { value: name, configurable: true });
}
function define(target, key, value) {
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
}
function method(target, key, count, fn) {
  const value = { [key](...args) { return fn(this, ...args); } }[key];
  Object.defineProperty(value, 'length', { value: count, configurable: true });
  define(target, key, value);
}
const dispatch = {
  add: (value, input, config) => value.kind === 'Duration' ?
    durationPlus(value, input, false) : plus(value, input, config, false),
  subtract: (value, input, config) => value.kind === 'Duration' ?
    durationPlus(value, input, true) : plus(value, input, config, true),
  with: (value, input, config) => value.kind === 'Duration' ?
    duration(durationBag(input, value.values)) : changed(value, input, config),
  withCalendar, withPlainTime: withTime,
  withTimeZone: (value, input) => create(value.kind, zoned(value.epoch, zoneName(input), value.calendar)),
  negated: value => duration(negate(value.values)),
  abs: value => duration(value.values.map(Math.abs)),
  total: totalDuration,
  round: (value, input) => value.kind === 'Duration' ? roundDuration(value, input) : roundTime(value, input),
  until: (value, input, config) => difference(value, input, config, false),
  since: (value, input, config) => difference(value, input, config, true),
  equals: equal,
  toPlainYearMonth: value => partialFromDate(value, 'PlainYearMonth'),
  toPlainMonthDay: value => partialFromDate(value, 'PlainMonthDay'),
  toPlainDate: (value, input) => value.time === undefined ? dateFromPartial(value, input)
    : create('PlainDate', { day: value.day, calendar: value.calendar }),
  toPlainTime: value => create('PlainTime', { time: value.time }),
  toPlainDateTime: (value, input) => value.kind === 'PlainDate' ? withTime(value, input)
    : create('PlainDateTime', { day: value.day, time: value.time, calendar: value.calendar }),
  toZonedDateTime: atZone,
  toZonedDateTimeISO: (value, id) => create('ZonedDateTime', zoned(value.epoch, zoneName(id))),
  toInstant: value => create('Instant', { epoch: value.epoch }),
  startOfDay: value => withTime(value),
  getTimeZoneTransition: getTransition,
  toLocaleString: localeString,
  toString: format,
  toJSON: value => format(value),
  valueOf: value => wrong('Cannot convert Temporal.' + value.kind + ' to a primitive number'),
};
const monthProps = 'year month monthCode';
const calendarProps = 'calendarId era eraYear ' + monthProps + ' day';
const calendarUnits = 'daysInWeek daysInMonth daysInYear monthsInYear inLeapYear';
const weeks = 'dayOfWeek dayOfYear weekOfYear yearOfWeek';
const times = clocks.join(' ');
const epochs = 'epochMilliseconds epochNanoseconds';
const properties = {
  PlainDate: 'era eraYear calendarId ' + monthProps + ' day ' + weeks + ' ' + calendarUnits,
  PlainTime: times,
  PlainDateTime: [calendarProps, times, weeks, calendarUnits].join(' '),
  ZonedDateTime: ['timeZoneId', calendarProps, times, epochs, weeks, 'hoursInDay', calendarUnits,
    'offsetNanoseconds offset'].join(' '),
  Duration: durationKeys.join(' ') + ' sign blank',
  Instant: epochs,
  PlainYearMonth: 'calendarId era eraYear ' + monthProps + ' daysInYear daysInMonth monthsInYear inLeapYear',
  PlainMonthDay: 'calendarId monthCode day',
};
const strings = 'toLocaleString toString toJSON valueOf';
const methods = {
  PlainDate: 'toPlainYearMonth toPlainMonthDay add subtract with withCalendar until since equals ' +
    'toPlainDateTime toZonedDateTime toString toLocaleString toJSON valueOf',
  PlainTime: 'add subtract with until since round equals ' + strings,
  PlainDateTime: 'with withCalendar withPlainTime add subtract until since round equals ' +
    'toLocaleString toJSON toString valueOf toZonedDateTime toPlainDate toPlainTime',
  ZonedDateTime: 'with withCalendar withPlainTime withTimeZone add subtract until since round equals ' +
    strings + ' startOfDay getTimeZoneTransition toInstant toPlainDate toPlainTime toPlainDateTime',
  Duration: 'with negated abs add subtract round total ' + strings,
  Instant: 'add subtract until since round equals ' + strings + ' toZonedDateTimeISO',
  PlainYearMonth: 'with add subtract until since equals ' + strings + ' toPlainDate',
  PlainMonthDay: 'with equals ' + strings + ' toPlainDate',
};
const unary = new Set(['add', 'subtract', 'with', 'withCalendar', 'withTimeZone', 'until', 'since',
  'round', 'total', 'equals', 'getTimeZoneTransition', 'toZonedDateTime', 'toZonedDateTimeISO']);
for (const [kind, ctor] of Object.entries(types)) {
  method(ctor, 'from', 1, (_, input, config) => create(kind, convert(kind, input, config)));
  if (kind === 'Instant') {
    method(ctor, 'fromEpochMilliseconds', 1, (_, input) => create(kind, { epoch: millisEpoch(input) }));
    method(ctor, 'fromEpochNanoseconds', 1, (_, input) => create(kind, { epoch: validEpoch(big(input)) }));
  }
  if (kind !== 'PlainMonthDay') method(ctor, 'compare', 2, (_, a, b, config) =>
    kind === 'Duration' ? compareDurations(a, b, config) : compareRecords(convert(kind, a), convert(kind, b)));
  const proto = ctor.prototype;
  tag(proto, 'Temporal.' + kind);
  for (const key of properties[kind].split(' ')) {
    const def = Object.getOwnPropertyDescriptor({ get [key]() { return readProperty(checked(this, kind), key); } }, key);
    Object.defineProperty(proto, key, { get: def.get, configurable: true });
  }
  for (const key of methods[kind].split(' ')) {
    const count = unary.has(key) || key === 'toPlainDate' && (kind === 'PlainYearMonth' || kind === 'PlainMonthDay');
    method(proto, key, Number(count), (self, ...args) => dispatch[key](checked(self, kind), ...args));
  }
}

const now = {};
tag(now, 'Temporal.Now');
function currentZone() { return system('zone', 'en', undefined) ?? 'UTC'; }
function currentEpoch() { return BigInt(Date.now()) * 1000000n; }
method(now, 'instant', 0, () => create('Instant', { epoch: currentEpoch() }));
method(now, 'timeZoneId', 0, currentZone);
for (const kind of ['PlainDateTime', 'ZonedDateTime', 'PlainDate', 'PlainTime']) {
  method(now, kind[0].toLowerCase() + kind.slice(1) + 'ISO', 0, (_, id) => {
    const zone = id === undefined ? currentZone() : zoneName(id);
    const current = zoned(currentEpoch(), zone);
    return kind === 'ZonedDateTime' ? create(kind, current) : dispatch['to' + kind]({ ...current, kind: 'ZonedDateTime' });
  });
}
const namespace = {};
tag(namespace, 'Temporal');
define(namespace, 'Now', now);
for (const [kind, ctor] of Object.entries(types)) define(namespace, kind, ctor);
define(globalThis, 'Temporal', namespace);
const dateValueOf = Date.prototype.getTime;
method(Date.prototype, 'toTemporalInstant', 0, self => create('Instant',
  { epoch: millisEpoch(Reflect.apply(dateValueOf, self, [])) }));
R.isTemporal = value => slots.has(value);
// Inspect without consulting arbitrary Symbol.toStringTag accessors.
R.temporalInspectName = (value, proto, ctor, hidden) => {
  if (builtinTags.has(value)) return hidden ? ctor : ctor + ' [' + builtinTags.get(value) + ']';
  if (!builtinTags.has(proto) && !slots.has(value)) return ctor;
  const brand = builtinTags.get(proto) || 'Temporal.' + slots.get(value).kind;
  const own = Object.getOwnPropertyDescriptor(value, Symbol.toStringTag);
  const label = own ? own.value : brand;
  if (label === 'Temporal.' + ctor) return label;
  return typeof label === 'string' && label && label !== ctor ? ctor + ' [' + label + ']' : ctor;
};
R.temporalZone = zoneName;
R.temporalFields = input => temporalFields(slots.get(input));
function temporalFields(v) {
  if (v === undefined || v.kind === 'Duration') return;
  // Plain values have no instant. Format the civil fields in UTC to avoid
  // applying the user's system time zone to them.
  return { kind: v.kind, calendar: v.calendar, zone: v.zone, milliseconds: C.milliseconds(position(v)) };
};
}
