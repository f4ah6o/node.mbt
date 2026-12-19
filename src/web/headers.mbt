///|
/// Fetch keeps duplicate Set-Cookie lines and sorts fields for iteration.
/// The original field values are retained, including embedded commas.
priv struct HeaderList {
  values : Map[String, Array[String]]
}

///|
fn HeaderList::new() -> HeaderList {
  { values: {}, }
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
  name : String,
  value : String,
  append : Bool,
) -> Bool {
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
  }
  true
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
extern "js" fn bind_headers(
  make : () -> HeaderList,
  token : (String) -> Bool,
  put : (HeaderList, String, String, Bool) -> Bool,
  has : (HeaderList, String) -> Bool,
  get : (HeaderList, String) -> String,
  remove : (HeaderList, String) -> Unit,
  each : (HeaderList, (String, String) -> Unit) -> Unit,
) -> Unit =
  #| (make, token, put, has, get, remove, each) => {
  #|   globalThis.__nodeMbt.webCore.headers = { make, token, put, has, get, remove, each };
  #| }

///|
fn install_headers() -> Unit {
  bind_headers(
    HeaderList::new,
    http_token,
    HeaderList::put,
    (h, k) => h.values.contains(k),
    HeaderList::get,
    (h, k) => h.values.remove(k),
    HeaderList::each,
  )
}
