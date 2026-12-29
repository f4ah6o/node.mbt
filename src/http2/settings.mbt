///|
/// RFC 9113 settings are six-byte pairs. The JS API also accepts maxHeaderSize
/// as an alias for maxHeaderListSize.
fn valid_setting(id : Int32, value : Double) -> Bool {
  guard id >= 0 &&
    id <= 65535 &&
    value >= 0.0 &&
    value <= 4294967295.0 &&
    value == value.trunc() else {
    return false
  }
  match id {
    2 | 8 => value <= 1.0
    4 => value <= 2147483647.0
    5 => value >= 16384.0 && value <= 16777215.0
    _ => true
  }
}

///|
fn pack(
  target : FixedArray[Byte],
  start : Int32,
  id : Int32,
  number : Double,
) -> Unit {
  let value = number.to_uint()
  target[start] = (id >> 8).to_byte()
  target[start + 1] = id.to_byte()
  for i in 0..<4 {
    target[start + 2 + i] = (value >> (24 - 8 * i)).to_byte()
  }
}

///|
fn unpack(input : Bytes, record : (Int32, Double) -> Unit) -> Unit {
  for i = 0; i + 6 <= input.length(); i = i + 6 {
    let id = (input[i].to_int() << 8) | input[i + 1].to_int()
    let mut value = 0U
    for n in (i + 2)..<(i + 6) {
      value = (value << 8) | input[n].to_uint()
    }
    record(id, value.to_double())
  }
}

///|
/// Negotiated values differ from the defaults returned by getDefaultSettings.
/// Keep protocol state separate from each application-visible snapshot.
priv struct SessionSettings {
  entries : Map[Int32, Double]
  mut awaiting_peer : Bool
}

///|
fn SessionSettings::new(peer : Bool, concurrent : Double) -> SessionSettings {
  let max = 4294967295.0
  let entries : Map[Int32, Double] = Map([
    (1, 4096.0),
    (2, 1.0),
    (4, 65535.0),
    (5, 16384.0),
    (3, if peer { concurrent } else { max }),
    (6, max),
    (8, 0.0),
  ])
  { entries, awaiting_peer: peer, }
}

///|
/// The provisional concurrency limit expires at the first SETTINGS frame,
/// even if that frame contains no explicit stream limit.
fn SessionSettings::begin_frame(self : SessionSettings) -> Unit {
  if self.awaiting_peer {
    self.entries[3] = 4294967295.0
    self.awaiting_peer = false
  }
}

///|
fn SessionSettings::store(
  self : SessionSettings,
  id : Int32,
  value : Double,
) -> Unit {
  self.entries[id] = value
}

///|
fn SessionSettings::snapshot(
  self : SessionSettings,
  emit : (Int32, Double) -> Unit,
) -> Unit {
  for key, value in self.entries {
    emit(key, value)
  }
}

///|
extern "js" fn register_settings(
  create : (Bool, Double) -> SessionSettings,
  begin : (SessionSettings) -> Unit,
  store : (SessionSettings, Int32, Double) -> Unit,
  snapshot : (SessionSettings, (Int32, Double) -> Unit) -> Unit,
) -> Unit =
  #| (newSettings, beginSettings, storeSetting, readSettings) => {
  #|   Object.assign(globalThis.__nodeMbt.http2Codec, {
  #|     newSettings, beginSettings, storeSetting, readSettings
  #|   });
  #| }

///|
/// Outgoing single-value fields reject duplicates. For incoming fields, the
/// first occurrence wins. Cookie separators and Set-Cookie arrays remain
/// distinct when the application reads the merged header object.
fn field_mode(name : String) -> String {
  match name {
    ":status" => "status"
    "set-cookie" => "array"
    "cookie" => "; "
    "access-control-allow-credentials"
    | "access-control-max-age"
    | "access-control-request-method"
    | "age"
    | "authorization"
    | "content-language"
    | "content-length"
    | "content-location"
    | "content-md5"
    | "content-range"
    | "content-type"
    | "date"
    | "dnt"
    | "etag"
    | "expires"
    | "from"
    | "host"
    | "if-match"
    | "if-modified-since"
    | "if-none-match"
    | "if-range"
    | "if-unmodified-since"
    | "last-modified"
    | "location"
    | "max-forwards"
    | "proxy-authorization"
    | "range"
    | "referer"
    | "retry-after"
    | "tk"
    | "upgrade-insecure-requests"
    | "user-agent"
    | "x-content-type-options" => "first"
    _ if name.has_prefix(":") => "first"
    _ => ", "
  }
}

///|
fn field_error(
  kind : String,
  name : String,
  value : String,
  repeated : Bool,
) -> String {
  let pseudo = name.has_prefix(":")
  if pseudo {
    let valid = match (kind, name) {
      ("response", ":status") => true
      (
        "request",
        ":method"
        | ":path"
        | ":authority"
        | ":scheme"
        | ":protocol"
        | ":status",
      ) => true
      _ => false
    }
    if !valid {
      return "ERR_HTTP2_INVALID_PSEUDOHEADER"
    }
  }
  match name {
    "connection"
    | "upgrade"
    | "http2-settings"
    | "keep-alive"
    | "proxy-connection"
    | "transfer-encoding" => return "ERR_HTTP2_INVALID_CONNECTION_HEADERS"
    "te" if value.to_lower() != "trailers" =>
      return "ERR_HTTP2_INVALID_CONNECTION_HEADERS"
    _ => ()
  }
  if repeated && (pseudo || field_mode(name) == "first") {
    return "ERR_HTTP2_HEADER_SINGLE_VALUE"
  }
  ""
}

///|
fn default_end_stream(verb : String) -> Bool {
  verb == "GET" || verb == "HEAD" || verb == "DELETE"
}

///|
/// Classic CONNECT establishes a tunnel at the supplied authority. Extended
/// CONNECT uses the request target fields as an ordinary request does.
fn request_kind(
  verb : String,
  extended : Bool,
  authority : Bool,
  scheme : Bool,
  path : Bool,
) -> String {
  if verb != "CONNECT" || extended {
    "request"
  } else if !authority {
    "ERR_HTTP2_CONNECT_AUTHORITY"
  } else if scheme {
    "ERR_HTTP2_CONNECT_SCHEME"
  } else if path {
    "ERR_HTTP2_CONNECT_PATH"
  } else {
    "tunnel"
  }
}

///|
fn payload_allowed(verb : String, status : Int32) -> Bool {
  verb != "HEAD" && status != 204 && status != 205 && status != 304
}

///|
/// Clamp the requested interval to the file observed by fstat. A negative
/// length here means an unspecified end, not a seek relative to EOF.
fn file_length(size : Double, offset : Double, length : Double) -> Double {
  if offset >= size {
    0.0
  } else if length < 0.0 || length > size - offset {
    size - offset
  } else {
    length
  }
}
