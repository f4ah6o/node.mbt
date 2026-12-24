///|
/// A single HTTP/1 parser for client and server. Only textual lines are copied.
/// A body event denotes a slice of this read's buffer. The consumer can stop
/// after any event for stream backpressure or a protocol upgrade.
priv enum Phase {
  Start
  Headers
  Fixed(UInt64)
  ChunkSize
  Chunk(UInt64)
  ChunkEnd
  Trailers
  UntilClose
  Done
  Failed
}

///|
priv struct Parser {
  // Empty on the server, otherwise the originating method (HEAD/CONNECT).
  mut response_to : String
  mut max_size : Int32
  mut max_fields : Int32
  // A standalone parser can obtain a fresh maxHeaderPairs limit lazily for
  // each section. Socket parsers have a fixed field count instead.
  mut pair_limit : Int32?
  mut join : Bool
  mut phase : Phase
  mut head : Head
  line : StringBuilder
  mut after_cr : Bool
  mut header_bytes : Int32
  mut event : String
  mut payload : String
  mut body_start : Int32
}

///|
fn Parser::new(
  response_to : String,
  max_size : Int32,
  max_fields : Int32,
  join : Bool,
) -> Parser {
  {
    response_to,
    max_size,
    max_fields,
    pair_limit: None,
    join,
    phase: Start,
    head: Head::new(),
    line: StringBuilder(),
    after_cr: false,
    header_bytes: 0,
    event: "",
    payload: "",
    body_start: 0,
  }
}

///|
fn Parser::idle(self : Parser) -> Bool {
  self.phase is Start && self.header_bytes == 0
}

///|
fn Parser::skip_body(self : Parser) -> Unit {
  if self.event == "headers" {
    self.phase = Done
  }
}

///|
fn Parser::set_pair_limit(self : Parser, limit : Int32) -> Unit {
  self.pair_limit = Some(limit)
}

///|
fn Parser::next_section(self : Parser) -> Unit {
  if self.pair_limit is Some(_) {
    self.pair_limit = Some(-1)
  }
}

///|
/// A transport owns its parser until the close or protocol-upgrade boundary.
/// Returned parsers must not retain fields or partial lines from the peer.
priv struct ParserPool {
  idle : Array[Parser]
  mut capacity : Double
}

///|
fn ParserPool::acquire(
  self : ParserPool,
  verb : String,
  max_size : Int32,
  max_fields : Int32,
  join : Bool,
) -> Parser {
  guard self.idle.pop() is Some(parser) else {
    return Parser::new(verb, max_size, max_fields, join)
  }
  parser.response_to = verb
  parser.max_size = max_size
  parser.max_fields = max_fields
  parser.join = join
  parser
}

///|
fn ParserPool::release(self : ParserPool, p : Parser) -> Unit {
  if self.idle.length().to_double() >= self.capacity {
    return
  }
  p.phase = Start
  p.response_to = ""
  p.pair_limit = None
  p.head = Head::new()
  p.line.reset()
  p.after_cr = false
  p.header_bytes = 0
  p.body_start = 0
  p.event = ""
  p.payload = ""
  self.idle.push(p)
}

///|
fn ParserPool::resize(self : ParserPool, capacity : Double) -> Unit {
  self.capacity = capacity
  while self.idle.length().to_double() > capacity {
    ignore(self.idle.pop())
  }
}

///|
fn response_body(verb : String, status : Int32) -> Bool {
  verb != "HEAD" && !(status is (100..<=199 | 204 | 304))
}

///|
fn Parser::framing(self : Parser) -> Phase raise ParseFailure {
  let h = self.head
  let request = self.response_to.is_empty()
  if !request && !response_body(self.response_to, h.status) {
    return Done
  }
  if !h.encodings.is_empty() {
    if h.encodings.last() == Some("chunked") {
      return ChunkSize
    }
    guard !request else { raise Failure("HPE_INVALID_TRANSFER_ENCODING") }
  }
  match h.content_length {
    Some(0UL) => Done
    Some(n) => Fixed(n)
    None => if request { Done } else { UntilClose }
  }
}

///|
fn Parser::finish_headers(self : Parser) -> Unit raise ParseFailure {
  let h = self.head
  self.phase = self.framing()
  let request = self.response_to.is_empty()
  // ClientRequest hands every CONNECT response to the 'connect' handler,
  // including refusals. The handler sees the status and any bytes already read.
  let connect = h.verb == "CONNECT" || self.response_to == "CONNECT"
  let upgrade = connect ||
    (h.has_upgrade && h.connection_upgrade && (request || h.status == 101))
  let keep = !h.close &&
    (h.version == "1.1" || h.keep_alive) &&
    !(self.phase is UntilClose)
  let meta : Json = {
    "method": Json(h.verb),
    "url": Json(h.url),
    "version": Json(h.version),
    "status": Json(h.status),
    "reason": Json(h.reason),
    "fields": h.fields.view(self.join),
    "bodyHeaders": Json(h.content_length is Some(_) || !h.encodings.is_empty()),
    "keepAlive": Json(keep),
    "upgrade": Json(upgrade),
    "connect": Json(connect),
  }
  self.payload = meta.stringify()
  self.event = "headers"
  self.next_section()
  self.head = Head::new()
  self.header_bytes = 0
}

///|
fn chunk_size(line : String) -> UInt64 raise ParseFailure {
  let text = match line.split_once(";") {
    Some((number, extensions)) => {
      guard valid_value(extensions.to_owned()) else {
        raise Failure("HPE_INVALID_CHUNK_SIZE")
      }
      number
    }
    None => line[:]
  }
  guard size_number(text.trim_end(chars=" \t"), 16UL) is Some(n) else {
    raise Failure("HPE_INVALID_CHUNK_SIZE")
  }
  n
}

///|
fn Parser::consume_line(self : Parser) -> Unit raise ParseFailure {
  let line = self.line.to_string()
  self.line.reset()
  match self.phase {
    Start =>
      if !line.is_empty() {
        self.head.start(line, self.response_to.is_empty())
        self.phase = Headers
      }
    Headers =>
      if line.is_empty() {
        self.finish_headers()
      } else {
        self.head.add(line, self.max_fields, false)
      }
    ChunkSize => {
      let size = chunk_size(line)
      self.header_bytes = 0
      self.phase = if size == 0UL { Trailers } else { Chunk(size) }
    }
    ChunkEnd => {
      guard line.is_empty() else { raise Failure("HPE_CR_EXPECTED") }
      self.header_bytes = 0
      self.phase = ChunkSize
    }
    Trailers =>
      if line.is_empty() {
        self.phase = Done
      } else {
        self.head.add(line, self.max_fields, true)
      }
    _ => raise Failure("HPE_INVALID_INTERNAL_STATE")
  }
}

///|
fn Parser::fail(self : Parser, code : String) -> Unit {
  self.event = "error"
  self.payload = code
  self.phase = Failed
}

///|
extern "js" fn bytes_to_latin1(bytes : Bytes, start : Int32, end : Int32) -> String =
  #| (bytes, start, end) => {
  #|   const len = end - start;
  #|   if (len <= 0) return "";
  #|   if (len <= 4096) return String.fromCharCode.apply(null, bytes.subarray(start, end));
  #|   let out = "";
  #|   for (let i = start; i < end; i += 4096) {
  #|     out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + 4096, end)));
  #|   }
  #|   return out;
  #| }

///|
fn Parser::advance(
  self : Parser,
  bytes : Bytes,
  offset : Int32,
  eof : Bool,
) -> Int32 {
  self.event = ""
  let mut pos = offset
  while true {
    if self.phase is Done {
      self.event = "complete"
      self.payload = if self.head.fields.raw.is_empty() {
        ""
      } else {
        self.head.fields.view(self.join).stringify()
      }
      self.head = Head::new()
      self.next_section()
      self.header_bytes = 0
      self.phase = Start
      break
    }
    if pos == bytes.length() {
      if eof {
        if self.phase is UntilClose {
          self.phase = Done
          continue
        }
        if !self.idle() {
          self.fail("HPE_INVALID_EOF_STATE")
        }
      }
      break
    }
    match self.phase {
      Fixed(left) | Chunk(left) => {
        let count = left.min((bytes.length() - pos).to_uint64())
        self.event = "body"
        self.body_start = pos
        pos += count.to_int()
        self.phase = if self.phase is Fixed(_) {
          if left == count {
            Done
          } else {
            Fixed(left - count)
          }
        } else if left == count {
          ChunkEnd
        } else {
          Chunk(left - count)
        }
        break
      }
      UntilClose => {
        self.event = "body"
        self.body_start = pos
        pos = bytes.length()
        break
      }
      Failed | Done => break
      Start | Headers | ChunkSize | ChunkEnd | Trailers => {
        if self.after_cr {
          let byte = bytes[pos]
          pos += 1
          self.header_bytes += 1
          if self.header_bytes > self.max_size {
            self.fail("HPE_HEADER_OVERFLOW")
            break
          }
          self.after_cr = false
          if byte != b'\n' {
            self.fail("HPE_LF_EXPECTED")
            break
          }
          self.consume_line() catch {
            Failure(code) => self.fail(code)
          }
          if !self.event.is_empty() {
            break
          }
          continue
        }
        let byte = bytes[pos]
        if self.phase is (Headers | Trailers) &&
          self.pair_limit is Some(-1) &&
          byte != b'\r' {
          self.event = "pairLimit"
          break
        }
        if byte == b'\r' {
          pos += 1
          self.header_bytes += 1
          if self.header_bytes > self.max_size {
            self.fail("HPE_HEADER_OVERFLOW")
            break
          }
          if pos < bytes.length() && bytes[pos] == b'\n' {
            pos += 1
            self.header_bytes += 1
            if self.header_bytes > self.max_size {
              self.fail("HPE_HEADER_OVERFLOW")
              break
            }
            self.consume_line() catch {
              Failure(code) => self.fail(code)
            }
            if !self.event.is_empty() {
              break
            }
          } else {
            self.after_cr = true
          }
          continue
        }
        if byte == b'\n' || self.phase is ChunkEnd {
          pos += 1
          self.header_bytes += 1
          self.fail(if self.header_bytes > self.max_size {
            "HPE_HEADER_OVERFLOW"
          } else {
            "HPE_CR_EXPECTED"
          })
          break
        }
        let start = pos
        let len = bytes.length()
        let check_colon = self.phase is (Headers | Trailers) &&
          self.pair_limit is Some(max) &&
          max > 0 &&
          self.head.fields.raw.length() + 2 > max
        let mut overflow_colon = false
        while pos < len {
          let b = bytes[pos]
          if b == b'\r' || b == b'\n' {
            break
          }
          if check_colon && b == b':' {
            pos += 1
            overflow_colon = true
            break
          }
          pos += 1
        }
        let chunk_len = pos - start
        self.header_bytes += chunk_len
        if overflow_colon || self.header_bytes > self.max_size {
          self.fail("HPE_HEADER_OVERFLOW")
          break
        }
        self.line.write_string(bytes_to_latin1(bytes, start, pos))
      }
    }
  }
  pos
}
