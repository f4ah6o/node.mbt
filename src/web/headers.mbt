///|
/// Fetch keeps duplicate Set-Cookie lines and sorts fields for iteration.
/// The original field values are retained, including embedded commas.
priv struct HeaderList {
  values : Map[String, Array[String]]
  spelling : Map[String, String]
}

///|
fn HeaderList::new() -> HeaderList {
  { values: {}, spelling: {}, }
}

///|
fn http_token(text : String) -> Bool {
  if text.is_empty() {
    return false
  }
  for c in text {
    if c < '!' ||
      c > '~' ||
      "()<>@,;:\\\"/[]?={}".contains_code_unit(c.to_int().to_uint16()) {
      return false
    }
  }
  true
}

///|
fn HeaderList::put(
  self : HeaderList,
  original : String,
  value : String,
  append : Bool,
) -> Bool {
  let name = original.to_lower()
  let trimmed = value.trim(chars=" \t\r\n")
  for c in trimmed {
    if c == '\u0000' || c == '\r' || c == '\n' || c > '\u00ff' {
      return false
    }
  }
  if append && self.values.get(name) is Some(items) {
    items.push(trimmed.to_owned())
  } else {
    self.values[name] = [trimmed.to_owned()]
    self.spelling[name] = original
  }
  true
}

///|
fn HeaderList::remove(self : HeaderList, name : String) -> Unit {
  self.values.remove(name)
  self.spelling.remove(name)
}

///|
/// Unlike iteration, inspection and cloning preserve insertion order and
/// the spelling supplied on the first append or the most recent set.
fn HeaderList::original(
  self : HeaderList,
  split_cookies : Bool,
  emit : (String, String) -> Unit,
) -> Unit {
  for name in self.values.keys() {
    let key = match self.spelling.get(name) {
      Some(original) => original
      None => name
    }
    if split_cookies && name == "set-cookie" {
      for cookie in self.values[name] {
        emit(key, cookie)
      }
    } else {
      emit(key, self.get(name))
    }
  }
}

///|
fn HeaderList::get(self : HeaderList, name : String) -> String {
  match self.values.get(name) {
    None => ""
    Some(items) => items.join(if name == "cookie" { "; " } else { ", " })
  }
}

///|
fn HeaderList::each(self : HeaderList, emit : (String, String) -> Unit) -> Unit {
  let keys = self.values.keys().collect()
  keys.sort_by(String::lexical_compare)
  for name in keys {
    if name == "set-cookie" {
      for cookie in self.values[name] {
        emit(name, cookie)
      }
    } else {
      emit(name, self.get(name))
    }
  }
}

///|
fn HeaderList::set_default(
  self : HeaderList,
  name : String,
  value : String,
) -> Unit {
  if !self.values.contains(name) {
    self.values[name] = [value]
  }
}

///|
/// Prepare a fresh list for each hop. Content length is the byte length
/// after encoding, or the empty string for an absent body or live stream.
fn HeaderList::prepare(
  self : HeaderList,
  verb : String,
  mode : String,
  cache : String,
  size : String,
  streaming : Bool,
  compression : Int32,
) -> String {
  if self.values.contains("transfer-encoding") ||
    self.values.contains("upgrade") ||
    self.values.contains("keep-alive") ||
    (
      self.values.contains("connection") &&
      !(self.get("connection").to_lower() is ("close" | "keep-alive"))
    ) {
    return "Invalid request headers"
  }
  // The HTTP client derives Host from the current URL, including after
  // redirects where the authority may have changed.
  self.remove("host")
  self.set_default("accept", "*/*")
  self.set_default("accept-language", "*")
  let length = if size.is_empty() { "0" } else { size }
  if self.values.contains("content-length") {
    let input = self.get("content-length")
    let trimmed = input.trim_start(chars="0")
    let actual = if trimmed.is_empty() { "0" } else { trimmed.to_owned() }
    if input.is_empty() ||
      !input.all(c => c.is_ascii_digit()) ||
      (!streaming && actual != length) {
      return "Request body length mismatch"
    }
  } else if streaming {
    self.values["transfer-encoding"] = ["chunked"]
  } else if !size.is_empty() || verb is ("POST" | "PUT" | "PATCH") {
    self.values["content-length"] = [length]
  }
  self.values["sec-fetch-mode"] = [mode]
  self.set_default("user-agent", "node")
  if cache == "no-cache" {
    self.set_default("cache-control", "max-age=0")
  } else if cache is ("no-store" | "reload") {
    self.set_default("pragma", "no-cache")
    self.set_default("cache-control", "no-cache")
  }
  if self.values.contains("range") {
    ignore(self.put("accept-encoding", "identity", true))
  } else {
    self.set_default(
      "accept-encoding",
      match compression {
        2 => "br, gzip, deflate, zstd"
        1 => "gzip, deflate"
        _ => "identity"
      },
    )
  }
  ""
}

///|
/// Decode stacked Content-Encoding values in reverse order. A response
/// with an unknown coding must remain byte-for-byte opaque.
fn content_decoders(value : String, emit : (String) -> Unit) -> Bool {
  let stack = value.split(",").collect()
  if stack.length() > 5 {
    return false
  }
  let filters = []
  for i = stack.length() - 1; i >= 0; i = i - 1 {
    let decoder = match stack[i].trim().to_lower() {
      "gzip" | "x-gzip" => "createGunzip"
      "br" => "createBrotliDecompress"
      "zstd" => "createZstdDecompress"
      "deflate" => "deflate"
      _ => return true
    }
    filters.push(decoder)
  }
  for decoder in filters {
    emit(decoder)
  }
  true
}

///|
extern "js" fn bind_headers(
  make : () -> HeaderList,
  token : (String) -> Bool,
  put : (HeaderList, String, String, Bool) -> Bool,
  has : (HeaderList, String) -> Bool,
  get : (HeaderList, String) -> String,
  remove : (HeaderList, String) -> Unit,
  each : (HeaderList, (String, String) -> Unit) -> Unit,
  original : (HeaderList, Bool, (String, String) -> Unit) -> Unit,
  prepare : (HeaderList, String, String, String, String, Bool, Int32) -> String,
  decoders : (String, (String) -> Unit) -> Bool,
) -> Unit =
  #| (make, token, put, has, get, remove, each, original, prepare, decoders) => {
  #|   globalThis.__nodeMbt.webCore.headers = { make, token, put, has, get, remove, each, original, prepare, decoders };
  #| }

///|
fn install_headers() -> Unit {
  bind_headers(
    HeaderList::new,
    http_token,
    HeaderList::put,
    (h, k) => h.values.contains(k),
    HeaderList::get,
    HeaderList::remove,
    HeaderList::each,
    HeaderList::original,
    HeaderList::prepare,
    content_decoders,
  )
}
