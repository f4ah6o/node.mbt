///|
/// Stream chunks may be Buffers, decoded strings, or arbitrary JS values.
/// Keep the original object for a full-chunk read, including in object mode.
priv struct ReadQueue {
  chunks : @deque.Deque[Value]
  object_mode : Bool
  mut high : Int
  mut length : Int
}

///|
priv struct WriteQueue {
  chunks : @deque.Deque[Value]
  high : Int
  mut length : Int
  mut active : Int
  mut writing : Bool
  mut need_drain : Bool
}

///|
extern "js" fn size(chunk : Value) -> Int =
  #| chunk => chunk.length

///|
extern "js" fn write_size(request : Value) -> Int =
  #| request => request.length

///|
extern "js" fn slice(chunk : Value, start : Int, end : Int) -> Value =
  #| (chunk, start, end) => chunk.slice(start, end)

///|
extern "js" fn concat(parts : FixedArray[Value], length : Int) -> Value =
  #| (parts, length) => typeof parts[0] === 'string' ? parts.join('') : Buffer.concat(parts, length)

///|
extern "js" fn empty_read() -> Value =
  #| () => null

///|
fn snapshot(chunks : @deque.Deque[Value]) -> FixedArray[Value] {
  FixedArray::makei(chunks.length(), i => chunks[i])
}

///|
fn ReadQueue::put(self : ReadQueue, chunk : Value, front : Bool) -> Bool {
  let count = if self.object_mode { 1 } else { size(chunk) }
  if count > 0 {
    if front {
      self.chunks.push_front(chunk)
    } else {
      self.chunks.push_back(chunk)
    }
    self.length += count
  }
  self.length == 0 || self.length < self.high
}

///|
/// A byte stream grows its pull budget to accommodate explicit large reads.
/// A negative size means read() with no argument, distinct from read(0).
fn ReadQueue::amount(
  self : ReadQueue,
  want : Int,
  ended : Bool,
  flowing : Bool,
) -> Int {
  if want > self.high {
    let mut next = 1
    while next < want && next < 0x40000000 {
      next *= 2
    }
    self.high = next
  }
  if want == 0 || self.length == 0 {
    0
  } else if self.object_mode {
    1
  } else if want < 0 {
    if flowing {
      size(self.chunks[0])
    } else {
      self.length
    }
  } else if want <= self.length {
    want
  } else if ended {
    self.length
  } else {
    0
  }
}

///|
fn ReadQueue::pull(self : ReadQueue, want : Int, flowing : Bool) -> Bool {
  let available = self.amount(want, false, flowing)
  self.length == 0 || self.length - available < self.high
}

///|
fn ReadQueue::take(self : ReadQueue, want : Int, ended : Bool, flowing : Bool) -> Value {
  let count = self.amount(want, ended, flowing)
  if count <= 0 {
    return empty_read()
  }
  self.length -= count
  if self.object_mode || count == size(self.chunks[0]) {
    return self.chunks.remove(0)
  }
  let mut remaining = count
  let parts = []
  while remaining > 0 {
    let chunk = self.chunks.remove(0)
    let length = size(chunk)
    if remaining < length {
      parts.push(slice(chunk, 0, remaining))
      self.chunks.push_front(slice(chunk, remaining, length))
      break
    }
    parts.push(chunk)
    remaining -= length
  }
  if parts.length() == 1 {
    parts[0]
  } else {
    concat(FixedArray::makei(parts.length(), i => parts[i]), count)
  }
}

///|
fn WriteQueue::put(self : WriteQueue, entry : Value) -> Unit {
  self.length += write_size(entry)
  self.chunks.push_back(entry)
}

///|
/// Include pending *and* active bytes until the underlying write completes.
/// Synchronous completion before write() returns must not cause a false drain.
fn WriteQueue::accept(self : WriteQueue) -> Bool {
  if self.length == 0 || self.length < self.high {
    true
  } else {
    self.need_drain = true
    false
  }
}

///|
fn WriteQueue::begin(self : WriteQueue, vector : Bool) -> FixedArray[Value] {
  if self.writing || self.chunks.is_empty() {
    return []
  }
  self.writing = true
  let count = if vector { self.chunks.length() } else { 1 }
  FixedArray::makei(count, _ => {
    let request = self.chunks.remove(0)
    self.active += write_size(request)
    request
  })
}

///|
fn WriteQueue::complete(self : WriteQueue) -> Unit {
  self.writing = false
  self.length -= self.active
  self.active = 0
}

///|
fn WriteQueue::drain(self : WriteQueue) -> Bool {
  if self.need_drain && self.length == 0 && !self.writing {
    self.need_drain = false
    true
  } else {
    false
  }
}

///|
fn WriteQueue::cancel(self : WriteQueue) -> FixedArray[Value] {
  let entries = snapshot(self.chunks)
  self.chunks.clear()
  self.length = self.active
  entries
}

///|
extern "js" fn read_methods(
  length : () -> Int,
  high : () -> Int,
  contents : () -> FixedArray[Value],
  put : (Value, Bool) -> Bool,
  take : (Int, Bool, Bool) -> Value,
  pull : (Int, Bool) -> Bool,
) -> Value =
  #| (length, high, contents, put, take, pull) => ({ length, high, contents, put, take, pull })

///|
fn read_queue(object_mode : Bool, high : Int) -> Value {
  let queue : ReadQueue = { object_mode, high, length: 0, chunks: @deque.Deque([]) }
  read_methods(
    () => queue.length,
    () => queue.high,
    () => snapshot(queue.chunks),
    (value, front) => queue.put(value, front),
    (want, ended, flow) => queue.take(want, ended, flow),
    (want, flow) => queue.pull(want, flow),
  )
}

///|
extern "js" fn write_methods(
  length : () -> Int,
  queued : () -> Int,
  writing : () -> Bool,
  need_drain : () -> Bool,
  contents : () -> FixedArray[Value],
  put : (Value) -> Unit,
  accept : () -> Bool,
  begin : (Bool) -> FixedArray[Value],
  complete : () -> Unit,
  drain : () -> Bool,
  cancel : () -> FixedArray[Value],
) -> Value =
  #| (length, queued, writing, needDrain, contents, put, accept, begin, complete, drain, cancel) =>
  #|   ({ length, queued, writing, needDrain, contents, put, accept, begin, complete, drain, cancel })

///|
fn write_queue(high : Int) -> Value {
  let queue : WriteQueue = {
    high,
    length: 0,
    chunks: @deque.Deque([]),
    active: 0,
    writing: false,
    need_drain: false,
  }
  write_methods(
    () => queue.length,
    () => queue.chunks.length(),
    () => queue.writing,
    () => queue.need_drain,
    () => snapshot(queue.chunks),
    entry => queue.put(entry),
    () => queue.accept(),
    vector => queue.begin(vector),
    () => queue.complete(),
    () => queue.drain(),
    () => queue.cancel(),
  )
}

///|
extern "js" fn bind_streams(
  read_queue : (Bool, Int) -> Value,
  write_queue : (Int) -> Value,
) -> Unit =
  #| (readQueue, writeQueue) => {
  #|   globalThis.__nodeMbt.streamCore = { readQueue, writeQueue };
  #| }

///|
fn install_streams() -> Unit {
  bind_streams(read_queue, write_queue)
}
