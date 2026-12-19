///|
test "UTF-8 validation consumes an incomplete final sequence only when flushing" {
  let prefix = b"A\xf0\x9f\x98"
  assert_eq(utf8_read(prefix, true, true), ("A", 3))
  assert_eq(utf8_read(prefix, false, false), ("A\u{fffd}", 0))
  assert_eq(utf8_read(prefix, false, true, render=false), ("", -1))
  assert_eq(utf8_read(b"\xf0\x9f\x98\x80", false, true, render=false), ("", 0))
  assert_eq(utf8_read(b"\xed\xa0\x80", false, true, render=false), ("", -1))
}

///|
test "web labels and stateless single-byte indexes" {
  assert_eq(web_encoding("WiNdOwS-31J"), "shift_jis")
  assert_eq(web_encoding("hz-gb-2312"), "")
  let private_use = web_index("x-user-defined", _ => "")
  assert_eq(
    single_byte_read(b"A\x80\xff", private_use, true),
    ("A\u{f780}\u{f7ff}", 0),
  )
  let latin10 = web_index("iso-8859-16", _ => "")
  assert_eq(single_byte_read(b"\xa1\xa4\xff", latin10, true), ("Ą€ÿ", 0))
  assert_eq(web_index("iso-8859-2", _ => "invalid"), "")
}
