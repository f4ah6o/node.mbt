///|
/// Incremental client-side RFC 6455 parser. Control frames can arrive in
/// the middle of a fragmented message, so they use a separate accumulator.
priv struct SocketReader {
  header : FixedArray[Byte]
  control : @buffer.Buffer
  message : @buffer.Buffer
  mut count : Int32
  mut header_size : Int32
  mut remaining : Int32
  mut opcode : Int32
  mut message_op : Int32
  mut fragments : Int32
  max_fragments : Int32
  max_message : Int32
  mut final_frame : Bool
  compression : Bool
  mut compressed : Bool
}

///|
fn SocketReader::new(
  compression~ : Bool = false,
  max_message~ : Int32 = MAX_MESSAGE,
  max_fragments~ : Int32 = MAX_FRAGMENTS,
) -> SocketReader {
  {
    header: FixedArray::make(10, b'\x00'),
    control: @buffer.Buffer(),
    message: @buffer.Buffer(),
    count: 0,
    header_size: 2,
    remaining: -1,
    opcode: 0,
    message_op: 0,
    fragments: 0,
    max_fragments,
    max_message,
    final_frame: false,
    compression,
    compressed: false,
  }
}

///|
/// Use the same incoming size and fragment bounds as Node v26.15.
const MAX_MESSAGE : Int32 = 128 * 1024 * 1024

///|
const MAX_FRAGMENTS : Int32 = 131072

///|
/// Return 1002 for a malformed frame or 1009 for an oversized message.
/// No payload storage is allocated based only on the advertised length.
fn SocketReader::begin(self : SocketReader) -> Int32 {
  let first = self.header[0].to_int()
  let second = self.header[1].to_int()
  let opcode = first & 15
  let final_frame = (first & 128) != 0
  // RFC 7692 signals compression only in the initial data frame. The
  // continuation and any intervening control frames have all RSV bits clear.
  let deflated = (first & 64) != 0
  if (first & 48) != 0 ||
    (deflated && (!self.compression || !(opcode is (1 | 2)))) ||
    (second & 128) != 0 ||
    !(opcode is (0 | 1 | 2 | 8 | 9 | 10)) {
    return 1002
  }
  if opcode >= 8 &&
    (!final_frame || second > 125 || (opcode == 8 && second == 1)) {
    return 1002
  }
  if (opcode == 0 && self.message_op == 0) ||
    (opcode is (1 | 2) && self.message_op != 0) {
    return 1002
  }
  let mut length = second
  if second >= 126 {
    if second == 127 && (self.header[2].to_int() & 128) != 0 {
      return 1002
    }
    length = 0
    for i = 2; i < self.header_size; i = i + 1 {
      if length > MAX_MESSAGE / 256 {
        return 1009
      }
      length = (length << 8) | self.header[i].to_int()
    }
    if length < 126 || (second == 127 && length < 65536) {
      return 1002
    }
  }
  if opcode < 8 {
    if length > self.max_message - self.message.length() ||
      self.fragments >= self.max_fragments {
      return 1009
    }
    self.fragments += 1
    if opcode != 0 {
      self.message_op = opcode
      self.compressed = deflated
    }
  }
  self.opcode = opcode
  self.final_frame = final_frame
  self.remaining = length
  self.count = 0
  self.header_size = 2
  0
}

///|
fn SocketReader::feed(
  self : SocketReader,
  input : Bytes,
  emit : (Int32, Bytes, Bool) -> Unit,
) -> Int32 {
  let mut cursor = 0
  while cursor < input.length() {
    if self.remaining < 0 {
      self.header[self.count] = input[cursor]
      cursor += 1
      self.count += 1
      if self.count == 2 {
        self.header_size = match self.header[1].to_int() & 127 {
          126 => 4
          127 => 10
          _ => 2
        }
      }
      if self.count != self.header_size {
        continue
      }
      let error = self.begin()
      if error != 0 {
        return error
      }
    }
    let control = self.opcode >= 8
    let body = if control { self.control } else { self.message }
    let size = self.remaining.min(input.length() - cursor)
    body.write_bytesview(input[cursor:cursor + size])
    cursor += size
    self.remaining -= size
    if self.remaining == 0 {
      self.remaining = -1
      if self.final_frame {
        let opcode = if control { self.opcode } else { self.message_op }
        if !control {
          self.message_op = 0
          self.fragments = 0
        }
        let data = body.to_bytes()
        body.reset()
        emit(opcode, data, !control && self.compressed)
        if opcode == 8 {
          return 0
        }
      }
    }
  }
  0
}

///|
/// The host appends a fresh four-byte mask and uses the shared node:http
/// masking routine. Client frames are always final and always masked.
fn frame_prefix(opcode : Int32, length : Int32) -> Bytes {
  let result = @buffer.Buffer(capacity=10)
  result.write_byte((128 | opcode).to_byte())
  if length < 126 {
    result.write_byte((128 | length).to_byte())
  } else if length < 65536 {
    result.write_byte(b'\xfe')
    result.write_uint16_be(length.to_uint16())
  } else {
    result.write_byte(b'\xff')
    result.write_int64_be(length.to_int64())
  }
  result.to_bytes()
}

///|
fn close_code(code : Int32, received : Bool) -> Bool {
  code == 1000 ||
  code is (3000..<=4999) ||
  (received && code is (1001..<=1003 | 1007..<=1014))
}

///|
fn upgrade_ok(status : Int32, upgrade : String, connection : String) -> Bool {
  status == 101 &&
  upgrade.trim().to_lower() == "websocket" &&
  connection.split(",").any(token => token.trim().to_lower() == "upgrade")
}

///|
/// The client offers permessage-deflate with client_max_window_bits. Reject
/// unsupported extensions and repeated or malformed negotiation parameters.
fn deflate_options(value : String, accept : (Int32, Bool) -> Unit) -> Bool {
  let mut first = true
  let mut bits = 15
  let mut reset = false
  let names = Set([])
  for token in value.split(";") {
    let item = token.trim()
    if first {
      if item != "permessage-deflate" {
        return false
      }
      first = false
      continue
    }
    let (name, number) = match item.split_once("=") {
      Some((name, arg)) => (name.trim().to_owned(), Some(arg.trim().to_owned()))
      None => (item.to_owned(), None)
    }
    if names.contains(name) {
      return false
    }
    names.insert(name)
    match (name, number) {
      ("server_no_context_takeover", None) => reset = true
      ("client_no_context_takeover", None) => ()
      ("server_max_window_bits" | "client_max_window_bits", Some(input)) => {
        let width = match input {
          "8" | "\"8\"" => 8
          "9" | "\"9\"" => 9
          "10" | "\"10\"" => 10
          "11" | "\"11\"" => 11
          "12" | "\"12\"" => 12
          "13" | "\"13\"" => 13
          "14" | "\"14\"" => 14
          "15" | "\"15\"" => 15
          _ => return false
        }
        if name == "server_max_window_bits" {
          bits = width
        }
      }
      _ => return false
    }
  }
  if first {
    return false
  }
  accept(bits, reset)
  true
}

///|
extern "js" fn bind_socket(
  make : (Bool, Int32, Int32) -> SocketReader,
  feed : (SocketReader, Bytes, (Int32, Bytes, Bool) -> Unit) -> Int32,
  frame : (Int32, Int32) -> Bytes,
  valid : (Int32, Bool) -> Bool,
  upgrade : (Int32, String, String) -> Bool,
  deflate : (String, (Int32, Bool) -> Unit) -> Bool,
  max_message : Int32,
  max_fragments : Int32,
) -> Unit =
  #| (make, feed, frame, valid, upgrade, deflate, maxMessage, maxFragments) => {
  #|   globalThis.__nodeMbt.webCore.socket = { make, feed, frame, valid, upgrade, deflate, maxMessage, maxFragments };
  #| }

///|
fn install_socket() -> Unit {
  bind_socket(
    (compression, max_message, max_fragments) => {
      SocketReader::new(compression~, max_message~, max_fragments~)
    },
    SocketReader::feed,
    frame_prefix,
    close_code,
    upgrade_ok,
    deflate_options,
    MAX_MESSAGE,
    MAX_FRAGMENTS,
  )
}
