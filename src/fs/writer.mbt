///|
/// Utf8Stream counts buffered string code units separately from the byte
/// count reported by an OS write. Buffer mode uses bytes for both.
#external
priv type WritePart

///|
priv struct WritePiece {
  data : WritePart
  width : Int32
}

///|
priv struct WriterQueue {
  queue : @queue.Queue[WritePiece]
  minimum : Int32
  limit : Int32
  batch : Int32
  mut length : Int32
}

///|
fn WriterQueue::new(
  minimum : Int32,
  limit : Int32,
  batch : Int32,
) -> WriterQueue {
  { queue: @queue.Queue([]), minimum, limit, batch, length: 0, }
}

///|
fn WriterQueue::offer(
  self : WriterQueue,
  part : WritePart,
  width : Int32,
  active : Int32,
) -> Bool {
  if self.limit > 0 && width > self.limit - self.length - active {
    return false
  }
  if width > 0 {
    self.queue.push({ data: part, width, })
    self.length += width
  }
  true
}

///|
fn WriterQueue::take(self : WriterQueue) -> FixedArray[WritePart] {
  let parts = []
  let mut used = 0
  while self.queue.peek() is Some(piece) {
    if used > 0 && piece.width > self.batch - used {
      break
    }
    ignore(self.queue.pop())
    used += piece.width
    self.length -= piece.width
    parts.push(piece.data)
  }
  FixedArray::from_array(parts)
}

///|
fn writer_step(
  length : Int32,
  minimum : Int32,
  writing : Bool,
  destroyed : Bool,
  reopening : Bool,
  flushing : Bool,
  ending : Bool,
) -> String {
  if writing {
    return "wait"
  }
  if destroyed {
    return "close"
  }
  if reopening {
    return "open"
  }
  if length > 0 && (flushing || ending || length >= minimum) {
    return "write"
  }
  if flushing {
    return "flush"
  }
  if ending {
    return "close"
  }
  "idle"
}

///|
/// Return the complete UTF-16 prefix represented by a partial UTF-8 write.
/// An incomplete code point must stay available for the next write.
fn written_prefix(text : String, count : Int32) -> Int32 {
  let mut used = 0
  let mut i = 0
  while i < text.length() {
    let unit = text[i].to_int()
    let pair = unit >= 0xd800 &&
      unit <= 0xdbff &&
      i + 1 < text.length() &&
      text[i + 1] >= 0xdc00 &&
      text[i + 1] <= 0xdfff
    let width = if unit < 0x80 {
      1
    } else if unit < 0x800 {
      2
    } else if pair {
      4
    } else {
      3
    }
    if width > count - used {
      break
    }
    used += width
    i += if pair { 2 } else { 1 }
  }
  i
}

///|
extern "js" fn bind_writer(
  create : (Int32, Int32, Int32) -> WriterQueue,
  offer : (WriterQueue, WritePart, Int32, Int32) -> Bool,
  take : (WriterQueue) -> FixedArray[WritePart],
  length : (WriterQueue) -> Int32,
  next : (WriterQueue, Bool, Bool, Bool, Bool, Bool) -> String,
  prefix : (String, Int32) -> Int32,
) -> Unit =
  #| (create, offer, take, length, next, prefix) => {
  #|   globalThis.__nodeMbt.fsWriterCore = { create, offer, take, length, next, prefix };
  #| }

///|
fn install_writer() -> Unit {
  bind_writer(
    WriterQueue::new,
    WriterQueue::offer,
    WriterQueue::take,
    q => q.length,
    (q, busy, destroyed, reopen, flush, ending) => {
      writer_step(q.length, q.minimum, busy, destroyed, reopen, flush, ending)
    },
    written_prefix,
  )
}
