///|
extern "js" fn install_dates(
  day : (Int32, Int32, Int32, Bool) -> Int32,
  parts : (Int32) -> FixedArray[Int32],
  add : (Int32, Int32, Int32, Int32, Int32, Bool) -> Int32,
  difference : (Int32, Int32, Int32) -> FixedArray[Int32],
  text : (Int32, Int32) -> String,
  pattern : (String, String, String, String) -> String,
  min : Int32,
  max : Int32,
) -> Unit =
  #| (day, parts, add, difference, dateText, isoPattern, minDay, maxDay) => {
  #|   globalThis.__nodeMbt.temporalCore = { day, parts, add, difference, dateText, isoPattern, minDay, maxDay };
  #| }

///|
extern "js" fn install_time(
  day : @bigint.BigInt,
  maximum : @bigint.BigInt,
  unit_size : (Int32) -> @bigint.BigInt,
  split_days : (@bigint.BigInt) -> Int32,
  clock_of : (@bigint.BigInt) -> @bigint.BigInt,
  milliseconds : (@bigint.BigInt) -> Double,
  rounded : (@bigint.BigInt, @bigint.BigInt, String, Bool) -> @bigint.BigInt,
  fields : (@bigint.BigInt) -> FixedArray[Int32],
  make : (FixedArray[Int32], Bool) -> @bigint.BigInt,
  text : (@bigint.BigInt, Int32) -> String,
  offset : (@bigint.BigInt, Bool) -> String,
  sum : (FixedArray[@bigint.BigInt], Int32) -> @bigint.BigInt,
  balance : (@bigint.BigInt, Int32) -> FixedArray[Double],
  ratio : (@bigint.BigInt, @bigint.BigInt) -> Double,
) -> Unit =
  #| (dayNS, maximum, unitSize, splitDays, clockOf, milliseconds, rounded,
  #|  clockFields, clock, clockText, offsetText, sum, balance, ratio) => {
  #|   Object.assign(globalThis.__nodeMbt.temporalCore, {
  #|     dayNS, maximum, unitSize, splitDays, clockOf, milliseconds, rounded,
  #|     clockFields, clock, clockText, offsetText, sum, balance, ratio,
  #|   });
  #| }

///|
pub fn install() -> Unit {
  install_dates(
    date_day,
    date_parts,
    add_date,
    date_difference,
    date_text,
    iso_pattern,
    MinDay,
    MaxDay,
  )
  install_parse(read_iso, parse_offset)
  install_duration(
    parse_duration, valid_duration, duration_text, temporal_unit, valid_mode, valid_increment,
  )
  install_zone(resolve_wall, day_and_time, epoch_valid, partial_date)
  install_time(
    day_ns, instant_bound, unit_size, split_days, clock_of, instant_milliseconds,
    rounded, clock_fields, make_clock, clock_text, offset_text, time_sum, balance_time,
    duration_ratio,
  )
}

///|
extern "js" fn install_parse(
  iso : (
    String,
    String,
    (Int32, Int32, Int32, @bigint.BigInt, Int32, @bigint.BigInt, String, String) -> Unit,
  ) -> Bool,
  offset : (String, Bool) -> @bigint.BigInt,
) -> Unit =
  #| (read, parseOffset) => {
  #|   Object.assign(globalThis.__nodeMbt.temporalCore, { read, parseOffset });
  #| }

///|
extern "js" fn install_duration(
  parse : (String) -> FixedArray[Double],
  valid : (FixedArray[@bigint.BigInt]) -> Bool,
  text : (FixedArray[@bigint.BigInt], Int32) -> String,
  unit : (String) -> Int32,
  mode : (String) -> Bool,
  increment : (Int32, Int32, Bool) -> Bool,
) -> Unit =
  #| (duration, validDuration, durationText, unit, validMode, validIncrement) => {
  #|   Object.assign(globalThis.__nodeMbt.temporalCore, {
  #|     duration, validDuration, durationText, unit, validMode, validIncrement,
  #|   });
  #| }

///|
extern "js" fn install_zone(
  resolve : (
    @bigint.BigInt,
    @bigint.BigInt,
    @bigint.BigInt,
    @bigint.BigInt,
    Int32,
    String,
    String,
    Bool,
  ) -> @bigint.BigInt,
  epoch : (Int32, @bigint.BigInt) -> @bigint.BigInt,
  valid : (@bigint.BigInt, Bool) -> Bool,
  partial : (Int32, Int32, Int32, Bool) -> Int32,
) -> Unit =
  #| (resolve, epoch, validEpoch, partialDay) => {
  #|   Object.assign(globalThis.__nodeMbt.temporalCore, { resolve, epoch, validEpoch, partialDay });
  #| }
