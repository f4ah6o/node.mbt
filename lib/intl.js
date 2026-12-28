// The QuickJS build has no bundled CLDR tables. Use ICU's formatters and
// collation rules, with JS coercion and the shared MoonBit option mappings.
const {intl: core} = R;
const icu = H.intl;
const Intl = {};
process.versions.icu = H.icuVersion;
const define = (target, key, value) => Object.defineProperty(target, key, {
  value, configurable:true, writable:true
});
const keyTag = Symbol.toStringTag;
const languageCache = new Map();
function details(tag, mode = 0) {
  if (mode === 0 && languageCache.has(tag)) return languageCache.get(tag);
  // ECMA-402 language identifiers reject private-use-only tags as well as
  // extlang and four-letter language tags accepted by ICU.
  if (!/^(?:[A-Za-z]{2,3}|[A-Za-z]{5,8})(?:-[A-Za-z0-9]{1,8})*$/.test(tag))
    throw new RangeError('Incorrect locale information provided');
  const info = icu('locale', tag, mode);
  if (mode === 0 && languageCache.size < 128) languageCache.set(tag, info);
  return info;
}
function getCanonicalLocales(value) {
  if (value === undefined) return [];
  if (value === null) throw new TypeError('Cannot convert undefined or null to object');
  const input = typeof value === 'string' || value instanceof Locale ? [value] : Object(value);
  const out = new Set();
  const length = Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Number(input.length)));
  for (let i = 0; i < length; i++) {
    if (!(i in input)) continue;
    const item = input[i];
    if (!item || !['string','object','function'].includes(typeof item)) {
      if (item === '') throw new RangeError('Incorrect locale information provided');
      throw new TypeError('Language ID should be string or object');
    }
    out.add(details(String(item)).tag);
  }
  return [...out];
}
function supportedLocalesOf(requested, options) {
  const list = getCanonicalLocales(requested);
  choice(options, 'localeMatcher', ['lookup', 'best fit'], 'best fit');
  return list.filter(tag => details(tag).supported);
}
let fallback;
function defaultLocale() {
  if (fallback) return fallback;
  const tag = icu('default');
  fallback = /^(und|en|en-US-u-va-posix)$/.test(tag) ? 'en-US' : tag;
  return fallback;
}
function localeFor(locales, opts) {
  return supportedLocalesOf(locales, opts)[0] || defaultLocale();
}
function options(value) {
  if (value === null) throw new TypeError('Cannot convert undefined or null to object');
  return value === undefined ? {} : Object(value);
}
function choice(opts, key, choices, dflt) {
  const raw = opts?.[key];
  if (raw === undefined) return dflt;
  const value = String(raw);
  if (choices.includes(value)) return value;
  throw new RangeError('Invalid ' + key + ': ' + value);
}
function integer(value, min, max, dflt) {
  if (value === undefined) return dflt;
  const n = +value;
  if (!(n >= min && n <= max)) throw new RangeError('Value outside supported range');
  return Math.floor(n);
}
function extension(tag, code) {
  const suffix = tag.split('-u-')[1];
  if (!suffix) return;
  const keys = suffix.split('-');
  const start = keys.indexOf(code);
  if (start < 0) return;
  let end = start + 1;
  while (end < keys.length && keys[end].length >= 3) end++;
  return keys.slice(start + 1, end).join('-') || 'true';
}
function extended(tag, changes) {
  const keys = Object.entries(changes).filter(([, value]) => value !== undefined);
  if (!keys.length) return tag;
  const base = details(tag).baseName;
  const from = tag.split('-u-')[1]?.split('-') ?? [];
  const map = new Map();
  for (const part of from) if (part.length === 2) map.set(part, extension(tag, part));
  for (const [code, value] of keys) {
    if (!/^[a-z0-9]{3,8}(?:-[a-z0-9]{3,8})*$/i.test(value)) throw new RangeError('Invalid locale extension');
    map.set(code, String(value));
  }
  return details(base + '-u-' + [...map].map(([key,val]) => key + '-' + val).join('-')).tag;
}
class Locale {
  #details;
  constructor(tag, config) {
    if (!(tag instanceof Locale) && typeof tag !== 'string' && (!tag || typeof tag !== 'object'))
      throw new TypeError('First argument to Intl.Locale constructor must be a string or object');
    const opts = options(config);
    const original = details(String(tag));
    let start = original.tag;
    if (opts.language !== undefined || opts.script !== undefined || opts.region !== undefined) {
      const parts = [opts.language ?? original.language, opts.script ?? original.script, opts.region ?? original.region];
      start = parts.filter(Boolean).join('-') + original.tag.slice(original.baseName.length);
    }
    const result = extended(start, {ca:opts.calendar, co:opts.collation, hc:opts.hourCycle,
      kf:opts.caseFirst, kn:opts.numeric === undefined ? undefined : String(!!opts.numeric), nu:opts.numberingSystem});
    this.#details = details(result);
  }
  get baseName() { return this.#details.baseName; }
  get language() { return this.#details.language || 'und'; }
  get region() { return this.#details.region || undefined; }
  get script() { return this.#details.script || undefined; }
  get calendar() { return extension(this.toString(), 'ca'); }
  get collation() { return extension(this.toString(), 'co'); }
  get hourCycle() { return extension(this.toString(), 'hc'); }
  get caseFirst() { return extension(this.toString(), 'kf'); }
  get numberingSystem() { return extension(this.toString(), 'nu'); }
  get numeric() { return extension(this.toString(), 'kn') === 'true'; }
  getTextInfo() { return {direction:this.#details.rtl ? 'rtl' : 'ltr'}; }
  maximize() { return new Locale(details(this.toString(), 1).tag); }
  minimize() { return new Locale(details(this.toString(), 2).tag); }
  toString() { return this.#details.tag; }
}

function splitFields(result, map, unit) {
  const {text, spans} = result;
  const boundaries = new Set([0, text.length]);
  for (const [start, end] of spans) { boundaries.add(start); boundaries.add(end); }
  const positions = [...boundaries].sort((a,b) => a-b);
  const parts = [];
  for (let i = 1; i < positions.length; i++) {
    const a = positions[i-1], b = positions[i];
    let size = Infinity, field = -1;
    for (const [start,end,id] of spans) {
      if (start <= a && b <= end && end-start < size) { field = id; size = end-start; }
    }
    const value = text.slice(a,b);
    const type = field < 0 ? 'literal' : map(field, value);
    const part = {type, value};
    if (unit && type !== 'literal') part.unit = unit;
    parts.push(part);
  }
  return parts;
}

const styles = ['long','short','narrow'];
const body = new WeakMap();
function store(self, config) { body.set(self, config); }
function data(self, kind) {
  const info = body.get(self);
  if (info?.kind !== kind) throw new TypeError('Incompatible receiver, ' + kind + ' required');
  return info;
}
function numberOptions(locales, config, plural = false) {
  const o = options(config);
  const locale = localeFor(locales, o);
  const tag = extended(locale, {nu:o.numberingSystem});
  const tokens = [], opts = {locale};
  let min = 0, max = 3;
  let style = 'decimal';
  if (plural) opts.type = choice(o,'type',['ordinal','cardinal'],'cardinal');
  else {
    opts.numberingSystem = icu('digits', tag);
    opts.style = style = choice(o, 'style', ['decimal','percent','currency','unit'], 'decimal');
    if (o.currency !== undefined && !/^[a-z]{3}$/i.test(String(o.currency))) throw new RangeError('Invalid currency code');
    if (style === 'currency') {
      if (o.currency === undefined) throw new TypeError('Currency code is required with currency style.');
      opts.currency = String(o.currency).toUpperCase();
      opts.currencyDisplay = choice(o,'currencyDisplay',['symbol','narrowSymbol','code','name'],'symbol');
      opts.currencySign = choice(o,'currencySign',['standard','accounting'],'standard');
      tokens.push('currency/' + opts.currency);
      const code = {code:'iso-code',narrowSymbol:'narrow',name:'full-name'}[opts.currencyDisplay];
      if (code) tokens.push('unit-width-' + code);
      min = max = icu('currencyDigits', tag, opts.currency);
    }
    if (style === 'percent') { tokens.push('percent', 'scale/100'); max = 0; }
    if (style === 'unit') {
      if (o.unit === undefined) throw new TypeError('Unit is required with unit style.');
      opts.unit = String(o.unit);
      opts.unitDisplay = choice(o, 'unitDisplay', styles, 'short');
      if (!/^[a-z]+(?:-per-[a-z]+)?$/.test(opts.unit)) throw new RangeError('Invalid unit');
      tokens.push('unit/' + opts.unit);
      if (opts.unitDisplay !== 'short')
        tokens.push(opts.unitDisplay === 'long' ? 'unit-width-full-name' : 'unit-width-narrow');
    }
  }
  const notation = choice(o,'notation',['standard','compact','scientific','engineering'],'standard');
  const compact = notation === 'compact';
  if (plural) opts.notation = notation;
  opts.minimumIntegerDigits = integer(o.minimumIntegerDigits, 1, 21, 1);
  if (opts.minimumIntegerDigits !== 1) tokens.push('integer-width/+' + '0'.repeat(opts.minimumIntegerDigits));
  const sign = o.minimumSignificantDigits !== undefined || o.maximumSignificantDigits !== undefined;
  const strip = choice(o,'trailingZeroDisplay',['auto','stripIfInteger'],'auto');
  const priority = choice(o,'roundingPriority',['auto','morePrecision','lessPrecision'],'auto');
  const increment = integer(o.roundingIncrement, 1, 5000, 1);
  const compactDefault = compact && !sign && o.minimumFractionDigits === undefined && o.maximumFractionDigits === undefined;
  const roundingMode = choice(o, 'roundingMode', ['ceil','floor','expand','trunc','halfCeil','halfFloor','halfExpand','halfTrunc','halfEven'], 'halfExpand');
  if (increment !== 1 || priority !== 'auto') R.unsupported('Intl.NumberFormat non-default roundingIncrement or roundingPriority');
  if (compactDefault) {
    opts.minimumFractionDigits = opts.maximumFractionDigits = 0;
    opts.minimumSignificantDigits = 1;
    opts.maximumSignificantDigits = 2;
  } else if (sign) {
    const low = opts.minimumSignificantDigits = integer(o.minimumSignificantDigits, 1, 21, 1);
    const high = opts.maximumSignificantDigits = integer(o.maximumSignificantDigits, low, 21, 21);
    tokens.push(core.precision(low, high, true, strip !== 'auto'));
  } else {
    const suppliedMax = integer(o.maximumFractionDigits, 0, 100, undefined);
    const low = opts.minimumFractionDigits = integer(o.minimumFractionDigits, 0, 100, Math.min(min, suppliedMax ?? min));
    const high = opts.maximumFractionDigits = suppliedMax ?? Math.max(low, max);
    if (low > high) throw new RangeError('maximumFractionDigits value is out of range.');
    tokens.push(core.precision(low, high, false, strip !== 'auto'));
  }
  const display = choice(o, 'compactDisplay', ['short','long'], 'short');
  if (compact) tokens.push('compact-' + display);
  else if (notation !== 'standard') tokens.push(notation);
  if (!plural) {
    const group = o.useGrouping;
    const usual = compact ? 'min2' : 'auto';
    opts.useGrouping = group === true ? 'always' : group === undefined || group === 'true' || group === 'false' ?
      usual : !group ? false : choice(o,'useGrouping',['auto','always','min2'],usual);
    if (opts.useGrouping === false) tokens.push('group-off');
    else if (opts.useGrouping === 'always') tokens.push('group-on-aligned');
    else if (opts.useGrouping === 'min2') tokens.push('group-min2');
    opts.notation = notation;
    if (compact) opts.compactDisplay = display;
    opts.signDisplay = choice(o,'signDisplay',['auto','always','never','exceptZero','negative'],'auto');
    const signMode = core.sign(opts.signDisplay, opts.currencySign === 'accounting');
    if (signMode !== 'auto') tokens.push('sign-' + signMode);
  }
  tokens.push('rounding-mode-' + core.rounding(roundingMode));
  const pattern = tokens.join(' ');
  if (plural) {
    const categories = icu('plural',tag,pattern,0,opts.type==='ordinal',true);
    opts.pluralCategories = ['zero','one','two','few','many','other'].filter(cat => categories.includes(cat));
  } else icu('number',tag,pattern,0);
  Object.assign(opts,{roundingIncrement:increment,roundingMode,
    roundingPriority:compactDefault ? 'morePrecision' : priority,trailingZeroDisplay:strip});
  return {kind:plural ? 'PluralRules' : 'NumberFormat',tag,pattern,opts};
}
function formattedNumber(state, value) {
  if (typeof value === 'bigint') value = String(value);
  else if (typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(value.trim()))
    value = value.trim();
  else value = +value;
  const result = icu('number',state.tag,state.pattern,value);
  result.numeric = Number(value);
  return result;
}
function numberParts(result, unit) {
  return splitFields(result, field => {
    if (field === 0) {
      if (Number.isNaN(result.numeric)) return 'nan';
      if (!Number.isFinite(result.numeric)) return 'infinity';
    }
    return core.numberField(field, result.numeric < 0 || Object.is(result.numeric, -0));
  }, unit);
}
function NumberFormat(locales, config) {
  if (!new.target) return new NumberFormat(locales, config);
  store(this, numberOptions(locales, config));
}
Object.defineProperty(NumberFormat.prototype,'format',{configurable:true,get() {
  const info = data(this, 'NumberFormat');
  return info.format ??= value => formattedNumber(info, value).text;
}});
define(NumberFormat.prototype,'formatToParts',function formatToParts(value) {
  return numberParts(formattedNumber(data(this, 'NumberFormat'), value));
});

class PluralRules {
  constructor(locales, config) { store(this, numberOptions(locales, config, true)); }
  select(value) {
    const info = data(this,'PluralRules');
    return icu('plural',info.tag,info.pattern,+value,info.opts.type === 'ordinal',false);
  }
}

const textual = ['narrow', 'short', 'long'];
const numeric = ['numeric','2-digit'];
const dateFields = {weekday:textual, era:textual, year:numeric, month:[...numeric, ...textual],
  day:numeric, dayPeriod:textual, hour:numeric, minute:numeric, second:numeric,
  timeZoneName:['short','long','shortOffset','longOffset','shortGeneric','longGeneric']};
const dateStyles = ['full','long','medium','short'];
const cycles = ['h11','h12','h23','h24'];
function componentPattern(tag, pattern, fields, cycle, style, temporal) {
  if (extension(tag, 'ca') !== 'iso8601' || !R.temporalCore || fields.era) return pattern;
  let {year = '', month = '', day = '', weekday = ''} = fields;
  if (style) {
    year = day = 'numeric';
    month = style === 'short' ? 'numeric' : style === 'medium' ? 'short' : 'long';
    if (style === 'full') weekday = 'long';
  }
  const iso = R.temporalCore.isoPattern(year, month, day, weekday);
  if (!iso) return pattern;
  let date = '';
  for (const [key, value] of Object.entries({year, month, day, weekday}))
    if (value) date += core.dateSymbol(key, value, cycle);
  const base = icu('datePattern', tag, date, dateStyles.indexOf(style), -1, temporal).pattern;
  return pattern.replace(base, iso);
}
function dateOptions(locales, config, defaults) {
  const o = options(config);
  const locale = localeFor(locales, o);
  const tag = extended(locale,{ca:o.calendar,nu:o.numberingSystem});
  const zoneValue = o.timeZone;
  const zoneId = zoneValue === undefined ? undefined : String(zoneValue);
  const zone = zoneId && /^[+-]/.test(zoneId) && R.temporalZone
    ? R.temporalZone(zoneId) : icu('zone', tag, zoneId);
  let cycle = choice(o,'hourCycle',cycles,extension(tag,'hc')) ?? '';
  if (o.hour12 !== undefined) cycle = o.hour12 ? 'h12' : 'h23';
  const requested = {};
  for (const key in dateFields) {
    const value = choice(o,key,dateFields[key]);
    if (value !== undefined) requested[key] = value;
  }
  if (o.fractionalSecondDigits !== undefined)
    requested.fractionalSecondDigits = integer(o.fractionalSecondDigits,1,3);
  // Preserve the requested fields separately from the defaults. A formatter
  // with no requested fields adapts to the date or time supplied at use.
  const requestedFields = { ...requested };
  const ds = choice(o,'dateStyle',dateStyles);
  const ts = choice(o,'timeStyle',dateStyles);
  if ((ds || ts) && Object.keys(requested).length) throw new TypeError('Cannot mix dateStyle or timeStyle with fields');
  if (ds && defaults === 'time' || ts && defaults === 'date') throw new TypeError('Invalid style');
  const time = ['hour','minute','second','fractionalSecondDigits','dayPeriod'].some(k => k in requested);
  const date = ['year','month','day','weekday'].some(k => k in requested);
  if (!ds && !ts && ((!time && !date) || (defaults === 'time' && !time) || (defaults === 'date' && !date))) {
    if (defaults !== 'time') Object.assign(requested,{year:'numeric',month:'numeric',day:'numeric'});
    if (defaults === 'time' || defaults === 'all') Object.assign(requested,{hour:'numeric',minute:'numeric',second:'numeric'});
  }
  let skeleton = '';
  for (const [key, value] of Object.entries(requested))
    skeleton += key === 'fractionalSecondDigits' ? 'S'.repeat(value) : core.dateSymbol(key,value,cycle);
  const result = icu('datePattern', tag, skeleton, dateStyles.indexOf(ds), dateStyles.indexOf(ts));
  const pattern = componentPattern(tag, result.pattern, requested, cycle, ds, false);
  const opts = {locale, calendar:extension(tag, 'ca') === 'iso8601' ? 'iso8601'
      : result.calendar === 'gregorian' ? 'gregory' : result.calendar,
    numberingSystem:icu('digits', tag), timeZone:zone};
  if (requested.hour || ts) {
    const ch = pattern.replace(/'[^']*'/g,'').match(/[KhHk]/)?.[0];
    opts.hourCycle = ({K:'h11',h:'h12',H:'h23',k:'h24'})[ch] ?? cycles[result.hourCycle];
    opts.hour12 = opts.hourCycle === 'h11' || opts.hourCycle === 'h12';
  }
  if (ds) opts.dateStyle = ds;
  if (ts) opts.timeStyle = ts;
  if (!ds && !ts) {
    for (const key of Object.keys(requested)) {
      const ch = {year:'y',month:'[ML]',day:'d',hour:'[hHkK]',minute:'m',second:'s'}[key];
      const n = ch && pattern.replace(/'[^']*'/g,'').match(new RegExp(ch + '+'))?.[0].length;
      opts[key] = !n || n > 2 ? requested[key] : n === 2 ? '2-digit' : 'numeric';
    }
  }
  return {kind:'DateTimeFormat', tag, pattern, opts, requestedFields, zoneId, cycle};
}
function formatInZone(tag, pattern, zone, milliseconds) {
  const id = /^[+-]/.test(zone) ? 'GMT' + zone : zone;
  return icu('date', tag, pattern, id, milliseconds);
}
function temporalFormat(info, value, localeString) {
  const {kind, calendar, zone, milliseconds} = value;
  const yearMonth = kind === 'PlainYearMonth';
  const monthDay = kind === 'PlainMonthDay';
  const zoned = kind === 'ZonedDateTime';
  const instant = kind === 'Instant';
  if (zoned && (!localeString || info.zoneId !== undefined))
    throw new TypeError('Invalid time zone for ZonedDateTime');
  const calendarId = extension(info.tag, 'ca') === 'iso8601' ? 'iso8601' : info.opts.calendar;
  if (calendar && calendar !== calendarId && (calendar !== 'iso8601' || yearMonth || monthDay))
    throw new RangeError('Mismatched calendars.');
  const date = kind !== 'PlainTime';
  const time = instant || zoned || kind === 'PlainTime' || kind === 'PlainDateTime';
  if (localeString && (!time && info.opts.timeStyle || !date && info.opts.dateStyle))
    throw new TypeError('Invalid date/time style');
  // The first ICU match may change a field's width (e.g. a textual
  // month becomes numeric). Rebuild from the resolved skeleton, keeping
  // only the components selected explicitly for this formatter.
  const selected = { ...info.requestedFields };
  for (const key of Object.keys(selected)) selected[key] = info.opts[key];
  const hadFields = Object.keys(selected).some(key => key !== 'timeZoneName');
  if (!date) for (const k of ['weekday', 'era', 'year', 'month', 'day']) delete selected[k];
  if (!time) for (const k of ['hour', 'minute', 'second', 'fractionalSecondDigits', 'dayPeriod']) delete selected[k];
  if (yearMonth || monthDay) {
    delete selected.weekday;
    if (yearMonth) delete selected.day;
    if (monthDay) { delete selected.era; delete selected.year; }
  }
  if (!instant && !zoned) delete selected.timeZoneName;
  let ds = date ? info.opts.dateStyle : undefined;
  let ts = time ? info.opts.timeStyle : undefined;
  if ((yearMonth || monthDay) && ds) {
    const numeric = ds === 'short';
    if (yearMonth) selected.year = numeric ? '2-digit' : 'numeric';
    if (monthDay) selected.day = 'numeric';
    selected.month = numeric ? 'numeric' : ds === 'medium' ? 'short' : 'long';
    ds = undefined;
  }
  if (!ds && !ts && !Object.keys(selected).some(key => key !== 'timeZoneName')) {
    if (hadFields || info.opts.dateStyle || info.opts.timeStyle)
      throw new TypeError('Incompatible date/time fields');
    if (date) {
      if (!monthDay) selected.year = 'numeric';
      selected.month = 'numeric';
      if (!yearMonth) selected.day = 'numeric';
    }
    if (time) Object.assign(selected, {hour:'numeric', minute:'numeric', second:'numeric'});
    if (zoned && !selected.timeZoneName) selected.timeZoneName = 'short';
  }
  let skeleton = '';
  for (const [key, option] of Object.entries(selected))
    skeleton += key === 'fractionalSecondDigits' ? 'S'.repeat(option) : core.dateSymbol(key, option, info.cycle);
  const result = icu('datePattern', info.tag, skeleton, dateStyles.indexOf(ds), dateStyles.indexOf(ts), true, !instant && !zoned);
  const pattern = componentPattern(info.tag, result.pattern, selected, info.cycle, ds, true);
  return formatInZone(info.tag, pattern, instant ? info.opts.timeZone : zone ?? 'UTC', milliseconds);
}
R.temporalLocaleString = (value, locales, config) =>
  temporalFormat(dateOptions(locales, config), value, true).text.replace(/\u202f/g,' ');
function formattedDate(info, input) {
  const temporal = R.temporalFields?.(input);
  if (temporal) return temporalFormat(info, temporal, false);
  const value = input === undefined ? Date.now() : +input;
  if (!(Math.abs(value) <= 8640000000000000)) throw new RangeError('Invalid time value');
  return formatInZone(info.tag, info.pattern, info.opts.timeZone, Math.trunc(value));
}
function DateTimeFormat(locales, config) {
  if (!new.target) return new DateTimeFormat(locales, config);
  store(this, dateOptions(locales, config));
}
Object.defineProperty(DateTimeFormat.prototype,'format',{configurable:true,get() {
  const info = data(this,'DateTimeFormat');
  return info.format ??= value => formattedDate(info, value).text.replace(/\u202f/g,' ');
}});
define(DateTimeFormat.prototype,'formatToParts',function formatToParts(value) {
  return splitFields(formattedDate(data(this,'DateTimeFormat'),value), core.dateField);
});
for (const [name, defaults] of [['toLocaleString','all'],['toLocaleDateString','date'],['toLocaleTimeString','time']]) {
  define(Date.prototype,name,{[name](locales, config) {
    const value = Date.prototype.getTime.call(this);
    if (Number.isNaN(value)) return 'Invalid Date';
    return formattedDate(dateOptions(locales,config,defaults),value).text.replace(/\u202f/g,' ');
  }}[name]);
}
for (const kind of [Number,BigInt]) {
  const unwrap = kind.prototype.valueOf;
  define(kind.prototype,'toLocaleString',function toLocaleString(locales, config) {
    return new NumberFormat(locales,config).format(unwrap.call(this));
  });
}

function Collator(locales, config) {
  if (!new.target) return new Collator(locales,config);
  const o = options(config);
  const locale = localeFor(locales,o);
  const opts = {locale,usage:choice(o,'usage',['sort','search'],'sort'),
    sensitivity:choice(o,'sensitivity',['base','case','accent','variant'],'variant'),
    ignorePunctuation:o.ignorePunctuation === undefined ? locale.startsWith('th') : !!o.ignorePunctuation,
    collation:o.collation ?? extension(locale,'co') ?? 'default',
    numeric: o.numeric === undefined ? extension(locale,'kn') === 'true' : !!o.numeric,
    caseFirst:choice(o,'caseFirst',['upper','lower','false'],extension(locale,'kf') ?? 'false')};
  const tag = extended(locale, {co: opts.usage === 'search' ? 'search' :
    opts.collation === 'default' ? undefined : opts.collation});
  const args = [['base','case','accent','variant'].indexOf(opts.sensitivity),
    opts.numeric,opts.ignorePunctuation,['false','upper','lower'].indexOf(opts.caseFirst)];
  store(this,{kind:'Collator',opts,compare:(a,b) => icu('compare',tag,String(a),String(b),...args)});
}
Object.defineProperty(Collator.prototype,'compare',{configurable:true,get() { return data(this,'Collator').compare; }});
define(String.prototype,'localeCompare',function localeCompare(other, locales, config) {
  if (this == null) throw new TypeError('String receiver required');
  return new Collator(locales,config).compare(String(this), other);
});
for (const [name, op] of [['toLocaleLowerCase','lower'],['toLocaleUpperCase','upper']]) {
  define(String.prototype,name,{[name](locales) {
    if (this == null) throw new TypeError('String receiver required');
    return icu(op,localeFor(locales),String(this));
  }}[name]);
}

const granularities = ['grapheme','word','sentence'];
class Segments {
  #ends;
  #source;
  #word;
  constructor(info, input) {
    this.#source = input;
    this.#word = info.granularity === 'word';
    this.#ends = icu('segments',info.locale,input,granularities.indexOf(info.granularity));
  }
  #get(i) {
    const input = this.#source;
    const index = i === 0 ? 0 : this.#ends[i-2];
    const record = {segment:input.slice(index,this.#ends[i]), index, input};
    if (this.#word) record.isWordLike = this.#ends[i+1];
    return record;
  }
  *[Symbol.iterator]() {
    for (let i = 0; i < this.#ends.length; i += 2) yield this.#get(i);
  }
  containing(index) {
    index = Math.trunc(+index) || 0;
    if (index < 0 || index >= this.#source.length) return;
    let lo = 0, hi = this.#ends.length / 2;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (index < this.#ends[mid*2]) hi = mid;
      else lo = mid + 1;
    }
    return this.#get(lo*2);
  }
}
class Segmenter {
  constructor(locales, config) {
    const opts = options(config);
    store(this,{kind:'Segmenter',opts:{locale:localeFor(locales,opts),
      granularity:choice(opts,'granularity',granularities,'grapheme')}});
  }
  segment(input) { return new Segments(data(this, 'Segmenter').opts, String(input)); }
}
const listKinds = ['conjunction','disjunction','unit'];
function formatList(info, items) {
  const input = [];
  if (items !== undefined) for (const item of items) {
    if (typeof item !== 'string') throw new TypeError('List items must be strings');
    input.push(item);
  }
  return icu('list',info.locale,listKinds.indexOf(info.type),styles.indexOf(info.style),...input);
}
class ListFormat {
  constructor(locales, config) {
    const o = options(config);
    store(this,{kind:'ListFormat',opts:{locale:localeFor(locales,o),type:choice(o,'type',listKinds,'conjunction'),
      style:choice(o,'style',styles,'long')}});
  }
  format(items) { return formatList(data(this,'ListFormat').opts, items).text; }
  formatToParts(items) {
    return splitFields(formatList(data(this,'ListFormat').opts,items),f=>f===1?'element':'literal');
  }
}

const units = ['year','quarter','month','week','day','hour','minute','second'];
function relative(info, number, unit) {
  number = +number;
  unit = String(unit).replace(/s$/, '');
  if (!Number.isFinite(number) || !units.includes(unit)) throw new RangeError('Invalid relative date');
  const result = icu('relative',info.tag,styles.indexOf(info.opts.style),units.indexOf(unit),
    info.opts.numeric==='auto',number);
  result.numeric = number;
  result.unit = unit;
  return result;
}
class RelativeTimeFormat {
  constructor(locales, config) {
    const o = options(config), locale = localeFor(locales,o);
    const tag = extended(locale,{nu:o.numberingSystem});
    store(this,{kind:'RelativeTimeFormat',tag,opts:{locale,style:choice(o,'style',styles,'long'),
      numeric:choice(o,'numeric',['always','auto'],'always'),numberingSystem:icu('digits',tag)}});
  }
  format(value, unit) { return relative(data(this,'RelativeTimeFormat'),value,unit).text; }
  formatToParts(value,unit) {
    const result = relative(data(this,'RelativeTimeFormat'),value,unit);
    return numberParts(result,result.unit);
  }
}
for (const Ctor of [Locale,NumberFormat,DateTimeFormat,Collator,PluralRules,Segmenter,ListFormat,RelativeTimeFormat]) {
  define(Intl,Ctor.name,Ctor);
  Object.defineProperty(Ctor.prototype,keyTag,{value:'Intl.' + Ctor.name,configurable:true});
  if (Ctor === Locale) continue;
  define(Ctor,'supportedLocalesOf',supportedLocalesOf);
  define(Ctor.prototype,'resolvedOptions',function resolvedOptions() {
    const opts = {...data(this,Ctor.name).opts};
    if (opts.pluralCategories) opts.pluralCategories = opts.pluralCategories.slice();
    return opts;
  });
}
define(Intl,'getCanonicalLocales',getCanonicalLocales);
Object.defineProperty(Intl,keyTag,{value:'Intl',configurable:true});
define(globalThis,'Intl',Intl);
