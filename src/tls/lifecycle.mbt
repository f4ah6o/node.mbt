///|
/// OpenSSL performs verification. Publishing a secure connection or forwarding
/// application bytes also requires this per-connection lifecycle check.
priv enum Phase {
  Idle
  Handshaking
  Established
  Destroyed
}

///|
priv struct Session {
  server : Bool
  needs_identity : Bool
  mut phase : Phase
  mut sent_close : Bool
  mut peer_closed : Bool
}

///|
fn create(server : Bool, request_cert : Bool) -> Session {
  {
    server,
    needs_identity: !server || request_cert,
    phase: Idle,
    sent_close: false,
    peer_closed: false,
  }
}

///|
fn negotiate(s : Session, authorized : Bool) -> String {
  guard s.phase is Handshaking else { return "" }
  if s.needs_identity && !authorized {
    return "reject"
  }
  s.phase = Established
  if s.server {
    "secureConnection"
  } else {
    "secureConnect"
  }
}

///|
fn advance(s : Session, event : String) -> Bool {
  match (s.phase, event) {
    (Idle, "start") => s.phase = Handshaking
    (Idle | Handshaking, "pending") => return true
    (Established, "secure") => return true
    (Established, "send") if !s.sent_close => return true
    (Established, "receive") if !s.peer_closed => return true
    (Established, "finish") if !s.sent_close => s.sent_close = true
    (Established, "peerClose") if !s.peer_closed => s.peer_closed = true
    (Established, "ended") => return s.peer_closed
    (Idle | Handshaking | Established, "destroy") => s.phase = Destroyed
    _ => return false
  }
  true
}

///|
fn version(name : String) -> Int32 {
  match name {
    "TLSv1.2" => 0x0303
    "TLSv1.3" => 0x0304
    _ => -1
  }
}

///|
extern "js" fn expose(
  session : (Bool, Bool) -> Session,
  step : (Session, String) -> Bool,
  ready : (Session, Bool) -> String,
  version : (String) -> Int32,
) -> Unit =
  #| (session, step, ready, version) => {
  #|   globalThis.__nodeMbt.tls = { session, step, ready, version }
  #| }

///|
pub fn install() -> Unit {
  expose(create, advance, negotiate, version)
}
