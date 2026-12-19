///|
/// OpenSSL performs verification. Publishing a secure connection or forwarding
/// application bytes also requires this per-connection lifecycle check.
priv enum Phase {
  Idle
  Handshaking
  Selecting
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
    (Handshaking, "choose") if s.server => s.phase = Selecting
    (Selecting, "selected") => s.phase = Handshaking
    (Selecting, "selecting") => return true
    (Idle | Handshaking | Selecting, "pending") => return true
    (Established, "secure") => return true
    (Established, "send") if !s.sent_close => return true
    (Established, "receive") if !s.peer_closed => return true
    (Established, "finish") if !s.sent_close => s.sent_close = true
    (Established, "peerClose") if !s.peer_closed => s.peer_closed = true
    (Established, "ended") => return s.peer_closed
    (Idle | Handshaking | Selecting | Established, "destroy") =>
      s.phase = Destroyed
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
/// ALPN wire input is a sequence of nonempty byte strings. An empty
/// sequence is the separate case of a connection not offering ALPN.
fn valid_protocols(data : Bytes) -> Bool {
  let mut i = 0
  while i < data.length() {
    let width = data[i].to_int()
    if width == 0 || width > data.length() - i - 1 {
      return false
    }
    i += width + 1
  }
  true
}

///|
/// Server context wildcards match exactly one DNS label.
fn match_context(pattern : String, name : String) -> Bool {
  let pattern = pattern.to_lower()
  let name = name.to_lower()
  if !pattern.has_prefix("*.") {
    return pattern == name
  }
  guard name.length() >= pattern.length() else { return false }
  let split = name.length() - pattern.length() + 1
  name[split:] == pattern[1:] && !name[:split].contains(".")
}

///|
/// A fully qualified name may include the terminal DNS root label.
fn peer_name(host : String) -> String {
  if host.length() > 1 && host.has_suffix(".") {
    host[:host.length() - 1].to_owned()
  } else {
    host
  }
}

///|
extern "js" fn expose(
  session : (Bool, Bool) -> Session,
  step : (Session, String) -> Bool,
  ready : (Session, Bool) -> String,
  version : (String) -> Int32,
  protocols : (Bytes) -> Bool,
  matches : (String, String) -> Bool,
  identity : (String) -> String,
) -> Unit =
  #| (session, step, ready, version, protocols, matches, identity) => {
  #|   globalThis.__nodeMbt.tls = { session, step, ready, version, protocols, matches, identity }
  #| }

///|
pub fn install() -> Unit {
  expose(
    create, advance, negotiate, version, valid_protocols, match_context, peer_name,
  )
}
