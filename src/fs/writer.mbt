///|
/// Utf8Stream counts buffered string code units separately from the byte
/// count reported by an OS write. Buffer mode uses bytes for both.
/// Use JS number arithmetic for the full uint32 range of queue limits.
#external
priv type WritePart

///|
priv struct WritePiece {
  data : WritePart
  width : Double
}

///|
priv struct WriterQueue {
  mut queue : @queue.Queue[WritePiece]
  minimum : Double
  limit : Double
  batch : Double
  mut length : Double
}

///|
/// flushSync can fail while another chunk belongs to the worker. Restore the
/// failed part at the front, without modifying the in-flight chunk.
fn WriterQueue::restore(
  self : WriterQueue,
  data : WritePart,
  width : Double,
) -> Unit {
  let queue = @queue.Queue([{ data, width, }])
  self.queue.transfer(queue)
  self.queue = queue
  self.length += width
}

///|
fn WriterQueue::new(
  minimum : Double,
  limit : Double,
  batch : Double,
) -> WriterQueue {
  { queue: @queue.Queue([]), minimum, limit, batch, length: 0, }
}

///|
fn WriterQueue::offer(
  self : WriterQueue,
  part : WritePart,
  width : Double,
  active : Double,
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
  let mut used = 0.0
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
  length : Double,
  minimum : Double,
  writing : Bool,
  destroyed : Bool,
  reopening : Bool,
  flushing : Bool,
  ending : Bool,
  submitted~ : Bool = false,
) -> String {
  if writing {
    return "wait"
  }
  if destroyed {
    // A flush attached to an in-flight write must settle before closing.
    // Destruction still discards data which hasn't reached the OS.
    return if flushing { "flush" } else { "close" }
  }
  if reopening {
    return "open"
  }
  // A direct write starts at the threshold. When a file opens or a previous
  // batch finishes, an exactly full buffer waits for another write or flush.
  if length > 0 &&
    (flushing || ending || length > minimum || (submitted && length == minimum)) {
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
/// The retry limit is a uint32 option, with zero meaning unlimited.
fn writer_retry(code : String, retries : Double, limit : Double) -> Bool {
  (code == "EAGAIN" || code == "EBUSY") && (limit == 0 || retries < limit)
}

///|
/// Pipes, terminals and descriptors closed by the owner cannot be synced.
/// Other failures still need to reach flush callbacks.
fn writer_flush_error(code : String) -> Bool {
  match code {
    "EBADF" | "EINVAL" | "ENOTSUP" | "EOPNOTSUPP" | "EROFS" => false
    _ => true
  }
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
  create : (Double, Double, Double) -> WriterQueue,
  offer : (WriterQueue, WritePart, Double, Double) -> Bool,
  restore : (WriterQueue, WritePart, Double) -> Unit,
  take : (WriterQueue) -> FixedArray[WritePart],
  length : (WriterQueue) -> Double,
  next : (WriterQueue, Bool, Bool, Bool, Bool, Bool, Bool) -> String,
  prefix : (String, Int32) -> Int32,
  retry : (String, Double, Double) -> Bool,
  flush_error : (String) -> Bool,
) -> Unit =
  #| (create, offer, restore, take, length, next, prefix, retry, flushError) => {
  #|   globalThis.__nodeMbt.fsWriterCore = { create, offer, restore, take, length, next, prefix, retry, flushError };
  #| }

///|
fn install_writer() -> Unit {
  bind_writer(
    WriterQueue::new,
    WriterQueue::offer,
    WriterQueue::restore,
    WriterQueue::take,
    q => q.length,
    (q, busy, destroyed, reopen, flush, ending, submitted) => {
      writer_step(
        q.length,
        q.minimum,
        busy,
        destroyed,
        reopen,
        flush,
        ending,
        submitted~,
      )
    },
    written_prefix,
    writer_retry,
    writer_flush_error,
  )
}
