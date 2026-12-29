///|
test "file iteration claims one operation and lets a queued close drain" {
  let h = Handle::new(11)
  assert_eq(h.claim(), 11)
  assert_eq(h.claim(), -1)
  assert_eq(h.web_status(), "locked")
  assert_true(h.close())
  assert_true(h.unlock())
  assert_eq(h.release(), 11)
  assert_eq(h.claim(), -1)
}

///|
test "reads use the smaller of the remaining limit and the requested block" {
  let c = FileCursor::new(12.0, 9.0, 7)
  assert_eq(c.next_size(), 7)
  c.advance(7, true)
  assert_eq(c.position, 19.0)
  assert_eq(c.next_size(), 2)
  c.advance(2, true)
  assert_eq(c.next_size(), 0)
}

///|
test "queued writes reserve space before touching the file and settle in order" {
  let c = FileCursor::new(-1.0, 6.0, 3)
  assert_eq(c.reserve(4.0, true), "busy")
  assert_eq(c.reserve(2.0, false), "")
  assert_eq(c.reserve(5.0, false), "limit")
  assert_eq(c.reserve(4.0, false), "")
  assert_eq(c.end(true), "busy")
  assert_eq(c.end(false), "wait")
  assert_eq(c.reserve(1.0, false), "closing")
  c.advance(2, false)
  assert_false(c.settle())
  c.advance(4, false)
  assert_true(c.settle())
  assert_eq(c.end(false), "closed")
  assert_eq(c.position, -1.0)
  assert_eq(c.written, 6.0)
}

///|
test "writer failures and failed synchronous attempts do not lose a reservation" {
  let c = FileCursor::new(5.0, 4.0, 8)
  assert_eq(c.reserve(4.0, true), "")
  c.restore(4.0)
  assert_eq(c.reserve(4.0, false), "")
  assert_true(c.fail())
  assert_false(c.fail())
  assert_eq(c.end(false), "failed")
  assert_true(c.settle())
  assert_eq(c.position, 5.0)
}

///|
test "a rejected write preserves subsequent offsets and the successful count" {
  let c = FileCursor::new(2.0, 8.0, 8)
  assert_eq(c.reserve(3.0, false), "")
  assert_eq(c.reserve(2.0, false), "")
  c.advance(1, false)
  c.reject(3.0, 0.0)
  assert_eq(c.position, 5.0)
  assert_false(c.settle())
  c.advance(2, false)
  assert_false(c.settle())
  assert_eq(c.position, 7.0)
  assert_eq(c.written, 3.0)
  assert_eq(c.remaining, 3.0)
  assert_eq(c.end(true), "finish")
}
