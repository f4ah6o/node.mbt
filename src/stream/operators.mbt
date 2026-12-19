///|
/// Ordered stream operators have two limits. Starting work occupies a
/// concurrency slot. Its result keeps an output slot until consumed, even
/// when later work finishes first. Releasing either can unblock the source.
priv struct MapQueue {
  results : @deque.Deque[Value]
  concurrency : Double
  capacity : Double
  mut active : Double
  mut stopped : Bool
}

///|
fn MapQueue::new(concurrency : Double, allowance : Double) -> MapQueue {
  {
    results: @deque.Deque([]),
    concurrency,
    capacity: concurrency + allowance,
    active: 0,
    stopped: false,
  }
}

///|
fn MapQueue::ready(self : MapQueue) -> Bool {
  !self.stopped &&
  self.active < self.concurrency &&
  self.results.length().to_double() < self.capacity
}

///|
fn MapQueue::start(self : MapQueue, value : Value) -> Unit {
  self.active += 1
  self.results.push_back(value)
}

///|
fn MapQueue::settle(self : MapQueue) -> Bool {
  self.active -= 1
  self.ready()
}

///|
fn MapQueue::consume(self : MapQueue) -> Bool {
  if !self.results.is_empty() {
    ignore(self.results.remove(0))
  }
  self.ready()
}

///|
fn MapQueue::stop(self : MapQueue) -> Unit {
  self.stopped = true
  self.results.clear()
}

///|
extern "js" fn map_api(
  ready : () -> Bool,
  start : (Value) -> Unit,
  settle : () -> Bool,
  consume : () -> Bool,
  front : () -> Value,
  count : () -> Int32,
  stop : () -> Unit,
) -> Value =
  #| (ready, start, settle, consume, front, count, stop) =>
  #|   ({ ready, start, settle, consume, front, count, stop })

///|
fn map_queue(concurrency : Double, allowance : Double) -> Value {
  let queue = MapQueue::new(concurrency, allowance)
  map_api(
    () => queue.ready(),
    item => queue.start(item),
    () => queue.settle(),
    () => queue.consume(),
    () => if queue.results.is_empty() { empty_read() } else { queue.results[0] },
    () => queue.results.length(),
    () => queue.stop(),
  )
}

///|
extern "js" fn bind_map_queue(create : (Double, Double) -> Value) -> Unit =
  #| create => { globalThis.__nodeMbt.streamCore.mapQueue = create; }

///|
test "operator concurrency and ordered output capacity are independent" {
  let queue = MapQueue::new(2, 1)
  let item = empty_read()
  queue.start(item)
  assert_true(queue.ready())
  queue.start(item)
  assert_false(queue.ready())
  assert_true(queue.settle())
  queue.start(item)
  assert_false(queue.ready())
  assert_false(queue.settle())
  assert_false(queue.settle())
  assert_true(queue.consume())
  queue.start(item)
  queue.stop()
  assert_false(queue.ready())
  assert_false(queue.settle())
  assert_true(queue.results.is_empty())
}
