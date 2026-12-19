///|
extern "js" fn int_value(n : Int32) -> Value =
  #| n => n

///|
extern "js" fn as_int(value : Value) -> Int32 =
  #| n => n

///|
test "a child inherits bindings, then updates only its own binding map" {
  let base = root(int_value(0)).bind(3, int_value(20))
  let child = base.fork(int_value(91), 2, 1)
  assert_eq(as_int(child.read(3, int_value(-1))), 20)
  let changed = child.bind(3, int_value(21)).bind(4, int_value(22))
  assert_eq(as_int(base.read(3, int_value(-1))), 20)
  let restored = changed.restore(base, 3)
  assert_eq(as_int(restored.read(3, int_value(-1))), 20)
  assert_eq(as_int(restored.read(4, int_value(-1))), 22)
  assert_eq(as_int(restored.resource), 91)
  assert_eq(restored.id, 2)
  assert_eq(restored.trigger, 1)
  restored.discard(3)
  assert_eq(as_int(restored.read(3, int_value(-1))), -1)
  assert_eq(as_int(base.read(3, int_value(-1))), 20)
}
