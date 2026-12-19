///|
/// ISO calendar arithmetic uses a day number relative to 1970-01-01.
/// The additional day at the lower end accommodates offsets west of UTC.
const MinDay : Int32 = -100000001

///|
const MaxDay : Int32 = 100000000

///|
const InvalidDay : Int32 = 200000000

///|
fn floor_div(n : Int32, d : Int32) -> Int32 {
  if n < 0 {
    (n + 1) / d - 1
  } else {
    n / d
  }
}

///|
fn modulo(n : Int32, d : Int32) -> Int32 {
  let x = n % d
  if x < 0 {
    x + d
  } else {
    x
  }
}

///|
fn leap_year(year : Int32) -> Bool {
  year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
}

///|
fn days_in_month(year : Int32, month : Int32) -> Int32 {
  match month {
    2 => if leap_year(year) { 29 } else { 28 }
    4 | 6 | 9 | 11 => 30
    1 | 3 | 5 | 7 | 8 | 10 | 12 => 31
    _ => 0
  }
}

///|
/// Count complete years (including astronomical year zero) and leap days.
/// Callers bound years before entering this calculation.
fn jan1(year : Int32) -> Int32 {
  let y = year - 1
  365 * y + floor_div(y, 4) - floor_div(y, 100) + floor_div(y, 400) - 719162
}

///|
fn month_start(year : Int32, month : Int32) -> Int32 {
  let offsets : FixedArray[Int32] = [
    0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334,
  ]
  jan1(year) +
  offsets[month - 1] +
  (if month > 2 && leap_year(year) { 1 } else { 0 })
}

///|
fn clamp(n : Int32, low : Int32, high : Int32) -> Int32 {
  if n < low {
    low
  } else if n > high {
    high
  } else {
    n
  }
}

///|
fn date_day(year : Int32, month : Int32, day : Int32, reject : Bool) -> Int32 {
  guard year >= -271821 && year <= 275760 && month > 0 && day > 0 else {
    return InvalidDay
  }
  let m = clamp(month, 1, 12)
  let d = clamp(day, 1, days_in_month(year, m))
  if reject && (m != month || d != day) {
    return InvalidDay
  }
  let result = month_start(year, m) + d - 1
  if result < MinDay || result > MaxDay {
    InvalidDay
  } else {
    result
  }
}

///|
/// Week one contains January 4. Derive its Monday by subtracting the
/// number of elapsed weekdays; the epoch was a Thursday.
fn first_monday(year : Int32) -> Int32 {
  let jan4 = jan1(year) + 3
  jan4 - modulo(jan4 + 3, 7)
}

///|
fn date_parts(day : Int32) -> FixedArray[Int32] {
  // A 400 year cycle has exactly 146097 days. The mean year estimate
  // can differ from the civil year at either side of a leap day.
  let mut y = ((day + 719162).to_double() / 365.2425).to_int() + 1
  while jan1(y) > day {
    y -= 1
  }
  while jan1(y + 1) <= day {
    y += 1
  }
  let doy = day - jan1(y) + 1
  let mut month = 1
  let mut d = doy
  while d > days_in_month(y, month) {
    d -= days_in_month(y, month)
    month += 1
  }
  let wy = if day < first_monday(y) {
    y - 1
  } else if day >= first_monday(y + 1) {
    y + 1
  } else {
    y
  }
  [
    y,
    month,
    d,
    modulo(day + 3, 7) + 1,
    doy,
    (day - first_monday(wy)) / 7 + 1,
    wy,
    days_in_month(y, month),
    if leap_year(y) {
      366
    } else {
      365
    },
  ]
}

///|
/// Calendar months are added before weeks and days. A missing target day
/// is either constrained to the last day of its month or rejected.
fn add_date(
  origin : Int32,
  years : Int32,
  months : Int32,
  weeks : Int32,
  days : Int32,
  reject : Bool,
) -> Int32 {
  guard years >= -600000 &&
    years <= 600000 &&
    months >= -7000000 &&
    months <= 7000000 &&
    weeks >= -30000000 &&
    weeks <= 30000000 &&
    days >= -200000001 &&
    days <= 200000001 else {
    return InvalidDay
  }
  let shifted = if years == 0 && months == 0 {
    origin
  } else {
    let fields = date_parts(origin)
    let index = fields[1] - 1 + months
    date_day(
      fields[0] + years + floor_div(index, 12),
      modulo(index, 12) + 1,
      fields[2],
      reject,
    )
  }
  guard shifted != InvalidDay else { return InvalidDay }
  let value = shifted + weeks * 7 + days
  if value < MinDay || value > MaxDay {
    InvalidDay
  } else {
    value
  }
}

///|
fn date_difference(
  start : Int32,
  end : Int32,
  largest : Int32,
) -> FixedArray[Int32] {
  let delta = end - start
  if largest == 2 {
    return [0, 0, delta / 7, delta % 7]
  }
  if largest > 2 || delta == 0 {
    return [0, 0, 0, delta]
  }
  let a = date_parts(start)
  let b = date_parts(end)
  let sign = if delta < 0 { -1 } else { 1 }
  let mut count = 12 * (b[0] - a[0]) + b[1] - a[1]
  if sign * (b[2] - a[2]) < 0 {
    count -= sign
  }
  let remainder = end - add_date(start, 0, count, 0, 0, false)
  if largest == 0 {
    [count / 12, count % 12, 0, remainder]
  } else {
    [0, count, 0, remainder]
  }
}

///|
fn pad(number : Int32, width : Int32) -> String {
  let digits = number.to_string()
  if digits.length() < width {
    "0".repeat(width - digits.length()) + digits
  } else {
    digits
  }
}

///|
fn date_text(day : Int32, kind : Int32) -> String {
  let parts = date_parts(day)
  let month = pad(parts[1], 2)
  let d = pad(parts[2], 2)
  if kind == 2 {
    return month + "-" + d
  }
  let year = if parts[0] < 0 {
    "-" + pad(-parts[0], 6)
  } else if parts[0] > 9999 {
    "+" + pad(parts[0], 6)
  } else {
    pad(parts[0], 4)
  }
  if kind == 1 {
    year + "-" + month
  } else {
    year + "-" + month + "-" + d
  }
}

///|
/// Older ICU calendar tables resolve the ISO calendar to the locale's
/// Gregorian date pattern. Supply the ISO date component in that case.
/// ICU still localises names, digits, time, and the date/time separator.
fn iso_pattern(
  year : String,
  month : String,
  day : String,
  weekday : String,
) -> String {
  guard !month.is_empty() && (!year.is_empty() || !day.is_empty()) else {
    return ""
  }
  let numeric = month == "numeric" || month == "2-digit"
  let sep = if numeric { "-" } else { " " }
  let mut result = if year.is_empty() {
    ""
  } else if year == "2-digit" {
    "yy" + sep
  } else {
    "y" + sep
  }
  result += match month {
    "long" => "MMMM"
    "short" => "MMM"
    "narrow" => "MMMMM"
    "numeric" if day == "2-digit" => "M"
    _ => "MM"
  }
  if !day.is_empty() {
    result += sep + (if numeric || day == "2-digit" { "dd" } else { "d" })
  }
  let suffix = match weekday {
    "narrow" => ", EEEEE"
    "long" => ", EEEE"
    "short" => ", EEE"
    _ => ""
  }
  result + suffix
}
