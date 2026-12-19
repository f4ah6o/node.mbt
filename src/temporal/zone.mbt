///|
/// ICU supplies offsets on the two sides of a wall-clock transition. A forward
/// jump leaves a gap; a backward jump repeats a range of wall-clock times.
fn resolve_wall(
  wall : @bigint.BigInt,
  former : @bigint.BigInt,
  latter : @bigint.BigInt,
  supplied : @bigint.BigInt,
  kind : Int32,
  disambiguation : String,
  policy : String,
  match_minutes : Bool,
) -> @bigint.BigInt {
  let invalid = instant_bound + day_ns * 3N
  if kind != 0 && policy != "ignore" {
    if kind == 2 || policy == "use" {
      return wall - supplied
    }
    if former >= latter {
      for offset in [former, latter] {
        if offset == supplied ||
          (
            match_minutes &&
            rounded(offset, unit_size(5), "halfExpand", false) == supplied
          ) {
          return wall - offset
        }
      }
    }
    if policy == "reject" {
      return invalid
    }
  }
  if former == latter || disambiguation == "compatible" {
    return wall - former
  }
  if disambiguation == "reject" {
    return invalid
  }
  if (disambiguation == "earlier") == (former > latter) {
    wall - former
  } else {
    wall - latter
  }
}

///|
fn day_and_time(day : Int32, clock : @bigint.BigInt) -> @bigint.BigInt {
  @bigint.BigInt::from_int(day) * day_ns + clock
}

///|
fn epoch_valid(value : @bigint.BigInt, wall_time : Bool) -> Bool {
  if wall_time {
    value.abs() < instant_bound + day_ns
  } else {
    value.abs() <= instant_bound
  }
}

///|
fn partial_date(
  year : Int32,
  month : Int32,
  day : Int32,
  reject : Bool,
) -> Int32 {
  guard year >= -271821 && year <= 275760 && month > 0 && day > 0 else {
    return InvalidDay
  }
  let m = clamp(month, 1, 12)
  let d = clamp(day, 1, days_in_month(year, m))
  guard (!reject || (m == month && d == day)) &&
    (year != -271821 || m >= 4) &&
    (year != 275760 || m <= 9) else {
    return InvalidDay
  }
  month_start(year, m) + d - 1
}
