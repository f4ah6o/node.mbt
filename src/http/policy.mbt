///|
/// Public predicate for the Fetch-style header value grammar. The HTTP/1 wire
/// parser and writer still use the stricter field-value predicate.
fn fetch_value(text : String) -> Bool {
  for c in text {
    if c == '\u0000' || c == '\r' || c == '\n' || c > '\u00ff' {
      return false
    }
  }
  true
}

///|
fn dispatch_request(
  version : String,
  require_host : Bool,
  has_host : Bool,
  has_expectation : Bool,
  expectation : String,
  count : Int32,
  max_requests : Int32,
) -> String {
  if require_host && version == "1.1" && !has_host {
    "badRequest"
  } else if version == "1.1" && max_requests > 0 && count > max_requests {
    "dropRequest"
  } else if version == "1.1" && has_expectation {
    if has_token(expectation, "100-continue") {
      "checkContinue"
    } else {
      "checkExpectation"
    }
  } else {
    "request"
  }
}

///|
fn body_by_default(verb : String) -> Bool {
  match verb {
    "GET" | "HEAD" | "DELETE" | "OPTIONS" | "TRACE" | "CONNECT" => false
    _ => true
  }
}

///|
/// An idle keep-alive connection has no active request. Until a request's
/// headers arrive, both the header budget and the total request budget apply.
fn request_expired(
  elapsed : Double,
  got_headers : Bool,
  headers_timeout : Double,
  request_timeout : Double,
) -> Bool {
  (headers_timeout > 0 && !got_headers && elapsed >= headers_timeout) ||
  (request_timeout > 0 && elapsed >= request_timeout)
}

///|
fn valid_target(target : String) -> Bool {
  for c in target {
    if c < '!' || c > '\u00ff' {
      return false
    }
  }
  true
}

///|
/// A request can target an IP transport while selecting a virtual host via
/// its Host field. Keep a bracketed IPv6 address intact when removing a port.
fn authority_host(host : String, header : String) -> String {
  if header.is_empty() {
    return host
  }
  if header.has_prefix("[") {
    if header.split_once("]") is Some((address, _)) {
      return address[1:].to_owned()
    }
    return header
  }
  match header.split_once(":") {
    Some((name, _)) => name.to_owned()
    None => header
  }
}

///|
/// The HTTP authority carries a non-default port and encloses an IPv6
/// literal in brackets. A CONNECT Host instead names the tunnel target.
fn client_authority(host : String, port : String) -> String {
  let address = if !host.has_prefix("[") &&
    host.split_once(":") is Some((_, tail)) &&
    tail.contains(":") {
    "[" + host + "]"
  } else {
    host
  }
  if port.is_empty() {
    address
  } else {
    address + ":" + port
  }
}

///|
fn client_host(
  authority : String,
  verb : String,
  path : String,
  enabled : Bool,
) -> String {
  if !enabled {
    ""
  } else if verb == "CONNECT" && !path.is_empty() {
    path
  } else {
    authority
  }
}

///|
/// ClientRequest owns failures up to the first final response. An incomplete
/// response then owns the read error, unless the caller supplied a separate
/// reason for cancelling the request. abort() before attachment is silent.
fn client_close(
  attached : Bool,
  aborted : Bool,
  received : Bool,
  reason : Bool,
) -> String {
  if reason {
    "report"
  } else if !received && (attached || !aborted) {
    "hangup"
  } else {
    "close"
  }
}

///|
/// A queued request already owns the next turn on a compatible connection.
/// The keepAlive option only decides whether an unused socket may stay idle.
fn release_action(
  usable : Bool,
  queued : Bool,
  keep_alive : Bool,
  sockets : Double,
  idle : Double,
  total : Double,
  max_sockets : Double,
  max_idle : Double,
  max_total : Double,
) -> String {
  if !usable {
    "close"
  } else if queued {
    "handoff"
  } else if !keep_alive ||
    idle >= max_idle ||
    sockets + idle > max_sockets ||
    total > max_total {
    "close"
  } else {
    "idle"
  }
}

///|
/// Server keep-alive hints are seconds. A nonpositive remaining useful
/// lifetime means that this socket should not be returned to the idle list.
fn idle_timeout(configured : Double, hint : String, margin : Double) -> Double {
  guard hint.has_prefix("timeout=") else { return configured }
  // Only the initial decimal run is the timeout. Options or punctuation
  // after it are ignored. Keep milliseconds and fractional margins as doubles.
  let mut end = 8
  let mut seconds = 0.0
  while end < hint.length() {
    let digit = hint[end].to_int() - 48
    if digit < 0 || digit > 9 {
      break
    }
    seconds = seconds * 10 + digit.to_double()
    end += 1
  }
  guard end > 8 else { return configured }
  let remaining = seconds * 1000 - margin
  if remaining <= 0 {
    -1
  } else {
    configured.min(remaining)
  }
}

///|
fn connection_header(
  keep : Bool,
  timeout_ms : Int32,
  max_requests : Int32,
  include_timeout : Bool,
) -> String {
  if !keep {
    return "Connection: close\r\n"
  }
  let out = "Connection: keep-alive\r\n"
  if !include_timeout || timeout_ms <= 0 {
    return out
  }
  let seconds = timeout_ms / 1000
  let max = if max_requests > 0 { ", max=\{max_requests}" } else { "" }
  out + "Keep-Alive: timeout=\{seconds}\{max}\r\n"
}

///|
/// WebSocket framing (RFC 6455 section 5.3). A view can overlap its source and
/// its four mask bytes, so snapshot the mask and write in memmove order.
fn websocket_mask(
  source : Bytes,
  mask : Bytes,
  target : FixedArray[Byte],
  offset : Int32,
  len : Int32,
  backwards : Bool,
) -> Unit {
  let key : FixedArray[Byte] = [mask[0], mask[1], mask[2], mask[3]]
  for step in 0..<len {
    let index = if backwards { len - 1 - step } else { step }
    target[offset + index] = source[index] ^ key[index & 3]
  }
}

///|
extern "js" fn install_policy(
  dispatch : (String, Bool, Bool, Bool, String, Int32, Int32) -> String,
  body_default : (String) -> Bool,
  connection : (Bool, Int32, Int32, Bool) -> String,
  fetch_value : (String) -> Bool,
  mask : (Bytes, Bytes, FixedArray[Byte], Int32, Int32, Bool) -> Unit,
  release_action : (
    Bool,
    Bool,
    Bool,
    Double,
    Double,
    Double,
    Double,
    Double,
    Double,
  ) -> String,
  idle_timeout : (Double, String, Double) -> Double,
  expired : (Double, Bool, Double, Double) -> Bool,
  valid_target : (String) -> Bool,
  authority : (String, String) -> String,
  client_authority : (String, String) -> String,
  client_host : (String, String, String, Bool) -> String,
  client_close : (Bool, Bool, Bool, Bool) -> String,
) -> Unit =
  #| (dispatch, bodyDefault, connection, fetchValue, mask, releaseAction, idleTimeout, expired, validTarget, authority, clientAuthority, clientHost, clientClose) => {
  #|   Object.assign(globalThis.__nodeMbt.httpCodec, {
  #|     dispatch, bodyDefault, connection, fetchValue, mask, releaseAction, idleTimeout, expired, validTarget, authority, clientAuthority, clientHost, clientClose
  #|   });
  #| }
