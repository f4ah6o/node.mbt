///|
test "buffer pool alignment uses the backing store anchor" {
  for anchor = 0; anchor < 64; anchor = anchor + 8 {
    let mut cursor = anchor
    for width in [8, 16, 32, 64, 64, 16, 8] {
      let offset = aligned_offset(cursor, anchor, width)
      assert_true(offset >= cursor && offset < cursor + width)
      assert_eq((offset - anchor) % width, 0)
      cursor = offset + 7
    }
  }
  assert_eq(aligned_offset(0x7fffffff, 0, 8), -1)
  assert_eq(aligned_offset(3, 0, 6), -1)
}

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
