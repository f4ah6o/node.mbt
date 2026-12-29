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
test "UTF-8 counting matches replacement and streaming behavior" {
  assert_eq(utf8_length(b"A\x00\xc3\xa9\xf0\x9f\x99\x82"), 5)
  assert_eq(utf8_length(b"\xed\xa0\x80"), 3)
  assert_eq(utf8_length(b"\xf0\x9f\x99"), 1)
  assert_eq(utf8_scan(b"A\xf0\x9f\x99", true, false, false), ("", 3, 1))
  for byte in 0..<256 {
    let b = byte.to_byte()
    let sample = Bytes::makei(5, i => if i == 3 { b } else { b'\x80' })
    assert_eq(utf8_length(sample), utf8_read(sample, false, false).0.length())
  }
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

///|
test "byte search uses the full length for the offset and an exclusive end" {
  let data = b"xabxab"
  assert_eq(find(data, b"ab", -3, 5, false, false, false), -1)
  assert_eq(find(data, b"ab", -3, 5, true, false, false), 1)
  assert_eq(find(data, b"", 9, 2, false, false, false), 2)
  assert_eq(find(data, b"ab", -7, 5, true, false, false), -1)
  assert_eq(find(data, b"", -7, 5, true, false, false), 0)
}

///|
test "wide search distinguishes encoded text from a view of UTF-16 bytes" {
  let data = b"x\x00y\x00x\x00z"
  let x = b"x\x00"
  assert_eq(find(data, x, 1, 7, false, true, true), 4)
  assert_eq(find(data, x, 1, 7, false, true, false), 0)
  assert_eq(find(data, x, -3, 7, true, true, true), 0)
  assert_eq(find(data, x, -3, 7, true, true, false), 4)
  assert_eq(find(data, b"", 8, 5, true, true, false), 4)
  assert_eq(find(data, b"x", 0, 7, false, true, false), -1)
  assert_eq(find(data, b"x\x00z", 0, 2, false, true, false), -1)
}

///|
test "decoder labels distinguish replacement from unknown encodings" {
  assert_eq(web_label("iSo-2022-CN-EXT"), "replacement")
  assert_eq(web_label("HZ-GB-2312"), "replacement")
  assert_eq(web_label("utf-32"), "")
  assert_eq(web_label("iso-8859-1"), "windows-1252")
}
