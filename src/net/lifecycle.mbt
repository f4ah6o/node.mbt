///|
priv enum Phase {
  Idle
  Reserved
  Preparing(Bool)
  Connecting(Bool)
  ConnectFailed
  Opening
  Open
  Closing
  Closed
}

///|
priv struct Socket {
  mut phase : Phase
  mut reading : Bool
  mut eof : Bool
}

///|
fn new_socket() -> Socket {
  { phase: Idle, reading: false, eof: false, }
}

///|
/// Only one native read can be outstanding. The adapter requests another on
/// demand, so pressure from the stream consumer reaches libuv.
fn socket_step(s : Socket, op : String) -> Bool {
  match (s.phase, op) {
    (Idle, "reserve") => s.phase = Reserved
    (Reserved | Preparing(true), "reserved") => return true
    // connect() makes the socket appear connecting before validating the
    // endpoint. A synchronous options error leaves it available for retry,
    // without consuming a reserved address or submitting another request.
    (Idle | Closed, "prepare") => s.phase = Preparing(false)
    (Reserved, "prepare") => s.phase = Preparing(true)
    (Preparing(_), "prepare") => return true
    (Idle | Reserved | Preparing(_) | Closed, "start") => {
      let reserved = s.phase is Reserved || s.phase is Preparing(true)
      s.phase = Connecting(reserved)
      s.reading = false
      s.eof = false
    }
    // A resolver may reject its arguments before accepting the request.
    // The same unconnected handle can then be used for another attempt.
    (Connecting(reserved), "retry") => s.phase = Preparing(reserved)
    // For a single address the request is complete while the failure
    // listener runs. The handle still exists until the following destroy.
    (Connecting(_), "failed") => s.phase = ConnectFailed
    (Idle | Connecting(_), "connected") => s.phase = Open
    (Open, "read") if !s.reading && !s.eof => s.reading = true
    (Open, "data") if s.reading => s.reading = false
    (Open, "eof") if !s.eof => {
      s.eof = true
      s.reading = false
    }
    (
      Idle
      | Reserved
      | Preparing(_)
      | Connecting(_)
      | ConnectFailed
      | Open,
      "destroy",
    ) => s.phase = Closing
    (Closing, "close") => s.phase = Closed
    (Closed, "initialize") => s.phase = Idle
    (Preparing(_) | Connecting(_), "connecting") | (Open, "open") => return true
    (Idle | Preparing(_) | Connecting(_) | Closing | Closed, "pending") =>
      return true
    _ => return false
  }
  true
}

///|
fn ready_state(s : Socket, readable : Bool, writable : Bool) -> String {
  match (s.phase, readable, writable) {
    (Preparing(_) | Connecting(_), _, _) => "opening"
    (Closing | Closed, _, _) => "closed"
    (_, true, true) => "open"
    (_, true, false) => "readOnly"
    (_, false, true) => "writeOnly"
    _ => "closed"
  }
}

///|
fn valid_traffic_class(value : Double) -> Bool {
  value >= 0.0 && value <= 255.0 && value.to_int().to_double() == value
}

///|
/// Socket.setKeepAlive converts milliseconds to signed 32-bit seconds,
/// truncating towards zero before wrapping the result.
fn tcp_seconds(milliseconds : Double) -> Int32 {
  guard milliseconds.is_finite() else { return 0 }
  let seconds = milliseconds / 1000.0
  if seconds >= -2147483648.0 && seconds < 2147483648.0 {
    return seconds.to_int()
  }
  (seconds % 4294967296.0).to_int64().to_int()
}

///|
priv struct Server {
  mut phase : Phase
  mut clients : Int32
  mut bound : Bool
  mut generation : Int32
}

///|
fn new_server() -> Server {
  { phase: Idle, clients: 0, bound: false, generation: 0, }
}

///|
/// DNS lookup and cluster registration can finish after close or a second
/// listen. Only the current attempt may install a listening handle. Accepted
/// sockets survive a restart and continue to count towards the final drain.
fn listener_id(s : Server) -> Int32 {
  s.generation
}

///|
fn server_step(s : Server, op : String) -> Bool {
  match (s.phase, op) {
    (_, "start") if !s.bound => {
      s.generation += 1
      s.phase = Opening
    }
    (Opening, "listen") => {
      s.phase = Open
      s.bound = true
    }
    (Opening, "failed") => s.phase = Closed
    (Open, "accept") => s.clients += 1
    (_, "disconnect") if s.clients > 0 => s.clients -= 1
    (Opening | Open, "close") => {
      s.generation += 1
      s.phase = Closing
    }
    (Closing, "unbind") => s.bound = false
    (Closing, "drained") if s.clients == 0 && !s.bound => s.phase = Closed
    (Open, "listening") | (Opening, "opening") => return true
    _ => return false
  }
  true
}

///|
fn count_clients(s : Server) -> Int32 {
  s.clients
}
