///|
/// Host canonicalization is shared by URL, legacy url.parse, and file URLs.
fn parse_int_part(part : StringView, radix : Int32) -> UInt32? {
  let mut n = 0U
  let base = radix.reinterpret_as_uint()
  for c in part {
    let d = hex_val(c.to_int())
    if d < 0 || d >= radix || n > (0xffffffffU - d.reinterpret_as_uint()) / base {
      return None
    }
    n = n * base + d.reinterpret_as_uint()
  }
  Some(n)
}

///|
fn ipv4_number(part : StringView) -> UInt32? {
  if part.is_empty() {
    return None
  }
  if part.has_prefix("0X") || part.has_prefix("0x") {
    return parse_int_part(part[2:], 16)
  }
  if part.length() > 1 && part.has_prefix("0") {
    return parse_int_part(part[1:], 8)
  }
  parse_int_part(part, 10)
}

///|
fn maybe_ipv4(host : String) -> String? {
  let parts = host.split(".").collect()
  if parts.last() is Some(last) && last.is_empty() {
    ignore(parts.pop())
  }
  guard parts.last() is Some(last) else { return Some(host) }
  // An otherwise ordinary hostname is parsed as IPv4 only if its last
  // component looks numeric. Invalid numeric hosts must not fall back to DNS.
  let hex = last.has_prefix("0x") && last[2:].all(c => c.is_ascii_hexdigit())
  if last.is_empty() || (!last.all(c => c.is_ascii_digit()) && !hex) {
    return Some(host)
  }
  if parts.length() > 4 {
    return None
  }
  let mut address = 0U
  for i, part in parts {
    guard ipv4_number(part) is Some(value) else { return None }
    if i == parts.length() - 1 {
      if i > 0 && value >= 1U << (32 - 8 * i) {
        return None
      }
      address += value
    } else {
      if value > 255U {
        return None
      }
      address += value << (24 - i * 8)
    }
  }
  let octets : Array[String] = []
  for shift in [24, 16, 8, 0] {
    octets.push(((address >> shift) & 255U).to_string())
  }
  Some(octets.join("."))
}

///|
fn ipv6_parts(input : StringView, tail : Bool) -> Array[Int32]? {
  let words : Array[Int32] = []
  if input.is_empty() {
    return Some(words)
  }
  let segments = input.split(":").collect()
  for i, segment in segments {
    if segment.is_empty() || words.length() >= 8 {
      return None
    }
    if tail && i == segments.length() - 1 && segment.contains(".") {
      let octets = segment.split(".").collect()
      if octets.length() != 4 {
        return None
      }
      let mut pair = 0
      for j, part in octets {
        if part.is_empty() || (part.length() > 1 && part.has_prefix("0")) {
          return None
        }
        guard parse_int_part(part, 10) is Some(n) && n <= 255U else {
          return None
        }
        if j % 2 == 0 {
          pair = n.reinterpret_as_int() << 8
        } else {
          words.push(pair + n.reinterpret_as_int())
        }
      }
    } else {
      if segment.length() > 4 {
        return None
      }
      guard parse_int_part(segment, 16) is Some(n) else { return None }
      words.push(n.reinterpret_as_int())
    }
  }
  Some(words)
}

///|
fn ipv6(input : StringView) -> String? {
  let words = match input.split_once("::") {
    Some((first, last)) => {
      guard ipv6_parts(first, false) is Some(left) else { return None }
      guard ipv6_parts(last, true) is Some(right) else { return None }
      if left.length() + right.length() >= 8 {
        return None
      }
      while left.length() + right.length() < 8 {
        left.push(0)
      }
      left + right
    }
    None => {
      guard ipv6_parts(input, true) is Some(parts) && parts.length() == 8 else {
        return None
      }
      parts
    }
  }
  let mut best = 0
  let mut width = 1
  let mut run = 0
  for i, word in words {
    run = if word == 0 { run + 1 } else { 0 }
    if run > width {
      best = i + 1 - run
      width = run
    }
  }
  let parts = words.map(word => word.to_string(radix=16))
  if width > 1 {
    Some(
      "[" + parts[:best].join(":") + "::" + parts[best + width:].join(":") + "]",
    )
  } else {
    Some("[" + parts.join(":") + "]")
  }
}

///|
/// Normalize Unicode at the JS boundary where the engine exposes NFC/NFKC.
extern "js" fn normalize_domain(host : String) -> String =
  #| host => {
  #|   try {
  #|     return decodeURIComponent(host).normalize('NFKC').toLowerCase()
  #|       .replace(/[\u00ad\u200b\u2060\ufeff]/g, '').normalize('NFC');
  #|   } catch { return '\0'; }
  #| }

///|
fn canonical_host(host : String, special : Bool) -> String? {
  if host.has_prefix("[") {
    if !host.has_suffix("]") {
      return None
    }
    return ipv6(host[1:host.length() - 1])
  }
  let value = if special { normalize_domain(host) } else { host }
  if !host.is_empty() && value.is_empty() {
    return None
  }
  if value.contains_any(chars="\u0000\t\n\r #/:<>?@[\\]^|") {
    return None
  }
  if !special {
    return Some(percent_encode(value, "opaque"))
  }
  if value.any(c => {
      c.is_ascii_control() ||
      c == '%' ||
      c == '\ufffd' ||
      c == '\u200c' ||
      c == '\u200d' ||
      (c.to_int() >= 0xfdd0 && c.to_int() <= 0xfdef) ||
      (c.to_int() & 0xffff) >= 0xfffe
    }) {
    return None
  }
  maybe_ipv4(map_domain(value, false))
}

///|
fn url_domain(input : String, unicode : Bool) -> String {
  let end = input
    .find_by(c => "/\\?#".contains_char(c))
    .unwrap_or(input.length())
  guard canonical_host(input[:end].to_owned(), true) is Some(host) else {
    return ""
  }
  if !unicode {
    return host
  }
  let parts : Array[String] = []
  for part in host.split(".") {
    if part.has_prefix("xn--") {
      let decoded = puny_decode(part[4:].to_owned())
      if !decoded.is_empty() &&
        !decoded.any(c => c.is_control()) &&
        decoded.any(c => !c.is_ascii()) {
        parts.push(decoded)
        continue
      }
    }
    parts.push(part.to_owned())
  }
  parts.join(".")
}
