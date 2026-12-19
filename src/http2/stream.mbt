///|
/// Application-side lifecycle complements the transport's stream state. A
/// peer's END_STREAM does not close the local write side, and vice versa.
priv struct Flow {
  mut local_end : Bool
  mut remote_end : Bool
  mut headers : Bool
  mut received : Bool
  mut did_read : Bool
  mut closed : Bool
  mut credit : Int32
  mut writing : Double
}

///|
fn Flow::new() -> Flow {
  {
    local_end: false,
    remote_end: false,
    headers: false,
    received: false,
    did_read: false,
    closed: false,
    credit: 0,
    writing: 0.0,
  }
}

///|
/// Writable submits only one _write or _writev batch at a time. It tracks
/// string lengths as code units while the active upload counts encoded bytes.
fn Flow::track_write(self : Flow, bytes : Double) -> Unit {
  self.writing = bytes
}

///|
fn Flow::buffer_size(self : Flow, writable_length : Double) -> Double {
  self.writing + writable_length
}

///|
fn Flow::step(self : Flow, event : String) -> Bool {
  match event {
    "closed" => self.closed
    "sent" => self.headers
    "localEnd" => self.local_end
    "remoteEnd" => self.remote_end
    "received" => self.received
    "didRead" => self.did_read
    "unreadUpload" =>
      self.headers &&
      self.local_end &&
      !self.did_read &&
      !self.remote_end &&
      !self.closed
    "read" => {
      self.did_read = true
      true
    }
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
/// On an orderly secure client close, let the server finish its GOAWAY and
/// TLS shutdown before half-closing TCP. A peer need not reply to GOAWAY,
/// so after a bounded grace period the client initiates normal TLS shutdown.
/// The TLS layer still verifies close_notify in either order.
fn shutdown_action(
  writing : Bool,
  graceful : Bool,
  secure_client : Bool,
  peer_done : Bool,
  elapsed : Bool,
) -> String {
  if writing {
    "flush"
  } else if graceful && secure_client && !peer_done && !elapsed {
    "awaitPeer"
  } else {
    "end"
  }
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
  field_mode : (String) -> String,
  request_kind : (String, Bool, Bool, Bool, Bool) -> String,
  default_end : (String) -> Bool,
  body_allowed : (String, Int32) -> Bool,
  file_length : (Double, Double, Double) -> Double,
  flow : () -> Flow,
  step : (Flow, String) -> Bool,
  track_write : (Flow, Double) -> Unit,
  buffer_size : (Flow, Double) -> Double,
  consume : (Flow, Int32, Bool) -> Int32,
  diagnostic_flags : (Flow, Bool, Bool) -> Int32,
  shutdown : (Bool, Bool, Bool, Bool, Bool) -> String,
) -> Unit =
  #| (valid, pack, unpack, fieldError, fieldMode, requestKind, defaultEnd, bodyAllowed, fileLength, flow, step, trackWrite, bufferSize, consume, diagnosticFlags, shutdown) => {
  #|   globalThis.__nodeMbt.http2Codec = {
  #|     valid, pack, unpack, fieldError, fieldMode, requestKind, defaultEnd, bodyAllowed, fileLength, flow, step, trackWrite, bufferSize, consume, diagnosticFlags, shutdown
  #|   };
  #| }

///|
pub fn install() -> Unit {
  register(
    valid_setting,
    pack,
    unpack,
    field_error,
    field_mode,
    request_kind,
    default_end_stream,
    payload_allowed,
    file_length,
    Flow::new,
    Flow::step,
    Flow::track_write,
    Flow::buffer_size,
    Flow::consume,
    Flow::diagnostic_flags,
    shutdown_action,
  )
  register_metrics(
    SessionMetrics::new,
    SessionMetrics::begin,
    StreamMetrics::record,
    StreamMetrics::finish,
    SessionMetrics::summary,
  )
  register_inbound(
    InboundBudget::new,
    InboundBudget::open_stream,
    InboundQueue::update,
    InboundQueue::retain_headers,
    InboundQueue::release,
    InboundBudget::available,
  )
  register_origins(
    Origins::new,
    Origins::merge,
    Origins::snapshot,
    Origins::forget,
  )
  register_settings(
    SessionSettings::new,
    SessionSettings::begin_frame,
    SessionSettings::store,
    SessionSettings::snapshot,
  )
}
