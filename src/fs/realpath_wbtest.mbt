///|
test "double dots are interpreted after expanding the preceding link" {
  let walk = Realpath::new("/a/l/../name")
  assert_eq(walk.next(), "/a")
  walk.hard[walk.current] = true
  assert_eq(walk.next(), "/a/l")
  walk.follow("target/sub", false)
  assert_eq(walk.next(), "/a/target")
  assert_eq(walk.next(), "/a/target/sub")
  assert_eq(walk.next(), "/a/target/name")
  assert_eq(walk.next(), "")
}

///|
test "an absolute target replaces the full prefix" {
  let walk = Realpath::new("/a//link/./leaf")
  assert_eq(walk.next(), "/a")
  assert_eq(walk.next(), "/a/link")
  walk.follow("/b/c", false)
  assert_eq(walk.next(), "/b")
  assert_eq(walk.next(), "/b/c")
  assert_eq(walk.next(), "/b/c/leaf")
  assert_eq(walk.next(), "")
}

///|
test "a special link can refer to a synthetic name" {
  let walk = Realpath::new("/dir/link")
  assert_eq(walk.next(), "/dir")
  walk.hard[walk.current] = true
  assert_eq(walk.next(), "/dir/link")
  walk.follow("pipe:[7]", true)
  assert_eq(walk.next(), "")
  assert_eq(walk.path, "/dir/pipe:[7]")
}
