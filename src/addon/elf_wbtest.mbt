///|
test "reject truncated files before following any dynamic link" {
  assert_eq(inspect_elf(b"\x7fELF"), "file too short")
  let bad = Bytes::make(64, 0)
  assert_eq(inspect_elf(bad), "invalid ELF header")
}

///|
test "read ASCII names without crossing section boundaries" {
  assert_eq(ascii_name(b"hello\x00there", 0, 11), "hello")
  assert_eq(ascii_name(b"one-two", 4, 7), "two")
}
