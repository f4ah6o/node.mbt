///|
test "section ranges, embedded NULs, and export indices use the wire offsets" {
  let bytes = b"\x00asm\x01\x00\x00\x00\x00\x05\x03a\x00b!\x07\x05\x01\x01x\x00\x03"
  let custom = []
  let exports = []
  assert_true(
    scan(
      bytes,
      (start, length, data, size) => custom.push((start, length, data, size)),
      i => exports.push(i),
    ),
  )
  assert_eq(custom, [(11, 3, 14, 1)])
  assert_eq(exports, [3])
}

///|
test "truncated sections stop before any user-visible data is returned" {
  assert_false(
    scan(b"\x00asm\x01\x00\x00\x00\x00\x7f", (_, _, _, _) => (), _ => ()),
  )
  assert_false(
    scan(b"\x00asm\x01\x00\x00\x00\x07\x02\x01\x02", (_, _, _, _) => (), _ => ()),
  )
}

///|
test "limits check lower and upper page bounds before allocation" {
  assert_eq(limit_error(-0.5, 0.0, 65536.0), 1)
  assert_eq(limit_error(4.0, 5.0, 65536.0), 3)
  assert_eq(limit_error(65537.0, 0.0, 65536.0), 4)
  assert_eq(limit_error(3.5, 3.0, 3.0), 0)
}

///|
test "wait instructions and LEB immediates are distinct" {
  let detect = fn(bytes : Bytes) {
    let c = Cursor::{ bytes, pos: 0, }
    if c.needs_check(bytes.length()) {
      c.check_body(bytes.length())
    } else {
      0
    }
  }
  assert_eq(detect(b"\x00\xfe\x01\x02\x00\x0b"), 1)
  assert_eq(detect(b"\x00\xfe\x82\x00\x03\x00\x0b"), 1)
  assert_eq(detect(b"\x00\x41\xfe\x01\x0b"), 0)
  assert_eq(detect(b"\x00\x43\xfe\x01\x00\x00\x0b"), 0)
  assert_eq(detect(b"\x00\xfe\x1e\x02\xfe\x01\x0b"), 0)
  assert_eq(detect(b"\x00\x41\xfe\x01\xfe\x00\x02\x00\x0b"), 1)
}
