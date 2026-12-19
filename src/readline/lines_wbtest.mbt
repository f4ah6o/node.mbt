///|
test "line boundaries, including delayed split carriage returns" {
  let state = parser()
  assert_true(state.feed("one\r", 0.0, 100.0) == ["one"])
  assert_true(state.feed("\ntwo", 100.0, 100.0).is_empty())
  assert_true(state.feed("\r", 200.0, 100.0) == ["two"])
  assert_true(state.feed("\n", 301.0, 100.0) == [""])
  assert_true(
    state.feed("a\r\nb\u2028c\u2029rest", 303.0, 100.0) == ["a", "b", "c"],
  )
  assert_eq(state.finish(), "rest")
  assert_eq(state.finish(), "")
}

///|
test "editing uses UTF-16 offsets, display uses cell widths" {
  let text = "木😀a"
  assert_eq(following(text, 1), 3)
  assert_eq(previous(text, 3), 1)
  assert_true(position(text, 3, 8) == [0, 2])
  assert_true(position("a\tb", 0, 8) == [9, 0])
}
