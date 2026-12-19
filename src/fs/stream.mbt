///|
/// A writev completion can end in the middle of any buffer. Keep the
/// cursor in the original vector so the next call retains its boundaries.
priv struct StreamWrite {
  widths : FixedArray[Int32]
  mut index : Int32
  mut offset : Int32
  mut retries : Int32
}

///|
fn StreamWrite::new(widths : FixedArray[Int32]) -> StreamWrite {
  { widths, index: 0, offset: 0, retries: 0, }
}

///|
fn StreamWrite::advance(
  self : StreamWrite,
  written : Double,
  code : String,
) -> String {
  if code != "" && code != "EAGAIN" {
    return "error"
  }
  if written < 0 || written.is_nan() {
    return "noProgress"
  }
  let mut consumed = if code == "EAGAIN" { 0.0 } else { written }
  while self.index < self.widths.length() {
    let remaining = self.widths[self.index] - self.offset
    if consumed < remaining.to_double() {
      self.offset += consumed.to_int()
      break
    }
    consumed -= remaining.to_double()
    self.index += 1
    self.offset = 0
  }
  if self.index == self.widths.length() {
    return "done"
  }
  if written == 0 || code == "EAGAIN" {
    if self.retries >= 5 {
      return "noProgress"
    }
    self.retries += 1
  } else {
    self.retries = 0
  }
  "write"
}

///|
extern "js" fn bind_stream(
  create : (FixedArray[Int32]) -> StreamWrite,
  advance : (StreamWrite, Double, String) -> String,
  index : (StreamWrite) -> Int32,
  offset : (StreamWrite) -> Int32,
) -> Unit =
  #| (create, advance, index, offset) => {
  #|   globalThis.__nodeMbt.fsStreamCore = { create, advance, index, offset };
  #| }

///|
fn install_stream() -> Unit {
  bind_stream(StreamWrite::new, StreamWrite::advance, w => w.index, w => {
    w.offset
  })
}
