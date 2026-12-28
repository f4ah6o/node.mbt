///|
/// The same limit selects the single-request and FileHandle paths.
const FILE_CHUNK_SIZE : Int32 = 524288

///|
/// Only the owner of a descriptor closes it. Sync, callback, and Promise
/// adapters all drive this protocol, passing the last completion into step.
priv enum Stage {
  Pending
  Opening
  Aborting
  Sizing
  Measuring
  Reading
  CheckingOverflow
  Writing
  Flushing
  Closing
  Finished
}

///|
priv struct Transfer {
  reading : Bool
  own : Bool
  flush : Bool
  synchronous : Bool
  callback_writer : Bool
  mut stage : Stage
  mut total : Int32
  mut position : Int32
  mut amount : Int32
  mut capacity : Int32
  mut borrowed_callback : Bool
}

///|
fn new_transfer(
  reading : Bool,
  own : Bool,
  size : Int32,
  flush : Bool,
  synchronous~ : Bool = false,
  callback_writer~ : Bool = false,
) -> Transfer {
  {
    reading,
    own,
    flush,
    synchronous,
    callback_writer,
    stage: Pending,
    total: size,
    position: 0,
    amount: 0,
    capacity: -1,
    borrowed_callback: false,
  }
}

///|
/// For a caller-provided buffer on a pipe, consume only its capacity and
/// then one extra byte to distinguish EOF from overflow.
fn Transfer::bound_read(
  self : Transfer,
  capacity : Int32,
  callback : Bool,
) -> Unit {
  self.capacity = capacity
  self.borrowed_callback = !self.own && callback
}

///|
fn Transfer::finish(self : Transfer) -> String {
  if self.own {
    self.stage = Closing
    "close"
  } else {
    self.stage = Finished
    "done"
  }
}

///|
fn Transfer::step(
  self : Transfer,
  result : Double,
  failed : Bool,
  aborted : Bool,
) -> String {
  match self.stage {
    Closing | Finished => {
      self.stage = Finished
      return "done"
    }
    Pending => {
      if aborted {
        self.stage = Finished
        return "abort"
      }
      if self.own {
        self.stage = Opening
        return "open"
      }
    }
    Opening if failed => {
      self.stage = Finished
      return "done"
    }
    _ => ()
  }
  if failed {
    return self.finish()
  }
  // Signal checks occur between chunks. Once the last write completes,
  // a borrowed descriptor still needs its requested flush.
  let cancellable = match self.stage {
    Writing => result < (self.total - self.position).to_double()
    Flushing => false
    _ => true
  }
  if aborted && cancellable {
    self.stage = Aborting
    return "abort"
  }
  match self.stage {
    Pending | Opening if self.reading => {
      self.stage = Sizing
      return "fstat"
    }
    Opening if self.callback_writer => {
      // The caller may resize the source view before open completes.
      // Query its length after the fd is ours, so a throwing getter
      // follows the same close protocol as other transfer failures.
      self.stage = Measuring
      return "measure"
    }
    Sizing | Measuring => {
      if result > 2147483647.0 {
        return "tooLarge"
      }
      self.total = result.to_int()
    }
    Reading => {
      if result == 0.0 {
        return self.finish()
      }
      if self.position.to_double() + result > 2147483647.0 {
        return "tooLarge"
      }
      self.position += result.to_int()
      // fstat reports the complete file size. A borrowed descriptor may
      // start partway through it. FileHandle can finish on a short tail.
      // Sync and callback adapters retry until the next read reaches EOF.
      if self.total > 0 &&
        (
          self.position >= self.total ||
          (
            !self.own &&
            !self.synchronous &&
            !self.borrowed_callback &&
            result < self.amount.to_double()
          )
        ) {
        return self.finish()
      }
    }
    CheckingOverflow => {
      // A callback read on a borrowed fd returns the populated view even
      // when the extra byte exists. Sync and owned reads report the error.
      if result == 0.0 || self.borrowed_callback {
        return self.finish()
      }
      return "overflow"
    }
    Writing => {
      // Callback writes report a partial completion even for zero bytes.
      // The public adapter retries with the same offset and remainder.
      if result == 0.0 && !self.callback_writer {
        return "noProgress"
      }
      self.position += result.to_int()
    }
    Flushing => return self.finish()
    _ => ()
  }
  if self.reading {
    self.stage = Reading
    // Procfs and pipes can report a zero size even when data is available.
    self.amount = if self.total == 0 {
      if self.capacity == self.position {
        self.stage = CheckingOverflow
        self.amount = 1
        return "probe"
      }
      if self.capacity < 0 {
        if self.synchronous {
          8192
        } else {
          65536
        }
      } else if self.synchronous {
        self.capacity - self.position
      } else {
        (self.capacity - self.position).min(65536)
      }
    } else if self.synchronous {
      self.total - self.position
    } else {
      (self.total - self.position).min(FILE_CHUNK_SIZE)
    }
    return "read"
  }
  // fs.writeFile on a borrowed fd or a flushed path still submits one
  // fs.write for an empty input, which can report a descriptor error.
  let initial_write = match self.stage {
    Pending | Measuring => self.callback_writer
    _ => false
  }
  if self.position < self.total || initial_write {
    self.stage = Writing
    let remaining = self.total - self.position
    self.amount = if self.synchronous || self.callback_writer {
      remaining
    } else {
      remaining.min(FILE_CHUNK_SIZE)
    }
    return "write"
  }
  if self.flush {
    self.stage = Flushing
    return "fsync"
  }
  self.finish()
}

///|
/// A short read from a borrowed descriptor still has the regular file's
/// full backing capacity, even when the descriptor started past byte zero.
/// The synchronous API uses Buffer's small-allocation pool. The callback
/// and promise APIs produce a transferable backing store.
fn read_storage(
  size : Double,
  owned : Bool,
  synchronous : Bool,
  pool_limit : Int32,
) -> String {
  if size <= 0.0 || size > 2147483647.0 {
    return "chunks"
  }
  if synchronous && size < pool_limit.to_double() {
    return "pooled"
  }
  if !owned || size > FILE_CHUNK_SIZE.to_double() {
    return "dedicated"
  }
  // A single complete libuv read can supply the returned storage directly.
  "direct"
}
