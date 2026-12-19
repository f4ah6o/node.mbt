///|
/// Fetch uppercases only the six conventional methods. Other method tokens
/// are case-sensitive and must not be silently rewritten.
fn request_method(value : String) -> String {
  if !http_token(value) {
    return ""
  }
  match value.to_upper() {
    "CONNECT" | "TRACE" | "TRACK" => ""
    "DELETE" | "GET" | "HEAD" | "OPTIONS" | "POST" | "PUT" as m => m
    _ => value
  }
}

///|
fn redirect_method(status : Int32, verb : String) -> String {
  match status {
    301 | 302 => if verb == "POST" { "GET" } else { verb }
    303 => if verb == "HEAD" { "HEAD" } else { "GET" }
    307 | 308 => verb
    _ => ""
  }
}

///|
fn allow_body(status : Int32, verb : String) -> Bool {
  status >= 200 &&
  status != 204 &&
  status != 205 &&
  status != 304 &&
  verb != "HEAD"
}

///|
fn valid_reason(reason : String) -> Bool {
  for c in reason {
    if c != '\t' && (c < ' ' || c == '\u007f' || c > '\u00ff') {
      return false
    }
  }
  true
}

///|
fn redirect_drop(name : String, cross_origin : Bool, drop_body : Bool) -> Bool {
  match name {
    "host" => true
    "authorization" | "proxy-authorization" | "cookie" | "cookie2" =>
      cross_origin
    "content-encoding"
    | "content-language"
    | "content-type"
    | "content-location"
    | "content-length"
    | "transfer-encoding" => drop_body
    _ => false
  }
}

///|
extern "js" fn bind(
  request_method : (String) -> String,
  redirect : (Int32, String) -> String,
  drop : (String, Bool, Bool) -> Bool,
  body : (Int32, String) -> Bool,
  reason : (String) -> Bool,
  valid_option : (String, String) -> Bool,
  request_error : (String, String, String, Bool, Bool, Bool, Bool) -> String,
  mime : (String, Bool) -> String,
  allowed_port : (Int32) -> Bool,
  integrity : (String, (String) -> Unit) -> String,
) -> Unit =
  #| (method, redirect, drop, body, reason, validOption, requestError, mime, allowedPort, integrity) => {
  #|   globalThis.__nodeMbt.webCore = { method, redirect, drop, body, reason, validOption, requestError, mime, allowedPort, integrity };
  #| }

///|
pub fn install() -> Unit {
  bind(
    request_method, redirect_method, redirect_drop, allow_body, valid_reason, valid_option,
    request_error, mime, allowed_port, integrity,
  )
  install_headers()
  install_forms()
  install_socket()
  install_event_stream()
  install_timing()
  install_histogram()
  install_storage()
}

///|
fn valid_option(key : String, value : String) -> Bool {
  match key {
    "mode" => value is ("cors" | "same-origin" | "no-cors")
    "credentials" => value is ("omit" | "same-origin" | "include")
    "cache" =>
      value
      is ("default"
      | "no-store"
      | "reload"
      | "no-cache"
      | "force-cache"
      | "only-if-cached")
    "redirect" => value is ("follow" | "error" | "manual")
    "duplex" => value == "half"
    "referrerPolicy" =>
      value
      is (""
      | "no-referrer"
      | "no-referrer-when-downgrade"
      | "origin"
      | "origin-when-cross-origin"
      | "same-origin"
      | "strict-origin"
      | "strict-origin-when-cross-origin"
      | "unsafe-url")
    _ => false
  }
}

///|
fn request_error(
  verb : String,
  mode : String,
  cache : String,
  has_body : Bool,
  streaming : Bool,
  duplex : Bool,
  keepalive : Bool,
) -> String {
  if verb.is_empty() {
    "Invalid or forbidden HTTP method"
  } else if mode == "no-cors" && !(verb is ("GET" | "HEAD" | "POST")) {
    "Invalid no-cors method"
  } else if cache == "only-if-cached" && mode != "same-origin" {
    "only-if-cached requires same-origin mode"
  } else if has_body && verb is ("GET" | "HEAD") {
    "Request with GET/HEAD method cannot have body."
  } else if streaming && keepalive {
    "keepalive"
  } else if streaming && !duplex {
    "RequestInit: duplex option is required when sending a body."
  } else if streaming && mode == "no-cors" {
    "Invalid no-cors body"
  } else {
    ""
  }
}

///|
fn mime(raw : String, data_url : Bool) -> String {
  let value = raw.trim().to_owned()
  let fallback = if data_url { "text/plain;charset=US-ASCII" } else { "" }
  if value.is_empty() {
    return fallback
  }
  let essence = match value.split_once(";") {
    None => value
    Some((name, _)) =>
      if name.is_empty() && data_url {
        "text/plain"
      } else {
        name.trim().to_owned()
      }
  }
  guard essence.split_once("/") is Some((prefix, suffix)) &&
    http_token(prefix.to_owned()) &&
    http_token(suffix.to_owned()) else {
    return fallback
  }
  let result = StringBuilder()
  result.write_string(essence.to_lower())
  for name, data in parameters(value) {
    if data.any(c => c != '\t' && (c < ' ' || c == '\u007f' || c > '\u00ff')) {
      continue
    }
    result.write_string(";\{name}=")
    if http_token(data) {
      result.write_string(data)
    } else {
      result.write_char('"')
      for c in data {
        if c == '"' || c == '\\' {
          result.write_char('\\')
        }
        result.write_char(c)
      }
      result.write_char('"')
    }
  }
  result.to_string()
}

///|
/// Reject ports on Fetch's bad-port list before opening a transport.
fn allowed_port(port : Int32) -> Bool {
  match port {
    0
    | 1
    | 7
    | 9
    | 11
    | 13
    | 15
    | 17
    | 19
    | 20
    | 21
    | 22
    | 23
    | 25
    | 37
    | 42
    | 43
    | 53
    | 69
    | 77
    | 79
    | 87
    | 95
    | 101
    | 102
    | 103
    | 104
    | 109
    | 110
    | 111
    | 113
    | 115
    | 117
    | 119
    | 123
    | 135
    | 137
    | 139
    | 143
    | 161
    | 179
    | 389
    | 427
    | 465
    | 512
    | 513
    | 514
    | 515
    | 526
    | 530
    | 531
    | 532
    | 540
    | 548
    | 554
    | 556
    | 563
    | 587
    | 601
    | 636
    | 989
    | 990
    | 993
    | 995
    | 1719
    | 1720
    | 1723
    | 2049
    | 3659
    | 4045
    | 4190
    | 5060
    | 5061
    | 6000
    | 6566
    | 6665..<=6669
    | 6679
    | 6697
    | 10080 => false
    _ => true
  }
}
