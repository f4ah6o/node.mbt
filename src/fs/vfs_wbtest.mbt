///|
test "layered open preserves immutable sources and checks exclusive flags before promotion" {
  assert_eq(virtual_open_layer(2, false, false, false, false, true), "source")
  assert_eq(virtual_open_layer(1, true, true, true, true, true), "EEXIST")
  assert_eq(virtual_open_layer(1, true, false, false, true, false), "copy")
  assert_eq(virtual_open_layer(1, true, true, false, false, false), "copy")
  assert_eq(virtual_open_layer(1, true, true, false, true, false), "create")
  assert_eq(virtual_open_layer(-1, true, false, false, false, false), "ENOENT")
  assert_eq(virtual_open_layer(-1, false, true, false, false, true), "EROFS")
}

///|
test "append respects the current entry size and preserves explicit reads" {
  let cursor = VirtualCursor::new(true, true, true)
  cursor.position = 3.0
  assert_eq(cursor.offset(9.0, false, false, 13.0), 9.0)
  assert_eq(cursor.offset(0.0, true, false, 2.0), 3.0)
  assert_eq(cursor.offset(1.0, false, true, 13.0), 13.0)
  assert_eq(cursor.offset(0.0, true, true, 2.0), 2.0)
  assert_eq(cursor.check(false, true), "")
  assert_eq(cursor.check(true, true), "EROFS")
  cursor.closed = true
  assert_eq(cursor.check(true, true), "EBADF")
  assert_eq(cursor.check(false, false), "EBADF")
  assert_eq(VirtualCursor::new(false, true, false).check(false, false), "EBADF")
  assert_eq(VirtualCursor::new(true, false, false).check(true, false), "EBADF")
}

///|
test "rename validates resolved ancestry and replacement types before mutation" {
  assert_eq(
    virtual_rename(true, "/a", "/a", false, false, false, false),
    "EINVAL",
  )
  assert_eq(
    virtual_rename(true, "/a", "/a/b", false, false, false, false),
    "EINVAL",
  )
  assert_eq(
    virtual_rename(true, "/a", "/abc", false, false, false, false),
    "move",
  )
  assert_eq(
    virtual_rename(true, "/a", "/b", false, true, true, true),
    "ENOTEMPTY",
  )
  assert_eq(
    virtual_rename(true, "/a", "/b", false, true, false, false),
    "ENOTDIR",
  )
  assert_eq(
    virtual_rename(false, "/a", "/b", false, true, true, false),
    "EISDIR",
  )
  assert_eq(virtual_rename(false, "/a", "/b", true, true, false, false), "same")
}

///|
test "real volumes compare whole normalized components" {
  assert_true(virtual_within("/", "/work/data"))
  assert_true(virtual_within("/work/資料", "/work/資料"))
  assert_true(virtual_within("/work/資料", "/work/資料/data"))
  assert_false(virtual_within("/work/資料", "/work/資料2"))
  assert_false(virtual_within("/work/資料", "/work"))
}
