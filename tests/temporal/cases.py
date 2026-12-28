"""Exercise the public Temporal surface after the normal bootstrap, including workers."""

from pathlib import Path


CASES = {
    "calendar-matrix": {"run.cjs": Path(__file__).with_name("matrix.cjs").read_text()},
    "surface": {"run.cjs": """
const T = globalThis.Temporal
const d = Object.getOwnPropertyDescriptor(globalThis, 'Temporal')
console.log(process.config.variables.v8_enable_temporal_support, d.enumerable, d.writable, d.configurable)
console.log(Object.keys(T).length, Object.getOwnPropertyNames(T).sort().join())
for (const key of Object.getOwnPropertyNames(T).sort()) {
  const obj = T[key]
  const proto = obj.prototype ?? obj
  console.log(key, obj.name, obj.length, Object.prototype.toString.call(proto))
  console.log(Object.getOwnPropertyNames(proto).sort().map(k => {
    const entry = Object.getOwnPropertyDescriptor(proto, k)
    return k + '/' + (entry.get ? 'g' : entry.value.length)
  }).join(' '))
}
console.log(T.Now.timeZoneId(), T.Now.instant() instanceof T.Instant,
            T.Now.plainDateISO('Asia/Tokyo') instanceof T.PlainDate)
"""},
    "epoch": {"run.cjs": """
const {Instant} = Temporal
for (const n of [-8640000000000000000000n, -1000001n, -1n, 0n, 1n, 1000001n, 8640000000000000000000n]) {
  const t = Instant.fromEpochNanoseconds(n)
  console.log(t.toString(), t.epochMilliseconds, Instant.from(t.toJSON()).epochNanoseconds.toString())
}
for (const s of ['1969-12-31T23:59:59.999999999Z','2024-02-29T09:00+0900','2016-12-31T23:59:60Z']) {
  const t = Instant.from(s)
  console.log(t.toString(), t.toString({ timeZone: 'Asia/Tokyo', fractionalSecondDigits: 6 }))
}
console.log(new Date(-1).toTemporalInstant().toString())
"""},
    "conversion": {"run.cjs": """
const {Instant, PlainTime} = Temporal
for (const arg of [
  {}, null, 0, [], {toString() {return 42}},
  {toString() {return '2024-01-01T02:00+02:00'}},
  {[Symbol.toPrimitive](hint){console.log('hint',hint);return '1970-01-01T00:00Z'}},
  {toString(){return {}},valueOf(){return '2024-01-01T00:00Z'}}
]) {
  try {console.log(Instant.from(arg).toString())} catch(e){console.log(e.name,e.code)}
}
console.log(new Instant({[Symbol.toPrimitive](hint){console.log('hint',hint);return 5n}}).toString())
for (const input of ['0000','0900','T0900','0230','0229','0132-13:00','012323','235912.5','235913.5',
                     '2024-01-01T13:24:56','2024-01-01T01:23:45+02:00']) {
  try {console.log(input,PlainTime.from(input).toString())} catch(e){console.log(input,e.name,e.code)}
}
"""},
    "calendar": {"run.cjs": """
const {PlainDate, PlainDateTime, PlainYearMonth, PlainMonthDay, PlainTime} = Temporal
for (const text of ['0000-02-29','1900-03-01','2021-01-01','2024-12-31','+010000-01-01']) {
  const d = PlainDate.from(text)
  console.log(d.toString(), d.dayOfWeek, d.dayOfYear, d.weekOfYear, d.yearOfWeek,
              d.daysInMonth, d.daysInYear, d.inLeapYear)
}
const a = PlainDate.from('2024-01-31'), b = a.add({months:1})
console.log(a.toString(), b.toString(), a.until(b, {largestUnit:'month'}).toString())
console.log(PlainDate.from({year:2023, monthCode:'M02', day:31}).toString())
console.log(PlainDateTime.from('2023-12-31T23:59:59.999999999').add({nanoseconds:1}).toString())
console.log(PlainTime.from('00:00').subtract({nanoseconds:1}).toString())
console.log(PlainYearMonth.from('2024-02').toPlainDate({day:31}).toString(),
            PlainMonthDay.from('--02-29').toPlainDate({year:2023}).toString())
for (const cal of ['iso8601','gregory','japanese','buddhist','roc']) {
  const date = a.withCalendar(cal)
  console.log(date.calendarId, date.year, date.era, date.eraYear, date.monthCode, date.toString())
}
"""},
    "wall-time": {"run.cjs": """
const {ZonedDateTime} = Temporal
for (const time of ['2024-03-10T02:30','2024-11-03T01:30']) {
  for (const disambiguation of ['compatible','earlier','later','reject']) {
    try {
      const t = ZonedDateTime.from(time + '[America/New_York]', {disambiguation})
      console.log(t.toString(), t.hoursInDay, t.startOfDay().toString(), t.toInstant().toString())
    } catch (e) { console.log(e.name, e.code) }
  }
}
const d = ZonedDateTime.from('2024-03-09T12:00[America/New_York]')
console.log(d.add({days:1}).toString(), d.add({hours:24}).toString())
console.log(d.getTimeZoneTransition('next').toString(),
            d.withTimeZone('+05:45').getTimeZoneTransition('previous'))
console.log(d.toInstant().toZonedDateTimeISO('Asia/Tokyo').toString())
"""},
    "durations": {"run.cjs": """
const {Duration, Instant} = Temporal
for (const s of ['PT0S','PT1.25H','-P1DT2H3M4.000005006S','PT0.000000001S']) {
  const d = Duration.from(s)
  console.log(d.toString(), d.negated().toString(), d.sign, d.blank, d.total('nanoseconds'))
}
const rel = '2024-03-10T00:00[America/New_York]'
console.log(Duration.from('P1D').total({unit:'hours',relativeTo:rel}),
            Duration.compare('P1D','PT24H',{relativeTo:rel}))
for (const roundingMode of ['ceil','floor','expand','trunc','halfCeil','halfFloor',
                            'halfExpand','halfTrunc','halfEven']) {
  const opts = {smallestUnit: 'microsecond', roundingMode}
  console.log(roundingMode, ...[-2500n, -1500n, 1500n, 2500n].flatMap(n =>
    [new Instant(n).round(opts).epochNanoseconds.toString(),
     Duration.from({nanoseconds:Number(n)}).round(opts).toString()]))
}
"""},
    "validation": {"run.cjs": """
const {Instant, PlainDate, PlainDateTime, PlainTime, Duration, ZonedDateTime} = Temporal
for (const call of [
  () => new Instant(0), () => new Instant(8640000000000000000001n), () => Instant.from('2024-01-01'),
  () => Instant.fromEpochMilliseconds(1.1), () => new Date(NaN).toTemporalInstant(),
  () => Date.prototype.toTemporalInstant.call({}), () => PlainTime.from('12:00Z'),
  () => PlainDate.from('2023-02-29'), () => PlainDate.from({year:2023, month:2, day:29}, {overflow:'reject'}),
  () => PlainDate.from({year:2023, month:2, monthCode:'M03', day:1}),
  () => new PlainDateTime(2024,1,1,24), () => new Instant(0n).add({days:1}),
  () => new Instant(0n).round({smallestUnit:'minute',roundingIncrement:7}),
  () => Duration.from({days:-1,seconds:2}), () => Duration.from('PT0.2H1M'),
  () => Duration.from('P1M').total('days'), () => Duration.from({}),
  () => ZonedDateTime.from('2024-10-01T12:30+12:00[UTC]'),
  () => PlainDate.prototype.toString.call({}), () => +PlainDate.from('2024-01-01')
]) {
  try { console.log('returned',String(call())) } catch (e) { console.log(e.name, e.code) }
}
const seen = []
const input = new Proxy({year:2024, month:2, day:29, hour:3},
  {get(target,key){seen.push(String(key));return target[key]}})
console.log(PlainDateTime.from(input).toString(),seen.join(','))
"""},
    "intl": {"run.cjs": """
const date = Temporal.PlainDate.from('2024-03-05')
const time = Temporal.PlainTime.from('13:45:12.125')
const instant = Temporal.Instant.from('2024-03-05T23:45:10Z')
for (const loc of ['en-US','ja-JP','de-DE']) {
  const f = new Intl.DateTimeFormat(loc,{year:'numeric',month:'long',day:'numeric',timeZone:'Asia/Tokyo'})
  console.log(f.format(date), f.format(instant), date.toLocaleString(loc,{dateStyle:'long'}))
  console.log(time.toLocaleString(loc,{hourCycle:'h23',hour:'2-digit',minute:'2-digit'}))
}
for (const t of [date, time, instant.toZonedDateTimeISO('UTC')]) {
  try {console.log(new Intl.DateTimeFormat('en-US',{year:'numeric'}).format(t))}
  catch(e) {console.log(e.name,e.code)}
}
"""},
    "serialization": {"run.cjs": """
const {inspect} = require('node:util')
const {serialize} = require('node:v8')
const {MessageChannel} = require('node:worker_threads')
const {port1,port2} = new MessageChannel()
for (const x of [new Temporal.Instant(42n), Temporal.PlainDate.from('2024-02-29'),
                 Temporal.Duration.from('PT1S'), Temporal.ZonedDateTime.from('2024-06-01T00:00[UTC]')]) {
  console.log(inspect(x),JSON.stringify(x))
  for (const op of [x => structuredClone({x}), x => serialize({x}), x => port1.postMessage({x})]) {
    try { op(x); console.log('cloned') } catch (e) { console.log(e.name,e.code,e.message) }
  }
}
port1.close()
port2.close()
"""},
    "worker": {"run.mjs": """
import {Worker} from 'node:worker_threads'
const w = new Worker(new URL('./date.cjs',import.meta.url))
w.on('message', msg => console.log(msg))
w.on('exit', code => console.log('exit',code))
""", "date.cjs": """
const {parentPort} = require('node:worker_threads')
parentPort.postMessage(Temporal.Instant.fromEpochNanoseconds(-1n).toString())
parentPort.postMessage(Temporal.PlainDate.from('2024-02-29').add({years:1}).toString())
"""}
}
