///|
priv enum Phase {
  Idle
  Reserved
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
    (Reserved, "reserved") => return true
    (Idle | Reserved | Closed, "start") => {
      s.phase = Opening
      s.reading = false
      s.eof = false
    }
    (Idle | Opening, "connected") => s.phase = Open
    (Open, "read") if !s.reading && !s.eof => s.reading = true
    (Open, "data") if s.reading => s.reading = false
    (Open, "eof") if !s.eof => {
      s.eof = true
      s.reading = false
    }
    (Idle | Reserved | Opening | Open, "destroy") => s.phase = Closing
    (Closing, "close") => s.phase = Closed
    (Closed, "initialize") => s.phase = Idle
    (Opening, "connecting") | (Open, "open") => return true
    (Idle | Opening | Closing | Closed, "pending") => return true
    _ => return false
  }
  true
}

///|
fn ready_state(s : Socket, readable : Bool, writable : Bool) -> String {
  match (s.phase, readable, writable) {
    (Opening, _, _) => "opening"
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
/// Node accepts milliseconds, while the kernel uses whole seconds.
fn tcp_seconds(milliseconds : Double) -> Int32 {
  if milliseconds > 0.0 && milliseconds < 2147483648000.0 {
    (milliseconds / 1000.0).to_int()
  } else {
    0
  }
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
