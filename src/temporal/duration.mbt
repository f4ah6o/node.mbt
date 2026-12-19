///|
fn valid_duration(fields : FixedArray[@bigint.BigInt]) -> Bool {
  let mut negative = false
  let mut positive = false
  for i in 0..<10 {
    let n = fields[i]
    negative = negative || n < 0N
    positive = positive || n > 0N
    if (negative && positive) || (i < 3 && n.abs() >= 4294967296N) {
      return false
    }
  }
  time_sum(fields, 3).abs() < 9007199254740992000000000N
}

///|
fn read_duration(input : String) -> FixedArray[Double] raise InvalidISO {
  let reader = Reader::new(input.to_upper())
  let negative = reader.take("-")
  if !negative {
    ignore(reader.take("+"))
  }
  guard reader.take("P") else { raise Malformed }
  let fields : FixedArray[@bigint.BigInt] = FixedArray::make(10, 0N)
  let mut previous = -1
  let mut clock = false
  while !reader.done() {
    if !clock && reader.take("T") {
      clock = true
    }
    guard reader.digit() else { raise Malformed }
    let mut number = 0N
    while reader.digit() {
      number = number * 10N + @bigint.BigInt::from_int(reader.digits(1))
      if number > 9007199254740992000000000N {
        raise Malformed
      }
    }
    let fraction = if reader.take(".") || reader.take(",") {
      Some(reader.fraction())
    } else {
      None
    }
    let index = if clock {
      if reader.take("H") {
        4
      } else if reader.take("M") {
        5
      } else if reader.take("S") {
        6
      } else {
        raise Malformed
      }
    } else if reader.take("Y") {
      0
    } else if reader.take("M") {
      1
    } else if reader.take("W") {
      2
    } else if reader.take("D") {
      3
    } else {
      raise Malformed
    }
    // v26 accepts repeated fields in sequence and uses the final value.
    guard previous <= index else { raise Malformed }
    previous = index
    fields[index] = number
    if fraction is Some(fraction) {
      guard clock && reader.done() else { raise Malformed }
      let mut left = @bigint.BigInt::from_int(fraction) *
        unit_size(index) /
        1000000000N
      for i = index + 1; i < 10; i = i + 1 {
        fields[i] = left / unit_size(i)
        left = left % unit_size(i)
      }
    }
  }
  guard previous >= 0 && valid_duration(fields) else { raise Malformed }
  fields.map(n => (if negative { -n } else { n }).to_double())
}

///|
fn parse_duration(input : String) -> FixedArray[Double] {
  read_duration(input) catch {
    Malformed => []
  }
}

///|
fn duration_text(
  fields : FixedArray[@bigint.BigInt],
  precision : Int32,
) -> String {
  let mut date = ""
  let mut clock = ""
  let mut negative = false
  let units = ["Y", "M", "W", "D", "H", "M"]
  for i in 0..<6 {
    if fields[i] == 0N {
      continue
    }
    negative = negative || fields[i] < 0N
    let text = fields[i].abs().to_string() + units[i]
    if i < 4 {
      date += text
    } else {
      clock += text
    }
  }
  let value = time_sum(fields, 6)
  negative = negative || value < 0N
  if precision >= 0 || value != 0N || (date.is_empty() && clock.is_empty()) {
    let fraction = (value.abs() % 1000000000N).to_int()
    clock += (value.abs() / 1000000000N).to_string() +
      fraction_text(fraction, precision) +
      "S"
  }
  let prefix = if negative { "-P" } else { "P" }
  prefix + date + (if clock.is_empty() { "" } else { "T" + clock })
}

///|
fn temporal_unit(raw : String) -> Int32 {
  match raw {
    "year" | "years" => 0
    "month" | "months" => 1
    "week" | "weeks" => 2
    "day" | "days" => 3
    "hour" | "hours" => 4
    "minute" | "minutes" => 5
    "second" | "seconds" => 6
    "millisecond" | "milliseconds" => 7
    "microsecond" | "microseconds" => 8
    "nanosecond" | "nanoseconds" => 9
    _ => -1
  }
}

///|
fn valid_mode(mode : String) -> Bool {
  match mode {
    "ceil"
    | "floor"
    | "expand"
    | "trunc"
    | "halfCeil"
    | "halfFloor"
    | "halfExpand"
    | "halfTrunc"
    | "halfEven" => true
    _ => false
  }
}

///|
fn valid_increment(unit : Int32, value : Int32, instant : Bool) -> Bool {
  if value < 1 || value > 1000000000 {
    return false
  }
  if unit < 4 {
    return true
  }
  if instant {
    return day_ns % (unit_size(unit) * @bigint.BigInt::from_int(value)) == 0N
  }
  let upper = if unit == 4 { 24 } else if unit <= 6 { 60 } else { 1000 }
  value < upper && upper % value == 0
}
