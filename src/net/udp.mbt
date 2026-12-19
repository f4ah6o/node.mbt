///|
priv struct Datagram {
  mut phase : Phase
  mut connected : Bool
}

///|
fn datagram() -> Datagram {
  { phase: Idle, connected: false, }
}

///|
fn udp_step(s : Datagram, op : String) -> Bool {
  match (s.phase, op) {
    (Idle, "bind") => s.phase = Opening
    (Opening, "bound") => s.phase = Open
    (Opening, "failed") => s.phase = Idle
    (Open, "connect") if !s.connected => s.connected = true
    (Open, "disconnect") if s.connected => s.connected = false
    (Idle | Opening | Open, "close") => s.phase = Closing
    (Closing, "closed") => s.phase = Closed
    (Open, "connected") => return s.connected
    (Open, "open") | (Idle, "idle") | (Opening, "binding") => return true
    (Closing | Closed, "stopped") => return true
    _ => return false
  }
  true
}

///|
extern "js" fn publish_udp(
  create : () -> Datagram,
  step : (Datagram, String) -> Bool,
) -> Unit =
  #| (create, step) => { globalThis.__nodeMbt.net.udp = { create, step } }

///|
fn install_udp() -> Unit {
  publish_udp(datagram, udp_step)
}
