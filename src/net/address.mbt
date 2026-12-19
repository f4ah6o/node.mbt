///|
/// Node accepts dotted decimal addresses, not inet_aton's octal shorthand.
fn ipv4(input : StringView) -> Bool {
  guard input.length() >= 7 && input.length() <= 15 else { return false }
  let mut count = 0
  for octet in input.split(".") {
    guard !octet.is_empty() && octet.length() <= 3 else { return false }
    guard octet.length() == 1 || !octet.has_prefix("0") else { return false }
    let mut v = 0
    for c in octet {
      guard c.is_ascii_digit() else { return false }
      v = 10 * v + c.to_int() - '0'.to_int()
    }
    guard v <= 255 else { return false }
    count += 1
  }
  count == 4
}

///|
/// Count 16-bit fields on one side of ::. An IPv4 tail occupies two fields.
fn ipv6_units(part : StringView, tail : Bool) -> Int32 {
  if part.is_empty() {
    return 0
  }
  let mut count = 0
  let mut has_v4 = false
  for piece in part.split(":") {
    guard !has_v4 && !piece.is_empty() && count < 8 else { return -1 }
    if piece.length() <= 4 && piece.all(c => c.is_ascii_hexdigit()) {
      count += 1
    } else if tail && ipv4(piece) {
      has_v4 = true
      count += 2
    } else {
      return -1
    }
  }
  count
}

///|
fn ip_version(input : String) -> Int32 {
  if !input.contains(":") {
    return if ipv4(input[:]) { 4 } else { 0 }
  }
  let address = match input.split_once("%") {
    None => input[:]
    Some((host, zone)) => {
      guard !zone.is_empty() &&
        zone.all(c => {
          c.is_ascii_alphabetic() ||
          c.is_ascii_digit() ||
          c == '-' ||
          c == '.' ||
          c == ':'
        }) else {
        return 0
      }
      host
    }
  }
  guard address.length() <= 45 else { return 0 }
  let valid = match address.split_once("::") {
    Some((left, right)) => {
      let n = ipv6_units(left, false)
      let m = ipv6_units(right, true)
      n >= 0 && m >= 0 && n + m < 8
    }
    None => ipv6_units(address, true) == 8
  }
  if valid {
    6
  } else {
    0
  }
}

///|
fn can_listen(host : String, port : Int32) -> Bool {
  port == 0 && (host == "127.0.0.1" || host == "::1" || host == "localhost")
}

///|
/// Stable family ordering leaves same-family resolver preferences intact.
fn family_rank(order : String, family : Int32) -> Int32 {
  match (order, family) {
    ("ipv4first", 6) | ("ipv6first", 4) => 1
    _ => 0
  }
}

///|
/// Preserve the resolver's preference within each family. Interleave valid
/// destinations starting with the first usable answer and skip duplicates.
fn connection_order(
  names : FixedArray[String],
  families : FixedArray[Int32],
) -> FixedArray[Int32] {
  let seen : Map[String, Bool] = Map([])
  let first : Array[Int32] = []
  let second : Array[Int32] = []
  for i in 0..<names.length().min(families.length()) {
    let address = names[i]
    let family = families[i]
    if (family == 4 || family == 6) &&
      !seen.contains(address) &&
      ip_version(address) == family {
      seen[address] = true
      if first.is_empty() || families[first[0]] == family {
        first.push(i)
      } else {
        second.push(i)
      }
    }
  }
  let order = FixedArray::make(first.length() + second.length(), 0)
  let mut offset = 0
  for i in 0..<first.length().max(second.length()) {
    if i < first.length() {
      order[offset] = first[i]
      offset += 1
    }
    if i < second.length() {
      order[offset] = second[i]
      offset += 1
    }
  }
  order
}
