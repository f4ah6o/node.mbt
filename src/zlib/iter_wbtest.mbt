///|
test "streamed codec batches retain the slab offset across a consumer pause" {
  let state = CodecBatch::new(32768)
  assert_true(state.begin(false))
  assert_false(state.accept(10))
  assert_eq(state.available(), 32758)
  state.drain()
  assert_false(state.accept(32758))
  assert_false(state.accept(32768))
  assert_true(state.accept(14))
  state.drain()
  assert_eq(state.available(), 32754)
  assert_false(state.accept(32754))
  assert_true(state.begin(true))
  assert_false(state.begin(true))
  assert_false(state.begin(false))
}
