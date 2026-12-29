///|
test "numbered and named slots stay in SQL order" {
  let p = Plan::new()
  for name in ["@a", "", "?3", ":b", ""] {
    p.add(name)
  }
  assert_eq(p.resolve("a", false), 0)
  assert_eq(p.resolve("a", true), 1)
  assert_eq(p.resolve(":b", false), 4)
  assert_eq(p.resolve("3", true), 3)
  assert_eq(p.slot(0), 2)
  assert_eq(p.slot(1), 3)
  assert_eq(p.slot(2), 5)
  assert_eq(p.slot(3), 6)
  assert_eq(p.conflict, "")
  p.add(":a")
  assert_eq(
    p.conflict,
    "Cannot create bare named parameter 'a' because of conflicting names '@a' and ':a'.",
  )
}

///|
test "displaced iteration never steps its successor" {
  let c = Cursor::new()
  assert_eq(c.enter(0), 1)
  assert_eq(c.enter(0), -2)
  c.leave()
  assert_eq(c.enter(1), 1)
  c.leave()
  assert_eq(c.enter(0), 2)
  c.leave()
  assert_eq(c.enter(1), -3)
  assert_eq(c.enter(2), 2)
  c.leave()
  c.closed = true
  assert_eq(c.enter(0), -1)
}

///|
test "a failed close preserves the current cursor" {
  let c = Cursor::new()
  let ticket = c.enter(0)
  assert_eq(c.enter(-1), -2)
  c.leave()
  assert_eq(c.enter(-1), ticket)
  assert_eq(c.enter(ticket), -2)
  c.leave()
  assert_eq(c.enter(ticket), ticket)
  c.leave()
}

///|
test "a hit protects the used statement from eviction" {
  let c = Cache::new(2)
  assert_eq(c.touch("A"), "")
  assert_eq(c.touch("B"), "")
  assert_eq(c.touch("A"), "")
  assert_eq(c.touch("C"), "B")
  assert_eq(c.touch("C"), "")
  assert_eq(c.touch("B"), "A")
  assert_eq(c.touch("D"), "C")
}

///|
test "removing stale statements preserves the remaining cache order" {
  let c = Cache::new(3)
  assert_eq(c.touch("A"), "")
  assert_eq(c.touch("B"), "")
  assert_eq(c.touch("C"), "")
  c.remove("B")
  assert_eq(c.touch("D"), "")
  assert_eq(c.touch("E"), "A")
  c.remove("E")
  c.remove("C")
  c.remove("D")
  assert_eq(c.touch("F"), "")
  assert_eq(c.first, "F")
  assert_eq(c.last, "F")
}
