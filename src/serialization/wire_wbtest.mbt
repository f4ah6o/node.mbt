///|
test "uint varints retain both halves through the signed boundary" {
  let w = writer()
  w.header()
  for number in [0U, 127U, 128U, 16384U, 2147483648U, 4294967295U] {
    w.uint(number)
  }
  w.wide(0xffffffffU, 0xffffffffU)
  w.wide(0x80000000U, 0U)
  let r = reader(w.release())
  assert_true(r.header())
  assert_eq(r.version, 15)
  for number in [0U, 127U, 128U, 16384U, 2147483648U, 4294967295U] {
    assert_eq(r.uint(invalid_data), number)
  }
  assert_eq(r.wide(), (0xffffffffU, 0xffffffffU))
  assert_eq(r.wide(), (0x80000000U, 0U))
  assert_eq(r.pos, r.data.length())
}

///|
test "UTF-16 strings receive padding even after a one-byte Latin string" {
  let w = writer()
  w.header()
  w.string("a")
  w.string("日")
  w.string("é")
  assert_eq(w.release(), b"\xff\x0f\x22\x01a\x00c\x02\xe5\x65\x22\x01\xe9")
}

///|
test "releasing a payload keeps earlier bytes stable when reusing the writer" {
  let w = writer()
  w.number(-5.0, false)
  w.double(-0.25)
  let first = w.release()
  w.raw(b"next")
  assert_eq(w.release(), b"next")
  let r = reader(first)
  assert_eq(r.tag(), b'I')
  assert_eq(r.uint(invalid_data), 9U)
  assert_eq(r.double(invalid_data), -0.25)
}
