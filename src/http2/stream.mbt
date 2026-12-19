///|
/// Application-side lifecycle complements the transport's stream state. A
/// peer's END_STREAM does not close the local write side, and vice versa.
priv struct Flow {
  mut local_end : Bool
  mut remote_end : Bool
  mut headers : Bool
  mut received : Bool
  mut closed : Bool
  mut credit : Int32
}

///|
fn Flow::new() -> Flow {
  {
    local_end: false,
    remote_end: false,
    headers: false,
    received: false,
    closed: false,
    credit: 0,
  }
}

///|
fn Flow::step(self : Flow, event : String) -> Bool {
  match event {
    "closed" => self.closed
    "sent" => self.headers
    "localEnd" => self.local_end
    "remoteEnd" => self.remote_end
    "received" => self.received
    "close" if !self.closed => {
      self.closed = true
      true
    }
    _ if self.closed => false
    "respond" if !self.headers => {
      self.headers = true
      true
    }
    "receive" if !self.received => {
      self.received = true
      true
    }
    "finish" if !self.local_end => {
      self.local_end = true
      true
    }
    "end" if !self.remote_end => {
      self.remote_end = true
      true
    }
    _ => false
  }
}

///|
/// Release connection credit independently. Delay the stream's own WINDOW_UPDATE
/// while its Readable is full, so other streams can continue to make progress.
fn Flow::consume(self : Flow, count : Int32, ready : Bool) -> Int32 {
  if self.closed || self.remote_end {
    return 0
  }
  self.credit += count
  if !ready {
    return 0
  }
  let size = self.credit
  self.credit = 0
  size
}

///|
/// The server diagnostics event carries Node's local stream flags. The
/// corresponding client event carries the received HEADERS frame flags.
fn Flow::diagnostic_flags(self : Flow, head : Bool, trailers : Bool) -> Int32 {
  let mut flags = 1 // ready
  if self.closed {
    flags = flags | 2
  }
  if self.headers {
    flags = flags | 4
  }
  if head {
    flags = flags | 8
  }
  if trailers {
    flags = flags | 32
  }
  flags
}

///|
extern "js" fn register(
  valid : (Int32, Double) -> Bool,
  pack : (FixedArray[Byte], Int32, Int32, Double) -> Unit,
  unpack : (Bytes, (Int32, Double) -> Unit) -> Unit,
  field_error : (String, String, String, Bool) -> String,
  request_kind : (String, Bool, Bool, Bool, Bool) -> String,
  default_end : (String) -> Bool,
  body_allowed : (String, Int32) -> Bool,
  file_length : (Double, Double, Double) -> Double,
  flow : () -> Flow,
  step : (Flow, String) -> Bool,
  consume : (Flow, Int32, Bool) -> Int32,
  diagnostic_flags : (Flow, Bool, Bool) -> Int32,
) -> Unit =
  #| (valid, pack, unpack, fieldError, requestKind, defaultEnd, bodyAllowed, fileLength, flow, step, consume, diagnosticFlags) => {
  #|   globalThis.__nodeMbt.http2Codec = {
  #|     valid, pack, unpack, fieldError, requestKind, defaultEnd, bodyAllowed, fileLength, flow, step, consume, diagnosticFlags
  #|   };
  #| }

///|
pub fn install() -> Unit {
  register(
    valid_setting,
    pack,
    unpack,
    field_error,
    request_kind,
    default_end_stream,
    payload_allowed,
    file_length,
    Flow::new,
    Flow::step,
    Flow::consume,
    Flow::diagnostic_flags,
  )
  register_origins(
    Origins::new,
    Origins::merge,
    Origins::snapshot,
    Origins::forget,
  )
}
