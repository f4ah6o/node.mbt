///|
/// Stream chunks may be Buffers, decoded strings, or arbitrary JS values.
/// Keep the original object for a full-chunk read, including in object mode.
priv struct ReadQueue {
  state : State
}

///|
extern "js" fn State::init_buffer(self : State, high : Int32) -> Unit =
  #| (state, high) => {
  #|   state.highWaterMark = high;
  #|   state.buffer = [];
  #|   state.bufferIndex = 0;
  #|   state.length = 0;
  #| }

///|
extern "js" fn State::set_count(
  self : State,
  key : String,
  value : Int32,
) -> Unit =
  #| (state, key, value) => { state[key] = value; }

///|
extern "js" fn State::slots(self : State) -> Int32 =
  #| state => state.buffer.length

///|
extern "js" fn State::first(self : State) -> Value =
  #| state => state.buffer[state.bufferIndex]

///|
extern "js" fn State::store(self : State, index : Int32, chunk : Value) -> Unit =
  #| (state, index, chunk) => { state.buffer[index] = chunk; }

///|
extern "js" fn State::prepend(self : State, chunk : Value) -> Unit =
  #| (state, chunk) => { state.buffer.unshift(chunk); }

///|
extern "js" fn State::discard_prefix(self : State, count : Int32) -> Unit =
  #| (state, count) => {
  #|   if (count === state.buffer.length) state.buffer.length = 0;
  #|   else state.buffer.splice(0, count);
  #|   state.bufferIndex = 0;
  #| }

///|
fn ReadQueue::new(state : State, high : Int32) -> ReadQueue {
  state.init_buffer(high)
  { state, }
}

///|
fn ReadQueue::high(self : ReadQueue) -> Int32 {
  self.state.count("highWaterMark")
}

///|
fn ReadQueue::length(self : ReadQueue) -> Int32 {
  self.state.count("length")
}

///|
/// readableBuffer is an observable live array. Reuse consumed slots on
/// unshift and release their references immediately on read. Compact only
/// after a long run of reads so a long queue does not incur quadratic work.
fn ReadQueue::advance(self : ReadQueue) -> Unit {
  let state = self.state
  let index = state.count("bufferIndex")
  if index + 1 == state.slots() || index >= 1024 {
    state.discard_prefix(index + 1)
  } else {
    state.store(index, empty_read())
    state.set_count("bufferIndex", index + 1)
  }
}

///|
priv struct WriteQueue {
  chunks : @deque.Deque[Value]
  mut length : Int32
  mut active : Int32
  mut writing : Bool
  mut need_drain : Bool
}

///|
extern "js" fn size(chunk : Value) -> Int32 =
  #| chunk => chunk.length

///|
extern "js" fn write_size(request : Value) -> Int32 =
  #| request => request.length

///|
extern "js" fn slice(chunk : Value, start : Int32, end : Int32) -> Value =
  #| (chunk, start, end) => chunk.slice(start, end)

///|
extern "js" fn concat(parts : FixedArray[Value], length : Int32) -> Value =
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
  let state = self.state
  let count = if state.flag("objectMode") { 1 } else { size(chunk) }
  if count > 0 {
    if front {
      let index = state.count("bufferIndex")
      if index > 0 {
        state.set_count("bufferIndex", index - 1)
        state.store(index - 1, chunk)
      } else {
        state.prepend(chunk)
      }
    } else {
      state.store(state.slots(), chunk)
    }
    state.set_count("length", self.length() + count)
  }
  self.length() == 0 || self.length() < self.high()
}

///|
/// A byte stream grows its pull budget to accommodate explicit large reads.
/// A negative size means read() with no argument, distinct from read(0).
fn ReadQueue::amount(
  self : ReadQueue,
  want : Int32,
  ended : Bool,
  chunkwise : Bool,
) -> Int32 {
  if want > self.high() {
    let mut next = 1
    while next < want && next < 0x40000000 {
      next *= 2
    }
    self.state.set_count("highWaterMark", next)
  }
  let length = self.length()
  if want == 0 || length == 0 {
    0
  } else if self.state.flag("objectMode") {
    1
  } else if want < 0 {
    if chunkwise {
      size(self.state.first())
    } else {
      length
    }
  } else if want <= length {
    want
  } else if ended {
    length
  } else {
    0
  }
}

///|
fn ReadQueue::pull(self : ReadQueue, want : Int32, chunkwise : Bool) -> Bool {
  let available = self.amount(want, false, chunkwise)
  self.length() == 0 || self.length() - available < self.high()
}

///|
fn ReadQueue::take(
  self : ReadQueue,
  want : Int32,
  ended : Bool,
  chunkwise : Bool,
) -> Value {
  let count = self.amount(want, ended, chunkwise)
  if count <= 0 {
    return empty_read()
  }
  let state = self.state
  state.set_count("length", self.length() - count)
  let first = state.first()
  if state.flag("objectMode") || count == size(first) {
    self.advance()
    return first
  }
  let mut remaining = count
  let parts = []
  while remaining > 0 {
    let chunk = state.first()
    let length = size(chunk)
    if remaining < length {
      parts.push(slice(chunk, 0, remaining))
      state.store(state.count("bufferIndex"), slice(chunk, remaining, length))
      break
    }
    self.advance()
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
fn WriteQueue::accept(self : WriteQueue, high : Int32) -> Bool {
  if self.length == 0 || self.length < high {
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
/// Failure callbacks observe the size of the requests still queued behind
/// them. An earlier write may still be running and retains its active bytes.
fn WriteQueue::cancel(self : WriteQueue) -> Value {
  if self.chunks.is_empty() {
    return empty_read()
  }
  let item = self.chunks.remove(0)
  self.length -= write_size(item)
  item
}

///|
extern "js" fn read_methods(
  put : (Value, Bool) -> Bool,
  take : (Int32, Bool, Bool) -> Value,
  pull : (Int32, Bool) -> Bool,
) -> Value =
  #| (put, take, pull) => ({ put, take, pull })

///|
fn read_queue(state : State, high : Int32) -> Value {
  let queue = ReadQueue::new(state, high)
  read_methods(
    (value, front) => queue.put(value, front),
    (want, ended, flow) => queue.take(want, ended, flow),
    (want, flow) => queue.pull(want, flow),
  )
}

///|
extern "js" fn write_methods(
  length : () -> Int32,
  queued : () -> Int32,
  writing : () -> Bool,
  need_drain : () -> Bool,
  contents : () -> FixedArray[Value],
  put : (Value) -> Unit,
  accept : (Int32) -> Bool,
  begin : (Bool) -> FixedArray[Value],
  complete : () -> Unit,
  drain : () -> Bool,
  cancel : () -> Value,
) -> Value =
  #| (length, queued, writing, needDrain, contents, put, accept, begin, complete, drain, cancel) =>
  #|   ({ length, queued, writing, needDrain, contents, put, accept, begin, complete, drain, cancel })

///|
fn write_queue() -> Value {
  let queue : WriteQueue = {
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
    high => queue.accept(high),
    vector => queue.begin(vector),
    () => queue.complete(),
    () => queue.drain(),
    () => queue.cancel(),
  )
}

///|
extern "js" fn bind_streams(
  read_queue : (State, Int32) -> Value,
  write_queue : () -> Value,
) -> Unit =
  #| (readQueue, writeQueue) => {
  #|   globalThis.__nodeMbt.streamCore = { readQueue, writeQueue };
  #| }

///|
fn install_streams() -> Unit {
  bind_streams(read_queue, write_queue)
}
