///|
test "Gregorian leap days, week-years and the supported day range" {
  assert_eq(date_day(1970, 1, 1, true), 0)
  assert_eq(date_day(1900, 2, 29, true), InvalidDay)
  assert_eq(date_day(2000, 2, 29, true), 11016)
  assert_eq(date_text(MinDay, 0), "-271821-04-19")
  assert_eq(date_text(MaxDay, 0), "+275760-09-13")
  let new_year = date_parts(date_day(2021, 1, 1, true))
  assert_eq(new_year[3], 5)
  assert_eq(new_year[5], 53)
  assert_eq(new_year[6], 2020)
  let year_zero = date_day(0, 2, 29, true)
  assert_eq(date_text(year_zero, 0), "0000-02-29")
}

///|
test "calendar date addition constrains days and differences use complete months" {
  let start = date_day(2024, 1, 31, true)
  let end = add_date(start, 0, 1, 0, 0, false)
  assert_eq(date_text(end, 0), "2024-02-29")
  assert_eq(add_date(start, 0, 1, 0, 0, true), InvalidDay)
  let diff = date_difference(start, end, 1)
  assert_eq(diff[1], 0)
  assert_eq(diff[3], 29)
  let previous = add_date(end, -1, -3, 0, 0, false)
  assert_eq(date_text(previous, 0), "2022-11-29")
}

///|
test "time arithmetic preserves nanoseconds both sides of midnight" {
  assert_eq(split_days(-1N), -1)
  assert_eq(split_days(-day_ns), -1)
  assert_eq(clock_of(-1N), day_ns - 1N)
  assert_eq(instant_milliseconds(-1N), -1.0)
  let ns = make_clock([7, 8, 9, 0, 8, 0], true)
  assert_eq(clock_text(ns, -1), "07:08:09.000008")
  assert_eq(clock_text(ns, 3), "07:08:09.000")
  assert_eq(clock_text(day_ns - 1N, -1), "23:59:59.999999999")
  assert_eq(offset_text(-3661000000000N, false), "-01:01:01")
}

///|
test "rounding modes distinguish instant and signed duration rounding" {
  assert_eq(rounded(-1500N, 1000N, "halfExpand", true), -1000N)
  assert_eq(rounded(-1500N, 1000N, "halfExpand", false), -2000N)
  assert_eq(rounded(-2500N, 1000N, "halfEven", false), -2000N)
  assert_eq(rounded(-3500N, 1000N, "halfEven", false), -4000N)
  assert_eq(rounded(-3501N, 1000N, "ceil", false), -3000N)
}

///|
test "ISO reader handles annotations, compact offsets and invalid dates" {
  let parsed = read_iso(
    "2024-02-29T12:30:60.000000123+0900[Asia/Tokyo]",
    "zoned",
    (_, _, _, ns, k, off, zone, _) => {
      ignore(ns)
      ignore(k)
      ignore(off)
      ignore(zone)
    },
  )
  assert_true(parsed)
  let sink = (_, _, _, _, _, _, _, _) => ()
  assert_false(read_iso("2023-02-29", "date", sink))
  assert_false(read_iso("2023-05-11T00:00Z", "date", sink))
  assert_false(read_iso("2023-05-11[!unknown=field]", "date", sink))
  assert_false(
    read_iso("2023-05-11[!u-ca=iso8601][u-ca=gregory]", "date", sink),
  )
  assert_true(read_iso("T123456", "time", sink))
  assert_false(read_iso("0229", "time", sink))
  assert_true(read_iso("2359", "time", sink))
  assert_false(read_iso("0900", "time", sink))
  assert_true(read_iso("T0900", "time", sink))
  assert_false(read_iso("012323", "time", sink))
  assert_false(read_iso("235912.5", "time", sink))
  assert_true(read_iso("235913.5", "time", sink))
  assert_true(read_iso("0132-13:00", "time", sink))
  assert_eq(parse_offset("-04:00:20", true), day_ns)
  assert_eq(parse_offset("-04:00:20", false), -14420000000000N)
}

///|
test "duration parser accepts a fractional final time unit only" {
  let parts = parse_duration("-P1DT1.125H")
  assert_eq(parts[3], -1.0)
  assert_eq(parts[4], -1.0)
  assert_eq(parts[5], -7.0)
  assert_eq(parts[6], -30.0)
  assert_eq(parse_duration("PT1.25H1M").length(), 0)
  assert_eq(parse_duration("P1.25D").length(), 0)
  assert_eq(parse_duration("P").length(), 0)
  assert_eq(parse_duration("P1M2M")[1], 2.0)
  assert_eq(parse_duration("P1D2M").length(), 0)
  assert_true(valid_increment(5, 15, false))
  assert_false(valid_increment(5, 7, false))
  assert_true(valid_increment(5, 90, true))
  let raw : FixedArray[@bigint.BigInt] = [
    0N, 0N, 0N, 2N, 0N, 0N, 0N, 1N, 2N, 3N,
  ]
  assert_eq(duration_text(raw, -1), "P2DT0.001002003S")
}

///|
test "wall time disambiguation distinguishes spring gaps and autumn overlaps" {
  let hour = unit_size(4)
  let a = -5N * hour
  let b = -4N * hour
  assert_eq(resolve_wall(0N, a, b, 0N, 0, "compatible", "reject", false), -a)
  assert_eq(resolve_wall(0N, a, b, 0N, 0, "earlier", "reject", false), -b)
  assert_eq(resolve_wall(0N, b, a, 0N, 0, "compatible", "reject", false), -b)
  assert_eq(resolve_wall(0N, b, a, a, 1, "earlier", "reject", false), -a)
  assert_false(
    epoch_valid(resolve_wall(0N, b, a, 0N, 0, "reject", "reject", false), false),
  )
}

///|
test "duration totals round once, ties to even, on both sides of 2^53" {
  assert_eq(duration_ratio(37N, 24N), 1.5416666666666667)
  assert_eq(duration_ratio(9007199254740993N, 1N), 9007199254740992.0)
  assert_eq(duration_ratio(-9007199254740995N, 1N), -9007199254740996.0)
  assert_eq(duration_ratio(1N, 1000000000N), 0.000000001)
  assert_eq(duration_ratio(0N, 1N), 0.0)
}

///|
test "ISO component patterns keep date order across locales" {
  assert_eq(iso_pattern("numeric", "numeric", "numeric", ""), "y-MM-dd")
  assert_eq(iso_pattern("numeric", "numeric", "", ""), "y-MM")
  assert_eq(iso_pattern("", "numeric", "numeric", ""), "MM-dd")
  assert_eq(iso_pattern("numeric", "long", "numeric", "long"), "y MMMM d, EEEE")
}
