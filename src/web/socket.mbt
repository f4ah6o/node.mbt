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
  mut final_frame : Bool
}

///|
fn SocketReader::new() -> SocketReader {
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
    final_frame: false,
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
  // Clients never accept masked input. No extensions are negotiated.
  if (first & 112) != 0 ||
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
    if length > MAX_MESSAGE - self.message.length() ||
      self.fragments >= MAX_FRAGMENTS {
      return 1009
    }
    self.fragments += 1
    if opcode != 0 {
      self.message_op = opcode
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
  emit : (Int32, Bytes) -> Unit,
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
        emit(opcode, data)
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
extern "js" fn bind_socket(
  make : () -> SocketReader,
  feed : (SocketReader, Bytes, (Int32, Bytes) -> Unit) -> Int32,
  frame : (Int32, Int32) -> Bytes,
  valid : (Int32, Bool) -> Bool,
  upgrade : (Int32, String, String) -> Bool,
) -> Unit =
  #| (make, feed, frame, valid, upgrade) => {
  #|   globalThis.__nodeMbt.webCore.socket = { make, feed, frame, valid, upgrade };
  #| }

///|
fn install_socket() -> Unit {
  bind_socket(
    SocketReader::new,
    SocketReader::feed,
    frame_prefix,
    close_code,
    upgrade_ok,
  )
}
