///|
/// ISO 8601 / RFC 9557 lexical reader. Do not use Date.parse: it accepts
/// non-ISO alternatives, applies a local time zone and drops nanoseconds.
priv suberror InvalidISO {
  Malformed
}

///|
priv struct Reader {
  text : String
  mut pos : Int32
}

///|
fn Reader::new(text : String) -> Reader {
  { text, pos: 0, }
}

///|
fn Reader::done(self : Reader) -> Bool {
  self.pos >= self.text.length()
}

///|
fn Reader::digit(self : Reader) -> Bool {
  !self.done() && self.text[self.pos] >= 48 && self.text[self.pos] <= 57
}

///|
fn Reader::take(self : Reader, token : String) -> Bool {
  let end = self.pos + token.length()
  if end <= self.text.length() && self.text[self.pos:end] == token[:] {
    self.pos = end
    true
  } else {
    false
  }
}

///|
fn Reader::digits(self : Reader, count : Int32) -> Int32 raise InvalidISO {
  let mut n = 0
  for _ in 0..<count {
    guard self.digit() else { raise Malformed }
    n = n * 10 + self.text[self.pos].to_int() - 48
    self.pos += 1
  }
  n
}

///|
fn Reader::fraction(self : Reader) -> Int32 raise InvalidISO {
  guard self.digit() else { raise Malformed }
  let mut number = 0
  for _ in 0..<9 {
    number *= 10
    if self.digit() {
      number += self.text[self.pos].to_int() - 48
      self.pos += 1
    }
  }
  if self.digit() {
    raise Malformed
  }
  number
}

///|
fn Reader::clock(
  self : Reader,
  offset : Bool,
  minute_only : Bool,
) -> @bigint.BigInt raise InvalidISO {
  let hour = self.digits(2)
  guard hour <= 23 else { raise Malformed }
  let mut result = @bigint.BigInt::from_int(hour) * unit_size(4)
  let separated = self.take(":")
  if separated || self.digit() {
    let minute = self.digits(2)
    guard minute <= 59 else { raise Malformed }
    result = result + @bigint.BigInt::from_int(minute) * unit_size(5)
    if !minute_only && (if separated { self.take(":") } else { self.digit() }) {
      let second = self.digits(2)
      guard second <= 59 || (!offset && second == 60) else { raise Malformed }
      result = result +
        @bigint.BigInt::from_int(clamp(second, 0, 59)) * unit_size(6)
      if self.take(".") || self.take(",") {
        result = result + @bigint.BigInt::from_int(self.fraction())
      }
    }
  }
  result
}

///|
fn Reader::offset(
  self : Reader,
  minute_only : Bool,
) -> @bigint.BigInt raise InvalidISO {
  let negative = self.take("-")
  guard negative || self.take("+") else { raise Malformed }
  let value = self.clock(true, minute_only)
  if negative {
    -value
  } else {
    value
  }
}

///|
fn parse_offset(text : String, minute_only : Bool) -> @bigint.BigInt {
  let reader = Reader::new(text)
  let value = reader.offset(minute_only) catch { Malformed => return day_ns }
  if reader.done() {
    value
  } else {
    day_ns
  }
}

///|
fn Reader::year(self : Reader) -> Int32 raise InvalidISO {
  if self.take("-") {
    let year = self.digits(6)
    guard year != 0 else { raise Malformed }
    -year
  } else {
    self.digits(if self.take("+") { 6 } else { 4 })
  }
}

///|
fn month_day_only(raw : String) -> Bool {
  let n = raw.length()
  n == 4 || (n == 5 && raw[2] == 45) || raw.has_prefix("--")
}

///|
fn date_like_time(raw : String) -> Bool {
  // A compact time without a leading T is ambiguous even when only its
  // prefix resembles a month-day or year-month. A trailing UTC offset
  // doesn't disambiguate the prefix. The v26 reader treats DD=00 as
  // ambiguous too, but only for actual months.
  let parse = () => {
    let reader = Reader::new(raw)
    let month = reader.digits(2)
    let separated = reader.take("-")
    let day = reader.digits(2)
    if month >= 1 && month <= 12 && day <= days_in_month(1972, month) {
      true
    } else if separated {
      false
    } else {
      ignore(reader.take("-"))
      let last = reader.digits(2)
      last >= 1 && last <= 12
    }
  }
  parse() catch {
    Malformed => false
  }
}

///|
priv struct Annotations {
  zone : String
  calendar : String
}

///|
fn zone_character(c : Char) -> Bool {
  c is ('0'..<='9' | 'a'..<='z' | 'A'..<='Z' | '.' | '_' | '-' | '+' | '/')
}

///|
fn annotations(items : Array[StringView]) -> Annotations raise InvalidISO {
  let mut calendar = ""
  let mut critical_calendar = false
  let mut zone = ""
  for i = 1; i < items.length(); i = i + 1 {
    let item = items[i]
    guard item.length() > 1 && item.has_suffix("]") else { raise Malformed }
    let critical = item.has_prefix("!")
    let field = item[if critical { 1 } else { 0 }:item.length() - 1]
    match field.split_once("=") {
      Some((key, value)) => {
        guard !key.is_empty() &&
          !value.is_empty() &&
          key.all(c => c is ('a'..<='z' | '0'..<='9' | '-' | '_')) &&
          value.all(c => c is ('a'..<='z' | 'A'..<='Z' | '0'..<='9' | '-')) else {
          raise Malformed
        }
        if key == "u-ca" {
          if calendar.is_empty() {
            calendar = value.to_lower().to_owned()
            critical_calendar = critical
          } else if critical || critical_calendar {
            raise Malformed
          }
        } else if critical {
          raise Malformed
        }
      }
      None => {
        guard i == 1 && !field.is_empty() else { raise Malformed }
        zone = field.to_owned()
        if field.has_prefix("+") || field.has_prefix("-") {
          guard parse_offset(zone, true) != day_ns else { raise Malformed }
        } else {
          guard zone.all(zone_character) else { raise Malformed }
        }
      }
    }
  }
  { zone, calendar: if calendar == "" { "iso8601" } else { calendar }, }
}

///|
fn parse_iso(
  input : String,
  kind : String,
  emit : (
    Int32,
    Int32,
    Int32,
    @bigint.BigInt,
    Int32,
    @bigint.BigInt,
    String,
    String,
  ) -> Unit,
) -> Unit raise InvalidISO {
  let items = input.split("[").to_array()
  guard !items.is_empty() else { raise Malformed }
  let note = annotations(items)
  let text = items[0].to_owned()
  let reader = Reader::new(text)
  let mut year = 1972
  let mut month = 1
  let mut day = 1
  let mut partial = false
  let mut has_time = false
  let mut time = 0N
  let looks_full = text.length() >= 8 &&
    (
      text.has_prefix("+") ||
      text.has_prefix("-") ||
      (text.length() >= 10 && text[4] == 45 && text[7] == 45) ||
      text[:8].all(c => c is ('0'..<='9'))
    )
  if kind == "time" && !looks_full {
    let prefix = reader.take("T") || reader.take("t")
    if !prefix && date_like_time(text) {
      raise Malformed
    }
    has_time = true
  } else if kind == "monthday" && month_day_only(text) {
    ignore(reader.take("--"))
    month = reader.digits(2)
    ignore(reader.take("-"))
    day = reader.digits(2)
    partial = true
  } else {
    year = reader.year()
    let separated = reader.take("-")
    month = reader.digits(2)
    if kind == "yearmonth" && reader.done() {
      partial = true
    } else {
      if separated && !reader.take("-") {
        raise Malformed
      }
      day = reader.digits(2)
      has_time = reader.take("T") || reader.take("t") || reader.take(" ")
    }
  }
  guard day > 0 && day <= days_in_month(year, month) else { raise Malformed }
  if partial && note.calendar != "iso8601" {
    raise Malformed
  }
  let mut offset_kind = 0
  let mut offset = 0N
  if has_time {
    time = reader.clock(false, false)
    if reader.take("Z") || reader.take("z") {
      offset_kind = 2
    } else if !reader.done() {
      offset = reader.offset(false)
      offset_kind = 1
    }
  }
  guard reader.done() else { raise Malformed }
  match kind {
    "instant" => if offset_kind == 0 { raise Malformed }
    "zoned" => if note.zone.is_empty() { raise Malformed }
    "zone" => if note.zone.is_empty() && offset_kind == 0 { raise Malformed }
    "time" => if !has_time || offset_kind == 2 { raise Malformed }
    _ => if offset_kind == 2 { raise Malformed }
  }
  emit(year, month, day, time, offset_kind, offset, note.zone, note.calendar)
}

///|
fn read_iso(
  input : String,
  kind : String,
  emit : (
    Int32,
    Int32,
    Int32,
    @bigint.BigInt,
    Int32,
    @bigint.BigInt,
    String,
    String,
  ) -> Unit,
) -> Bool {
  parse_iso(input, kind, emit) catch {
    Malformed => return false
  }
  true
}
