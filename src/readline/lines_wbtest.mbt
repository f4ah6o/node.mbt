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

///|
test "split CSI, meta Unicode, modified navigation and SS3 keys" {
  assert_eq(key_end("ab\u001b[1;", 2), -1)
  assert_eq(key_end("ab\u001b[1;5Dx", 2), 8)
  assert_eq(key_end("\u001b😀a", 0), 3)
  assert_eq(decode_key("\u001b[1;5D").name, "left")
  assert_eq(decode_key("\u001b[1;5D").flags, 4)
  assert_eq(decode_key("\u001bO2A").flags, 1)
  assert_eq(decode_key("\u001b[[E").name, "f5")
  assert_eq(decode_key("\u001b[6^").name, "pagedown")
  assert_eq(decode_key("\u001b[200~").name, "paste-start")
}

///|
test "terminal cells count emoji presentations and unpainted marks" {
  assert_true(position("❌✅🇯🇵", 0, 8) == [8, 0])
  assert_true(position("0️⃣☺️", 0, 8) == [2, 0])
  assert_true(position("￥¥", 0, 8) == [3, 0])
}

///|
test "soft wraps keep logical tab stops and explicit newlines" {
  assert_true(position("abcdef\txy\t", 5, 8) == [1, 3])
  assert_true(position("ab\n\nあ", 2, 8) == [0, 3])
  assert_true(position("あa日", 4, 8) == [2, 1])
  assert_true(position("\u00ad\u200b", 0, 8) == [1, 0])
}
