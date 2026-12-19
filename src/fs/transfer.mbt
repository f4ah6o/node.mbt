///|
/// Only the owner of a descriptor closes it. Sync, callback, and Promise
/// adapters all drive this protocol, passing the last completion into step.
priv enum Stage {
  Pending
  Opening
  Aborting
  Sizing
  Reading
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
  mut stage : Stage
  mut total : Int32
  mut position : Int32
  mut amount : Int32
}

///|
fn new_transfer(
  reading : Bool,
  own : Bool,
  size : Int32,
  flush : Bool,
) -> Transfer {
  { reading, own, flush, stage: Pending, total: size, position: 0, amount: 0, }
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
  if aborted {
    self.stage = Aborting
    return "abort"
  }
  match self.stage {
    Pending | Opening if self.reading => {
      self.stage = Sizing
      return "fstat"
    }
    Sizing => {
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
      // start partway through it, so a short regular-file read ends its
      // remaining range. A pipe has no known total and still needs EOF.
      if self.total > 0 &&
        (
          self.position >= self.total ||
          (!self.own && result < self.amount.to_double())
        ) {
        return self.finish()
      }
    }
    Writing => {
      if result == 0.0 {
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
      65536
    } else {
      (self.total - self.position).min(524288)
    }
    return "read"
  }
  if self.position < self.total {
    self.stage = Writing
    self.amount = (self.total - self.position).min(524288)
    return "write"
  }
  if self.flush {
    self.stage = Flushing
    return "fsync"
  }
  self.finish()
}
