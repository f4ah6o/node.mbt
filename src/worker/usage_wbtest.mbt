///|
test "thread CPU baselines are finite nonnegative numbers within the safe range" {
  assert_true(valid_counter(0.0))
  assert_true(valid_counter(0.5))
  assert_true(valid_counter(9007199254740991.0))
  assert_false(valid_counter(9007199254740992.0))
  assert_false(valid_counter(-1.0))
}

///|
test "lock combinations are checked before scheduling" {
  assert_eq(lock_problem("shared", true, false, false, true), "")
  assert_eq(
    lock_problem("-reserved", false, false, false, false),
    "Lock name may not start with hyphen",
  )
  assert_eq(
    lock_problem("busy", false, true, true, false),
    "ifAvailable and steal are mutually exclusive",
  )
  assert_eq(
    lock_problem("abort", false, true, false, true),
    "signal cannot be used with steal or ifAvailable",
  )
}
