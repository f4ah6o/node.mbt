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
  expectation : String,
  count : Int32,
  max_requests : Int32,
) -> String {
  if require_host && version == "1.1" && !has_host {
    "badRequest"
  } else if max_requests > 0 && count > max_requests {
    "dropRequest"
  } else if version == "1.1" && !expectation.is_empty() {
    if expectation.to_lower() == "100-continue" {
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
  dispatch : (String, Bool, Bool, String, Int32, Int32) -> String,
  body_default : (String) -> Bool,
  connection : (Bool, Int32, Int32, Bool) -> String,
  fetch_value : (String) -> Bool,
  mask : (Bytes, Bytes, FixedArray[Byte], Int32, Int32, Bool) -> Unit,
) -> Unit =
  #| (dispatch, bodyDefault, connection, fetchValue, mask) => {
  #|   Object.assign(globalThis.__nodeMbt.httpCodec, {
  #|     dispatch, bodyDefault, connection, fetchValue, mask
  #|   });
  #| }
