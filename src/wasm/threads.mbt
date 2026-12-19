///|
/// Wasmtime owns validation. This pass runs only on validated bytes. Its
/// purpose is to reject guest wait/notify before instantiation: those waits
/// use Wasmtime's private futex queue, which cannot observe a JS wakeup or
/// a Worker termination interrupt through the C API.
fn Cursor::skip_leb(self : Cursor, end : Int32) -> Bool {
  while self.pos < end {
    let byte = self.bytes[self.pos]
    self.pos += 1
    if byte < 128 {
      return true
    }
  }
  false
}

///|
fn Cursor::skip_typed(self : Cursor, end : Int32) -> Bool {
  if self.pos >= end {
    return false
  }
  let code = self.bytes[self.pos]
  self.pos += 1
  (code != 0x63 && code != 0x64) || self.skip_leb(end)
}

///|
fn Cursor::skip_address(self : Cursor, end : Int32) -> Bool {
  let flags = self.uint(end)
  flags >= 0 && ((flags & 64) == 0 || self.skip_leb(end)) && self.skip_leb(end)
}

///|
fn Cursor::skip_vector(self : Cursor, end : Int32) -> Bool {
  let sub = self.uint(end)
  if sub < 0 {
    return false
  }
  if sub <= 11 || sub == 92 || sub == 93 {
    return self.skip_address(end)
  }
  if sub == 12 || sub == 13 {
    self.pos += 16
  } else if sub >= 21 && sub <= 34 {
    self.pos += 1
  } else if sub >= 84 && sub <= 91 {
    if !self.skip_address(end) {
      return false
    }
    self.pos += 1
  }
  self.pos <= end
}

///|
fn Cursor::skip_bulk(self : Cursor, end : Int32) -> Bool {
  let sub = self.uint(end)
  match sub {
    8 | 10 | 12 | 14 => self.skip_leb(end) && self.skip_leb(end)
    9 | 11 | 13 | 15 | 16 | 17 => self.skip_leb(end)
    _ => sub >= 0 && sub < 8
  }
}

///|
/// Decode immediates before interpreting 0xfe. Those bytes can be legitimate
/// constants, offsets or function indices, including in a non-threaded module.
fn Cursor::check_body(self : Cursor, end : Int32) -> Int32 {
  let locals = self.uint(end)
  if locals < 0 {
    return 2
  }
  for _ in 0..<locals {
    if !self.skip_leb(end) || !self.skip_typed(end) {
      return 2
    }
  }
  while self.pos < end {
    let op = self.bytes[self.pos].to_int()
    self.pos += 1
    let ok = match op {
      0x00 | 0x01 | 0x05 | 0x0b | 0x0f | 0x1a | 0x1b | 0xd1 => true
      0x02 | 0x03 | 0x04 | 0x0c | 0x0d | 0x10 | 0x12 | 0x14 | 0x15
      | 0x3f | 0x40 | 0x41 | 0x42 | 0xd0 | 0xd2 | 0xd5 | 0xd6 => self.skip_leb(end)
      0x11 | 0x13 => self.skip_leb(end) && self.skip_leb(end)
      0x0e => {
        let n = self.uint(end)
        if n < 0 {
          return 2
        }
        for _ in 0..<n {
          if !self.skip_leb(end) {
            return 2
          }
        }
        self.skip_leb(end)
      }
      0x1c => {
        let n = self.uint(end)
        if n < 0 {
          return 2
        }
        for _ in 0..<n {
          if !self.skip_typed(end) {
            return 2
          }
        }
        true
      }
      0x43 | 0x44 => {
        self.pos += if op == 0x43 { 4 } else { 8 }
        self.pos <= end
      }
      0xfc => self.skip_bulk(end)
      0xfd => self.skip_vector(end)
      0xfe => {
        let sub = self.uint(end)
        if sub >= 0 && sub <= 2 {
          return 1
        }
        if sub == 3 {
          self.skip_leb(end)
        } else {
          sub >= 16 && sub <= 78 && self.skip_address(end)
        }
      }
      _ =>
        if op >= 0x28 && op <= 0x3e {
          self.skip_address(end)
        } else if op >= 0x20 && op <= 0x26 {
          self.skip_leb(end)
        } else {
          op >= 0x45 && op <= 0xc4
        }
    }
    if !ok {
      return 2
    }
  }
  0
}

///|
fn Cursor::needs_check(self : Cursor, end : Int32) -> Bool {
  for i in self.pos..<(end - 1) {
    if self.bytes[i] == 0xfe && (self.bytes[i + 1].to_int() & 127) <= 2 {
      return true
    }
  }
  false
}

///|
fn thread_support(bytes : Bytes) -> Int32 {
  let c = Cursor::{ bytes, pos: 8, }
  let length = bytes.length()
  while c.pos < length {
    let section = bytes[c.pos]
    c.pos += 1
    let size = c.uint(length)
    if size < 0 || size > length - c.pos {
      return 2
    }
    let end = c.pos + size
    if section == 5 {
      let n = c.uint(end)
      if n < 0 {
        return 2
      }
      for _ in 0..<n {
        let flags = c.uint(end)
        if flags < 0 || flags > 3 || c.uint(end) < 0 {
          return 2
        }
        if (flags & 1) != 0 {
          let maximum = c.uint(end)
          if maximum < 0 {
            return 2
          }
          if (flags & 2) != 0 && maximum > 32767 {
            return 3
          }
        }
      }
    } else if section == 10 {
      let n = c.uint(end)
      if n < 0 {
        return 2
      }
      for _ in 0..<n {
        let body = c.uint(end)
        if body < 0 || body > end - c.pos {
          return 2
        }
        let stop = c.pos + body
        if c.needs_check(stop) {
          let status = c.check_body(stop)
          if status != 0 {
            return status
          }
        }
        c.pos = stop
      }
    }
    c.pos = end
  }
  0
}
