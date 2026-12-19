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
  let q = ReadQueue::new(fresh_state(), 4)
  assert_true(q.put(text_value("cd"), false))
  assert_false(q.put(text_value("ef"), false))
  assert_false(q.put(text_value("ab"), true))
  assert_false(q.pull(-1, true))
  assert_true(q.pull(5, true))
  assert_eq(q.high(), 8)
  assert_eq(read_text(q.take(5, false, true)), "abcde")
  assert_eq(q.length(), 1)
  assert_eq(read_text(q.take(3, false, true)), "null")
  assert_eq(q.length(), 1)
  assert_eq(read_text(q.take(3, true, true)), "f")
  assert_eq(q.length(), 0)
}

///|
test "object mode measures entries regardless of string length" {
  let owner = fresh_state()
  owner.set("objectMode", true)
  let q = ReadQueue::new(owner, 2)
  assert_true(q.put(text_value(""), false))
  assert_false(q.put(text_value("longer"), false))
  assert_eq(q.length(), 2)
  assert_eq(read_text(q.take(2, false, false)), "")
  assert_eq(q.length(), 1)
  assert_eq(read_text(q.take(-1, false, true)), "longer")
}

///|
test "read cursor reuses consumed slots and periodically trims a long queue" {
  let owner = fresh_state()
  let q = ReadQueue::new(owner, 4096)
  for i = 0; i < 1030; i = i + 1 {
    ignore(q.put(text_value("x"), false))
  }
  ignore(q.take(-1, false, true))
  assert_eq(owner.count("bufferIndex"), 1)
  ignore(q.put(text_value("y"), true))
  assert_eq(owner.count("bufferIndex"), 0)
  assert_eq(read_text(q.take(-1, false, true)), "y")
  for i = 0; i < 1024; i = i + 1 {
    ignore(q.take(-1, false, true))
  }
  assert_eq(owner.count("bufferIndex"), 0)
  assert_eq(owner.slots(), 5)
  assert_eq(q.length(), 5)
}

///|
test "backpressure includes an active write, then drains once" {
  let q : WriteQueue = {
    chunks: @deque.Deque([]),
    length: 0,
    active: 0,
    writing: false,
    need_drain: false,
  }
  q.put(text_value("ab"))
  assert_eq(q.begin(false).length(), 1)
  assert_true(q.accept(4))
  q.put(text_value("cd"))
  assert_true(q.accept(8))
  assert_false(q.accept(4))
  assert_true(q.begin(true).is_empty())
  q.complete()
  assert_eq(q.length, 2)
  assert_false(q.drain())
  q.put(text_value("xy"))
  assert_eq(q.begin(true).length(), 2)
  assert_eq(q.active, 4)
  q.put(text_value("pending"))
  q.put(text_value("tail"))
  ignore(q.cancel())
  assert_eq(q.length, 8)
  ignore(q.cancel())
  assert_eq(q.chunks.length(), 0)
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
  assert_eq(push_action(r, false, true, false), "end")
  assert_eq(push_action(r, false, false, false), "ERR_STREAM_PUSH_AFTER_EOF")
  assert_true(claim_end(r))
  assert_false(claim_end(r))
  assert_eq(
    push_action(r, true, false, false),
    "ERR_STREAM_UNSHIFT_AFTER_END_EVENT",
  )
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
test "flow waits for a listener and exact reads leave EOF for the next read" {
  let r = fresh_state()
  r.set("flowing", true)
  assert_eq(push_action(r, false, false, false), "buffer")
  assert_eq(push_action(r, false, false, true), "data")
  assert_eq(push_action(r, false, true, false), "end")
  assert_false(finish_read(r, false, true))
  assert_true(finish_read(r, true, false))
  assert_true(finish_read(r, false, false))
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

///|
test "fan-out trims at the slowest live cursor and preserves idle data" {
  let queue = IterQueue::new(4, "drop-oldest")
  let item = empty_read()
  ignore(queue.offer(item, 2, 0, false))
  ignore(queue.offer(item, 2, 0, false))
  queue.trim([1, 0, 2])
  inspect(queue.first, content="0")
  queue.trim([2, 1])
  inspect(queue.first, content="1")
  queue.trim([])
  inspect(queue.used, content="2")
  inspect(queue.end_broadcast(0, 1), content="-1")
  inspect(queue.end_broadcast(0, 0), content="4")
  inspect(queue.entries.length(), content="1")
  inspect(iter_budget_end([3, 5, 2], 0, 4), content="2")
  inspect(iter_budget_end([3, 5, 2], 2, 1), content="3")
}

///|
test "shared readers and classic writers observe the same full queue" {
  let item = empty_read()
  let queue = IterQueue::new(2, "drop-newest")
  assert_eq(queue.share_action(), "read")
  assert_eq(queue.offer(item, 3, 0, false), "accept")
  assert_eq(queue.share_action(), "read")
  assert_eq(queue.offer(item, 1, 0, false), "drop")
  assert_eq(queue.share_action(), "wait")
  assert_eq(queue.source_batch_end([3, 2], 0), 2)
  ignore(queue.take())
  assert_eq(queue.share_action(), "read")
  ignore(queue.finish(0, false))
  assert_eq(queue.share_action(), "wait")
  let strict = IterQueue::new(2, "strict")
  ignore(strict.offer(item, 3, 0, false))
  assert_eq(strict.share_action(), "overflow")
  assert_eq(iter_pressure("strict", 1), "overflow")
  assert_eq(iter_pressure("strict", 0), "wait")
  assert_eq(iter_pressure("unbounded", 3), "wait")
  let oldest = IterQueue::new(2, "drop-oldest")
  assert_eq(oldest.source_batch_end([3, 2], 0), 1)
  assert_eq(oldest.source_batch_end([3, 2], 1), 2)
}
