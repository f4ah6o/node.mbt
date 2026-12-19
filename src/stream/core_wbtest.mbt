///|
extern "js" fn text_value(value : String) -> Value =
  #| text => text

///|
extern "js" fn read_text(value : Value) -> String =
  #| value => String(value)

///|
test "resource ownership moves intact and cleanup walks in reverse" {
  let source : DisposalStack = {
    entries: [text_value("a"), text_value("b")],
    disposed: false,
  }
  let destination = source.transfer()
  assert_true(source.disposed)
  assert_false(source.seal())
  assert_eq(read_text(source.next()), "null")
  assert_true(destination.seal())
  assert_false(destination.seal())
  assert_eq(read_text(destination.next()), "b")
  assert_eq(read_text(destination.next()), "a")
  assert_eq(read_text(destination.next()), "null")
}

///|
test "explicit reads span chunks, unshift a prefix and grow the pull budget" {
  let q : ReadQueue = {
    chunks: @deque.Deque([]),
    object_mode: false,
    high: 4,
    length: 0,
  }
  assert_true(q.put(text_value("cd"), false))
  assert_false(q.put(text_value("ef"), false))
  assert_false(q.put(text_value("ab"), true))
  assert_false(q.pull(-1, true))
  assert_true(q.pull(5, true))
  assert_eq(q.high, 8)
  assert_eq(read_text(q.take(5, false, true)), "abcde")
  assert_eq(q.length, 1)
  assert_eq(read_text(q.take(3, false, true)), "null")
  assert_eq(q.length, 1)
  assert_eq(read_text(q.take(3, true, true)), "f")
  assert_eq(q.length, 0)
}

///|
test "object mode measures entries regardless of string length" {
  let q : ReadQueue = {
    chunks: @deque.Deque([]),
    object_mode: true,
    high: 2,
    length: 0,
  }
  assert_true(q.put(text_value(""), false))
  assert_false(q.put(text_value("longer"), false))
  assert_eq(q.length, 2)
  assert_eq(read_text(q.take(2, false, false)), "")
  assert_eq(q.length, 1)
  assert_eq(read_text(q.take(-1, false, true)), "longer")
}

///|
test "backpressure includes an active write, then drains once" {
  let q : WriteQueue = {
    chunks: @deque.Deque([]),
    high: 4,
    length: 0,
    active: 0,
    writing: false,
    need_drain: false,
  }
  q.put(text_value("ab"))
  assert_eq(q.begin(false).length(), 1)
  assert_true(q.accept())
  q.put(text_value("cd"))
  assert_false(q.accept())
  assert_true(q.begin(true).is_empty())
  q.complete()
  assert_eq(q.length, 2)
  assert_false(q.drain())
  q.put(text_value("xy"))
  assert_eq(q.begin(true).length(), 2)
  assert_eq(q.active, 4)
  q.put(text_value("pending"))
  assert_eq(q.cancel().length(), 1)
  assert_eq(q.length, 4)
  q.complete()
  assert_true(q.drain())
  assert_false(q.drain())
}

///|
test "web streams preserve the unread tail of a partially filled byte view" {
  let q : WebQueue = {
    chunks: @deque.Deque([]),
    costs: @deque.Deque([]),
    high: 8.0,
    weight: 0.0,
  }
  q.put(text_value("abcdef"), 6.0)
  assert_eq(read_text(q.take(4)), "abcd")
  assert_eq(q.weight, 2.0)
  assert_eq(read_text(q.take(4)), "ef")
  assert_eq(q.weight, 0.0)
  q.put(text_value("weighted"), 1.25)
  assert_eq(q.weight, 1.25)
  q.clear()
  assert_eq(q.weight, 0.0)
}

///|
test "BYOB capacity, minimum fill and aligned elements span chunks" {
  let q : WebQueue = {
    chunks: @deque.Deque([]),
    costs: @deque.Deque([]),
    high: 0.0,
    weight: 0.0,
  }
  q.put(text_value("abcde"), 5.0)
  assert_eq(q.byte_count(8, 0, 4, 2), 4)
  assert_eq(q.byte_count(8, 0, 8, 2), 5)
  assert_eq(q.byte_count(8, 3, 4, 4), 5)
  assert_eq(q.byte_count(8, 6, 8, 4), 2)
  assert_eq(q.return_tail(text_value("xyz"), 3, 2), 2)
  assert_eq(q.weight, 6.0)
  assert_eq(read_text(q.take(4)), "z")
  assert_eq(read_text(q.take(4)), "abcd")
  assert_eq(q.weight, 1.0)
}

///|
extern "js" fn fresh_state() -> State =
  #| () => ({constructed:true, length:0, autoDestroy:true, bufferedRequestCount:0, corked:0})

///|
test "EOF and finish are claimed once, and both sides must complete" {
  let r = fresh_state()
  let w = fresh_state()
  assert_true(begin_read(r, true))
  assert_false(begin_read(r, true))
  assert_eq(push_action(r, false, true), "end")
  assert_eq(push_action(r, false, false), "ERR_STREAM_PUSH_AFTER_EOF")
  assert_true(claim_end(r))
  assert_false(claim_end(r))
  assert_eq(push_action(r, true, false), "ERR_STREAM_UNSHIFT_AFTER_END_EVENT")
  assert_false(should_destroy(r, w))
  w.set("ending", true)
  assert_eq(begin_finish(w), "final")
  assert_eq(begin_finish(w), "wait")
  w.set("prefinished", true)
  assert_eq(begin_finish(w), "finish")
  assert_eq(begin_finish(w), "wait")
  w.set("finished", true)
  assert_true(should_destroy(r, w))
}

///|
test "iter queues keep closing requests ordered until end is acknowledged" {
  let queue = IterQueue::new(3, "strict")
  let value = empty_read()
  inspect(queue.capacity(), content="1")
  inspect(queue.offer(value, 4, 0, false), content="accept")
  inspect(queue.offer(value, 3, 0, false), content="wait")
  inspect(queue.offer(value, 2, 1, false), content="overflow")
  inspect(queue.finish(1, false), content="-1")
  inspect(queue.capacity(), content="-1")
  ignore(queue.take())
  inspect(queue.offer(value, 3, 0, true), content="accept")
  inspect(queue.offer(value, 1, 0, false), content="closed")
  ignore(queue.take())
  inspect(queue.finish(0, false), content="-1")
  inspect(queue.finish(0, true), content="7")
  inspect(queue.fail(), content="false")
}

///|
test "iter byte limits, batch slicing, drop policies, and cancellation" {
  inspect(iter_batch_end(0, 129), content="128")
  inspect(iter_batch_end(128, 129), content="129")
  let add = iter_limit(4)
  inspect(add(3), content="3")
  inspect(add(1), content="4")
  inspect(add(2), content="-6")
  let newest = IterQueue::new(1, "drop-newest")
  let value = empty_read()
  inspect(newest.offer(value, 1, 0, false), content="accept")
  inspect(newest.offer(value, 3, 0, false), content="drop")
  inspect(newest.used, content="1")
  let oldest = IterQueue::new(1, "drop-oldest")
  inspect(oldest.offer(value, 1, 0, false), content="accept")
  inspect(oldest.offer(value, 3, 0, false), content="accept")
  inspect(oldest.used, content="3")
  inspect(oldest.fail(), content="true")
  inspect(oldest.used, content="0")
  inspect(oldest.finish(0, true), content="-1")
}
