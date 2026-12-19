///|
extern "js" fn value() -> Value =
  #| () => ({})

///|
test "subscriptions are snapshotted and duplicate callbacks are counted" {
  let c = Channel::new()
  let a = value()
  let b = value()
  assert_false(c.active())
  c.handlers.push(a)
  c.handlers.push(a)
  c.handlers.push(b)
  let mut calls = 0
  c.publish(handler => {
    calls += 1
    if same(handler, a) {
      ignore(c.unsubscribe(b))
    }
  })
  assert_eq(calls, 3)
  assert_false(c.unsubscribe(b))
  assert_true(c.unsubscribe(a))
  assert_true(c.active())
  assert_true(c.unsubscribe(a))
  assert_false(c.active())
}

///|
test "store rebinding replaces the transform without duplicating the store" {
  let c = Channel::new()
  let store = value()
  let transform = value()
  c.bind(store, value())
  c.bind(store, transform)
  assert_eq(c.stores.length(), 1)
  assert_true(c.active())
  assert_true(same(c.stores[0].1, transform))
  assert_true(c.unbind(store))
  assert_false(c.active())
  assert_false(c.unbind(store))
}

///|
test "bounded channels and tracing channels share start and end topics" {
  let names = []
  topics("job", false, (_, name) => names.push(name))
  assert_eq(names, ["tracing:job:start", "tracing:job:end"])
  let trace = []
  topics("job", true, (_, name) => trace.push(name))
  assert_eq(trace.length(), 5)
  assert_eq(trace[0], names[0])
  assert_eq(trace[1], names[1])
  assert_eq(trace[4], "tracing:job:error")
}
