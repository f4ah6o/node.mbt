///|
test "read closes only after last partial read" {
  let state = new_transfer(true, true, 0, false)
  assert_eq(state.step(0, false, false), "open")
  assert_eq(state.step(0, false, false), "fstat")
  assert_eq(state.step(524291, false, false), "read")
  assert_eq(state.amount, 524288)
  assert_eq(state.step(131072, false, false), "read")
  assert_eq(state.amount, 393219)
  assert_eq(state.step(393219, false, false), "close")
  assert_eq(state.step(0, false, false), "done")
}

///|
test "reads from a borrowed fd honour EOF even if size is unknown" {
  let state = new_transfer(true, false, 0, false)
  assert_eq(state.step(0, false, false), "fstat")
  assert_eq(state.step(0, false, false), "read")
  assert_eq(state.amount, 65536)
  assert_eq(state.step(1, false, false), "read")
  assert_eq(state.step(0, false, false), "done")
}

///|
test "partial writes continue at the next byte and flush once" {
  let state = new_transfer(false, true, 5, true)
  assert_eq(state.step(0, false, false), "open")
  assert_eq(state.step(0, false, false), "write")
  assert_eq(state.step(2, false, false), "write")
  assert_eq(state.position, 2)
  assert_eq(state.amount, 3)
  assert_eq(state.step(3, false, false), "fsync")
  assert_eq(state.step(0, false, false), "close")
  assert_eq(state.step(0, false, false), "done")
}

///|
test "failure at open must not close an invalid descriptor" {
  let state = new_transfer(true, true, 0, false)
  assert_eq(state.step(0, false, false), "open")
  assert_eq(state.step(0, true, false), "done")
}

///|
test "failure or abort after opening closes exactly once" {
  let read = new_transfer(true, true, 0, false)
  assert_eq(read.step(0, false, false), "open")
  assert_eq(read.step(0, false, false), "fstat")
  assert_eq(read.step(0, true, false), "close")
  assert_eq(read.step(0, true, false), "done")
  let write = new_transfer(false, true, 4, false)
  assert_eq(write.step(0, false, false), "open")
  assert_eq(write.step(0, false, true), "abort")
  assert_eq(write.step(0, true, true), "close")
  assert_eq(write.step(0, true, true), "done")
}

///|
test "a stream end position is inclusive" {
  assert_eq(read_size(3, 3, 512), 1)
  assert_eq(read_size(4, 3, 512), 0)
  assert_eq(read_size(4, 123, 32), 32)
}

///|
test "directories retain verbatim parents and mode categories" {
  assert_eq(parent_end("/a/b/"), 2)
  assert_eq(parent_end("./a//b"), 4)
  assert_eq(parent_end("relative"), 0)
  assert_eq(file_type(0x81a4), 1)
  assert_eq(file_type(0x41ed), 2)
  assert_eq(file_type(0xa1ff), 3)
  assert_eq(retryable("EBUSY"), true)
  assert_eq(retryable("ENOENT"), false)
}
