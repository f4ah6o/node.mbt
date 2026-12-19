///|
/// Header names, methods and chunk extension names are ASCII tokens.
fn valid_token(s : String) -> Bool {
  if s.is_empty() {
    return false
  }
  for c in s {
    match c {
      'a'..<='z'
      | 'A'..<='Z'
      | '0'..<='9'
      | '!'
      | '#'
      | '$'
      | '%'
      | '&'
      | '\''
      | '*'
      | '+'
      | '-'
      | '.'
      | '^'
      | '_'
      | '`'
      | '|'
      | '~' => ()
      _ => return false
    }
  }
  true
}

///|
fn valid_value(s : String) -> Bool {
  for c in s {
    if c != '\t' && (c < ' ' || c == '\u007f' || c > '\u00ff') {
      return false
    }
  }
  true
}

///|
/// The Early Hints API accepts one angle-bracketed link per array item.
/// Parameter separators may be followed by whitespace, but the actual
/// parameter name and value form a single contiguous field.
fn valid_link(link : String) -> Bool {
  guard link.has_prefix("<") && valid_value(link) else { return false }
  guard link.split_once(">") is Some((_, params)) else { return false }
  if params.is_empty() {
    return true
  }
  guard params.has_prefix(";") else { return false }
  for part in params[1:].split(";") {
    let mut started = false
    for c in part {
      if c == ' ' || c == '\t' {
        if started {
          return false
        }
      } else {
        started = true
      }
    }
    if !started {
      return false
    }
  }
  true
}

///|
fn has_token(value : String, token : String) -> Bool {
  value
  .split(",")
  .any(fn(part) { part.trim(chars=" \t").to_owned().to_lower() == token })
}

///|
fn single_value(name : String) -> Bool {
  match name {
    "age"
    | "authorization"
    | "content-length"
    | "content-type"
    | "etag"
    | "expires"
    | "from"
    | "host"
    | "if-modified-since"
    | "if-unmodified-since"
    | "last-modified"
    | "location"
    | "max-forwards"
    | "proxy-authorization"
    | "referer"
    | "retry-after"
    | "server"
    | "user-agent" => true
    _ => false
  }
}

///|
/// Used for both parsed fields and the incremental IncomingMessage methods.
fn field_join(name : String, join : Bool) -> String {
  if name == "set-cookie" {
    "array"
  } else if !join && single_value(name) {
    "first"
  } else if name == "cookie" {
    "; "
  } else {
    ", "
  }
}

///|
priv struct Fields {
  raw : Array[String]
  distinct : Map[String, Array[String]]
}

///|
fn Fields::new() -> Fields {
  { raw: [], distinct: Map([]), }
}

///|
fn Fields::add(self : Fields, name : String, value : String) -> Unit {
  self.raw.push(name)
  self.raw.push(value)
  let lower = name.to_lower()
  match self.distinct.get(lower) {
    Some(values) => values.push(value)
    None => self.distinct[lower] = [value]
  }
}

///|
fn Fields::view(self : Fields, join : Bool) -> Json {
  let merged : Map[String, Json] = Map([])
  for name, values in self.distinct {
    merged[name] = match field_join(name, join) {
      "array" => Json(values)
      "first" => Json(values[0])
      sep => Json(values.join(sep))
    }
  }
  {
    "raw": Json(self.raw),
    "distinct": Json(self.distinct),
    "headers": Json(merged),
  }
}

///|
/// The effective framing must take all fields into account, including those beyond
/// maxHeadersCount. That setting limits only what is exposed to the caller.
priv struct Head {
  mut version : String
  mut verb : String
  mut url : String
  mut status : Int32
  mut reason : String
  fields : Fields
  mut content_length : UInt64?
  encodings : Array[String]
  mut close : Bool
  mut keep_alive : Bool
  mut connection_upgrade : Bool
  mut has_upgrade : Bool
}

///|
fn Head::new() -> Head {
  {
    version: "",
    verb: "",
    url: "",
    status: 0,
    reason: "",
    fields: Fields::new(),
    content_length: None,
    encodings: [],
    close: false,
    keep_alive: false,
    connection_upgrade: false,
    has_upgrade: false,
  }
}

///|
/// Decimal content lengths and hexadecimal chunk sizes require unsigned digits
/// only, with overflow checked before multiplication.
fn size_number(s : StringView, base : UInt64) -> UInt64? {
  if s.is_empty() {
    return None
  }
  let mut n = 0UL
  for c in s {
    let digit = (match c {
      '0'..<='9' => c.to_int() - '0'.to_int()
      'a'..<='f' => c.to_int() - 'a'.to_int() + 10
      'A'..<='F' => c.to_int() - 'A'.to_int() + 10
      _ => return None
    }).to_uint64()
    if digit >= base || n > (0xffffffffffffffffUL - digit) / base {
      return None
    }
    n = n * base + digit
  }
  Some(n)
}

///|
priv suberror ParseFailure {
  Failure(String)
}

///|
fn Head::add(
  self : Head,
  line : String,
  max_fields : Int32,
  trailer : Bool,
) -> Unit raise ParseFailure {
  guard line.split_once(":") is Some((name_view, value_view)) else {
    raise Failure("HPE_INVALID_HEADER_TOKEN")
  }
  let name = name_view.to_owned()
  let value = value_view.trim(chars=" \t").to_owned()
  guard valid_token(name) && valid_value(value) else {
    raise Failure("HPE_INVALID_HEADER_TOKEN")
  }
  if !trailer {
    match name.to_lower() {
      "content-length" => {
        if self.content_length is Some(_) || !self.encodings.is_empty() {
          raise Failure("HPE_UNEXPECTED_CONTENT_LENGTH")
        }
        guard size_number(value[:], 10UL) is Some(n) else {
          raise Failure("HPE_INVALID_CONTENT_LENGTH")
        }
        self.content_length = Some(n)
      }
      "transfer-encoding" => {
        if self.content_length is Some(_) {
          raise Failure("HPE_UNEXPECTED_CONTENT_LENGTH")
        }
        for part in value.split(",") {
          let coding = part.trim(chars=" \t").to_owned().to_lower()
          guard !coding.is_empty() && self.encodings.last() != Some("chunked") else {
            raise Failure("HPE_INVALID_TRANSFER_ENCODING")
          }
          self.encodings.push(coding)
        }
      }
      "connection" | "proxy-connection" => {
        self.close = self.close || has_token(value, "close")
        self.keep_alive = self.keep_alive || has_token(value, "keep-alive")
        self.connection_upgrade = self.connection_upgrade ||
          has_token(value, "upgrade")
      }
      "upgrade" => self.has_upgrade = !value.is_empty()
      _ => ()
    }
  }
  if max_fields <= 0 || self.fields.raw.length() / 2 < max_fields {
    self.fields.add(name, value)
  }
}

///|
/// Compare an original header name with an already lowercase token. A Unicode
/// lowercase conversion would also collapse unrelated non-ASCII characters.
fn ascii_match(name : String, lower : String) -> Bool {
  if name == lower {
    return true
  }
  if name.length() != lower.length() {
    return false
  }
  for i in 0..<name.length() {
    let c = name[i].to_int()
    let folded = if c >= 65 && c <= 90 { c + 32 } else { c }
    if folded != lower[i].to_int() {
      return false
    }
  }
  true
}

///|
/// The parser's method indices are also exposed by node:_http_common.
/// The public http.METHODS list is a separately sorted copy.
let methods : Array[String] = [
  "DELETE", "GET", "HEAD", "POST", "PUT", "CONNECT", "OPTIONS", "TRACE", "COPY",
  "LOCK", "MKCOL", "MOVE", "PROPFIND", "PROPPATCH", "SEARCH", "UNLOCK", "BIND", "REBIND",
  "UNBIND", "ACL", "REPORT", "MKACTIVITY", "CHECKOUT", "MERGE", "M-SEARCH", "NOTIFY",
  "SUBSCRIBE", "UNSUBSCRIBE", "PATCH", "PURGE", "MKCALENDAR", "LINK", "UNLINK", "SOURCE",
  "QUERY",
]

///|
fn version_of(value : StringView) -> String raise ParseFailure {
  match value {
    "HTTP/1.1" => "1.1"
    "HTTP/1.0" => "1.0"
    _ => raise Failure("HPE_INVALID_VERSION")
  }
}

///|
fn Head::start(
  self : Head,
  line : String,
  request : Bool,
) -> Unit raise ParseFailure {
  guard line.split_once(" ") is Some((first, rest)) else {
    raise Failure(
      if request {
        "HPE_INVALID_METHOD"
      } else {
        "HPE_INVALID_CONSTANT"
      },
    )
  }
  if request {
    self.verb = first.to_owned()
    guard methods.contains(self.verb) else {
      raise Failure("HPE_INVALID_METHOD")
    }
    guard rest.split_once(" ") is Some((url, version)) && !url.is_empty() else {
      raise Failure("HPE_INVALID_URL")
    }
    for c in url {
      if c <= ' ' || c >= '\u007f' {
        raise Failure("HPE_INVALID_URL")
      }
    }
    self.url = url.to_owned()
    self.version = version_of(version)
  } else {
    self.version = if first == "HTTP/0.9" { "0.9" } else { version_of(first) }
    let (code, reason) = rest.split_once(" ").unwrap_or((rest, ""))
    guard code.length() == 3 && size_number(code, 10UL) is Some(status) else {
      raise Failure("HPE_INVALID_STATUS")
    }
    self.status = status.to_int()
    self.reason = reason.to_owned()
    guard valid_value(self.reason) else { raise Failure("HPE_INVALID_STATUS") }
  }
}
