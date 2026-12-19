///|
/// Durations and instants cross the FFI as ECMAScript BigInt values. Do
/// arithmetic before converting any individual field to an API Number.
let day_ns : @bigint.BigInt = 86400000000000N

///|
let instant_bound : @bigint.BigInt = 8640000000000000000000N

///|
fn unit_size(index : Int32) -> @bigint.BigInt {
  match index {
    2 => 604800000000000N
    3 => day_ns
    4 => 3600000000000N
    5 => 60000000000N
    6 => 1000000000N
    7 => 1000000N
    8 => 1000N
    _ => 1N
  }
}

///|
fn split_days(value : @bigint.BigInt) -> Int32 {
  if value < 0N {
    ((value + 1N) / day_ns).to_int() - 1
  } else {
    (value / day_ns).to_int()
  }
}

///|
fn clock_of(value : @bigint.BigInt) -> @bigint.BigInt {
  let part = value % day_ns
  if part < 0N {
    part + day_ns
  } else {
    part
  }
}

///|
fn instant_milliseconds(value : @bigint.BigInt) -> Double {
  let ms = if value >= 0N {
    value / 1000000N
  } else {
    (value + 1N) / 1000000N - 1N
  }
  ms.to_double()
}

///|
fn rounded(
  value : @bigint.BigInt,
  quantum : @bigint.BigInt,
  mode : String,
  instant : Bool,
) -> @bigint.BigInt {
  guard quantum > 0N else { return value }
  let magnitude = value.abs()
  let remainder = magnitude % quantum
  if remainder == 0N {
    return value
  }
  let trunc = magnitude - remainder
  let negative = value < 0N
  let up = match mode {
    "ceil" => !negative
    "floor" => negative
    "trunc" => instant && negative
    "expand" => !instant || !negative
    _ if remainder * 2N != quantum => remainder * 2N > quantum
    "halfCeil" => !negative
    "halfFloor" => negative
    "halfTrunc" => instant && negative
    "halfEven" => trunc / quantum % 2N != 0N
    _ => !instant || !negative
  }
  let absolute = if up { trunc + quantum } else { trunc }
  if negative {
    -absolute
  } else {
    absolute
  }
}

///|
fn clock_fields(time : @bigint.BigInt) -> FixedArray[Int32] {
  let mut rest = clock_of(time)
  FixedArray::makei(6, i => {
    let size = unit_size(i + 4)
    let field = (rest / size).to_int()
    rest = rest % size
    field
  })
}

///|
fn make_clock(fields : FixedArray[Int32], reject : Bool) -> @bigint.BigInt {
  let mut value = 0N
  for i in 0..<6 {
    let upper = if i == 0 { 23 } else if i < 3 { 59 } else { 999 }
    let field = clamp(fields[i], 0, upper)
    if reject && field != fields[i] {
      return -1N
    }
    value = value + @bigint.BigInt::from_int(field) * unit_size(i + 4)
  }
  value
}

///|
fn fraction_text(ns : Int32, precision : Int32) -> String {
  if precision == 0 || (precision == -1 && ns == 0) {
    return ""
  }
  let digits = pad(ns, 9)
  if precision == -1 {
    "." + digits.trim_end(chars="0").to_owned()
  } else {
    "." + digits[:precision].to_owned()
  }
}

///|
fn clock_text(time : @bigint.BigInt, precision : Int32) -> String {
  let parts = clock_fields(time)
  let text = pad(parts[0], 2) + ":" + pad(parts[1], 2)
  if precision == -2 {
    return text
  }
  let fraction = parts[3] * 1000000 + parts[4] * 1000 + parts[5]
  text + ":" + pad(parts[2], 2) + fraction_text(fraction, precision)
}

///|
fn offset_text(offset : @bigint.BigInt, minute : Bool) -> String {
  let value = if minute {
    rounded(offset, unit_size(5), "halfExpand", false)
  } else {
    offset
  }
  let prefix = if value < 0N { "-" } else { "+" }
  let precision = if value % unit_size(5) == 0N { -2 } else { -1 }
  prefix + clock_text(value.abs(), precision)
}

///|
/// Year/month/week durations depend on a calendar and are resolved before
/// passing a duration to clock arithmetic. A day without a zone is 24 h.
fn time_sum(
  values : FixedArray[@bigint.BigInt],
  start : Int32,
) -> @bigint.BigInt {
  let mut result = 0N
  for i in start..<10 {
    result = result + values[i] * unit_size(i)
  }
  result
}

///|
fn balance_time(value : @bigint.BigInt, largest : Int32) -> FixedArray[Double] {
  let mut remaining = value.abs()
  let negative = value < 0N
  FixedArray::makei(10, i => {
    if i < largest {
      0.0
    } else {
      let divisor = unit_size(i)
      let count = remaining / divisor
      remaining = remaining % divisor
      (if negative { -count } else { count }).to_double()
    }
  })
}

///|
/// Round a duration total once, at the Number boundary. Both operands are
/// exact nanosecond counts. Direct Number division loses low bits when the
/// counts exceed 2^53, and adding the whole portion separately double rounds.
fn duration_ratio(ns : @bigint.BigInt, width : @bigint.BigInt) -> Double {
  guard ns != 0N && width > 0N else { return 0.0 }
  let magnitude = ns.abs()
  let candidate = magnitude.bit_length() - width.bit_length()
  let lower = if candidate >= 0 {
    magnitude < width << candidate
  } else {
    magnitude << -candidate < width
  }
  let shift = if lower { 53 - candidate } else { 52 - candidate }
  let numerator = if shift > 0 { magnitude << shift } else { magnitude }
  let denominator = if shift < 0 { width << -shift } else { width }
  let whole = numerator / denominator
  let twice = numerator % denominator * 2N
  let rounded = if twice > denominator ||
    (twice == denominator && whole % 2N == 1N) {
    whole + 1N
  } else {
    whole
  }
  let value = @math.scalbn(rounded.to_double(), -shift)
  if ns < 0N {
    -value
  } else {
    value
  }
}
