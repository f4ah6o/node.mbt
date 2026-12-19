///|
/// Adapted from f4ah6o/nodecute (MIT), see NOTICE.
fn is_no_escape(b : Int32) -> Bool {
  // Matches Node.js querystring.escape noEscape table:
  // A-Z, a-z, 0-9, ! ' ( ) * - . _ ~
  (b >= 0x41 && b <= 0x5A) ||
  (b >= 0x61 && b <= 0x7A) ||
  (b >= 0x30 && b <= 0x39) ||
  b == 0x21 ||
  b == 0x27 ||
  b == 0x28 ||
  b == 0x29 ||
  b == 0x2A ||
  b == 0x2D ||
  b == 0x2E ||
  b == 0x5F ||
  b == 0x7E
}

///|
fn hex_char(n : Int32) -> Char {
  if n < 10 {
    Int32::unsafe_to_char(0x30 + n)
  } else {
    Int32::unsafe_to_char(0x41 + (n - 10))
  }
}

///|
fn hex_val(b : Int32) -> Int32 {
  if b >= 0x30 && b <= 0x39 {
    b - 0x30
  } else if b >= 0x41 && b <= 0x46 {
    b - 0x41 + 10
  } else if b >= 0x61 && b <= 0x66 {
    b - 0x61 + 10
  } else {
    -1
  }
}

///|
/// The guest's TextEncoder is itself a builtin installed after this package.
/// Constructing it globally would require a circular bootstrap dependency.
extern "js" fn encode_utf8(input : String) -> Bytes =
  #| input => new TextEncoder().encode(input)

///|
fn keep_byte(b : Int32, mode : String) -> Bool {
  if mode == "component" {
    return is_no_escape(b)
  }
  if mode == "form" {
    return is_no_escape(b) && !"!'()~".contains_code_unit(b.to_uint16())
  }
  if b < 32 || b > 126 {
    return false
  }
  let unit = b.to_uint16()
  match mode {
    "opaque" => true
    "fragment" => !" \"<>\u0060".contains_code_unit(unit)
    "query" => !" \"#<>".contains_code_unit(unit)
    "special" => !" \"#<>'".contains_code_unit(unit)
    "user" => !" \"#<>?\u0060{}^/:;=@[\\]|".contains_code_unit(unit)
    "file" => !" \"#%<>?\u0060{}^\\[]|~".contains_code_unit(unit)
    _ => !" \"#<>?\u0060{}^".contains_code_unit(unit)
  }
}

///|
fn percent_encode(str : String, mode : String) -> String {
  if str.is_empty() {
    return ""
  }
  let text = if mode == "component" {
    // querystring accepts any following code unit as the second half of
    // a non-BMP pair, but rejects a surrogate at the end of the input.
    let repaired = StringBuilder()
    let mut offset = 0
    while offset < str.length() {
      let unit = str[offset]
      offset += 1
      if unit.is_surrogate() {
        if offset == str.length() {
          return ""
        }
        let cp = 0x10000 +
          ((unit.to_int() & 1023) << 10) +
          (str[offset].to_int() & 1023)
        repaired.write_char(Int32::unsafe_to_char(cp))
        offset += 1
      } else {
        repaired.write_char(Int32::unsafe_to_char(unit.to_int()))
      }
    }
    repaired.to_string()
  } else {
    str
  }
  let bytes = encode_utf8(text)
  let buf = StringBuilder()
  for byte in bytes {
    let b = byte.to_int()
    if keep_byte(b, mode) {
      buf.write_char(byte.to_char())
    } else if mode == "form" && b == 32 {
      buf.write_char('+')
    } else {
      buf.write_char('%')
      buf.write_char(hex_char(b >> 4))
      buf.write_char(hex_char(b & 0x0F))
    }
  }
  buf.to_string()
}

///|
/// querystring.unescapeBuffer takes the low byte of each code unit. For URL
/// form data the input is UTF-8 instead. Invalid escapes stay literal.
fn unescape_bytes(str : String, spaces : Bool, utf8 : Bool) -> Bytes {
  let raw = if utf8 {
    encode_utf8(str)
  } else {
    Bytes::makei(str.length(), i => str[i].to_byte())
  }
  let out : Array[Byte] = []
  let mut i = 0
  while i < raw.length() {
    let b = raw[i]
    if spaces && b == b'+' {
      out.push(b' ')
    } else if b == b'%' && i + 2 < raw.length() {
      let hi = hex_val(raw[i + 1].to_int())
      let lo = hex_val(raw[i + 2].to_int())
      if hi >= 0 && lo >= 0 {
        out.push(((hi << 4) | lo).to_byte())
        i += 2
      } else {
        out.push(b)
      }
    } else {
      out.push(b)
    }
    i += 1
  }
  Bytes::from_array(out)
}

///|
/// Keep raw pairs so the caller can supply a custom decoder. Empty fields
/// count against the limit even though they do not produce an entry.
fn split_pairs(
  input : String,
  sep : String,
  eq : String,
  limit : Int32,
  add : (String, String) -> Unit,
) -> Unit {
  let mut count = 0
  for part in input.split(sep) {
    if limit > 0 && count >= limit {
      break
    }
    count += 1
    if part.is_empty() {
      continue
    }
    match part.split_once(eq) {
      Some((key, value)) => add(key.to_owned(), value.to_owned())
      None => add(part.to_owned(), "")
    }
  }
}

///|
fn map_domain(domain : String, unicode : Bool) -> String {
  let (prefix, host) = match domain.split_once("@") {
    Some((localpart, rest)) => {
      let host = match rest.split_once("@") {
        Some((first, _)) => first
        None => rest
      }
      (localpart.to_owned() + "@", host.to_owned())
    }
    None => ("", domain)
  }
  let host = host
    .replace_all(old="\u3002", new=".")
    .replace_all(old="\uff0e", new=".")
    .replace_all(old="\uff61", new=".")
  let labels : Array[String] = []
  for label in host.split(".") {
    if unicode && label.has_prefix("xn--") {
      labels.push(puny_decode(label[4:].to_owned().to_lower()))
    } else if !unicode && label.any(c => !c.is_ascii()) {
      labels.push("xn--" + puny_encode(label.to_owned()))
    } else {
      labels.push(label.to_owned())
    }
  }
  prefix + labels.join(".")
}

///|
extern "js" fn bind_codec(
  encode : (String, String) -> String,
  unescape : (String, Bool, Bool) -> Bytes,
  split : (String, String, String, Int32, (String, String) -> Unit) -> Unit,
  puny_encode : (String) -> String,
  puny_decode : (String) -> String,
  domain : (String, Bool) -> String,
) -> Unit =
  #| (encode, unescape, split, punyEncode, punyDecode, domain) => {
  #|   Object.assign(globalThis.__nodeMbt.utilsCore,
  #|     { encode, unescape, split, punyEncode, punyDecode, domain });
  #| }

///|
fn install_codec() -> Unit {
  bind_codec(
    percent_encode, unescape_bytes, split_pairs, puny_encode, puny_decode, map_domain,
  )
}
