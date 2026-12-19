///|
priv struct Resolution {
  question : Int32
  names : Map[String, Int32]
  servers : Int32
  mut index : Int32
  mut round : Int32
  mut remaining : Int32
  mut done_ : Bool
}

///|
fn domain_key(host : String) -> String {
  host.trim_end(chars=".").to_lower().to_owned()
}

///|
/// A complete IP literal takes precedence over a trailing port. Brackets
/// remove the ambiguity for IPv6. Leave port range errors to the adapter
/// so that it can report the supplied value without integer truncation.
fn resolver_endpoint(input : String) -> FixedArray[String] {
  if ip_version(input) != 0 {
    return [input, ""]
  }
  let (address, port) = match input.strip_prefix("[") {
    Some(rest) => {
      guard rest.split_once("]") is Some((address, suffix)) else { return [] }
      let port = match suffix.strip_prefix(":") {
        Some(value) if value.all(c => c.is_ascii_digit()) => value.to_owned()
        _ => ""
      }
      (address.to_owned(), port)
    }
    None => {
      guard input.rev_split_once(":") is Some((address, port)) &&
        !port.is_empty() &&
        port.all(c => c.is_ascii_digit()) else {
        return []
      }
      (address.to_owned(), port.to_owned())
    }
  }
  if ip_version(address) == 0 {
    return []
  }
  [address, port]
}

///|
fn resolution(
  host : String,
  question : Int32,
  servers : Int32,
  tries : Int32,
) -> Resolution {
  let names : Map[String, Int32] = Map([])
  names[domain_key(host)] = 2147483647
  {
    names,
    question,
    servers,
    index: 0,
    round: -1,
    remaining: tries,
    done_: false,
  }
}

///|
/// Try the configured name servers in order. A reply, cancel, or timeout
/// that completed the request invalidates all later callbacks.
fn next_server(q : Resolution) -> Int32 {
  if q.done_ || q.remaining <= 0 || q.servers <= 0 {
    return -1
  }
  let i = q.index
  if i == 0 {
    q.round += 1
  }
  q.index += 1
  if q.index >= q.servers {
    q.index = 0
    q.remaining -= 1
  }
  i
}

///|
/// All name servers in a round receive the same retry budget. Later
/// rounds double the budget, then apply bounded jitter. Saturate before
/// multiplying to keep retry delays representable by the host timer.
fn retry_delay(
  q : Resolution,
  initial : Int32,
  maximum : Int32,
  jitter : Double,
) -> Int32 {
  let cap = if maximum > 0 { maximum } else { 2147483647 }
  let base = if initial < cap { initial } else { cap }
  if q.round <= 0 {
    return base
  }
  let mut limit = base
  for _ in 0..<q.round {
    if limit > cap / 2 {
      limit = cap
      break
    }
    limit *= 2
  }
  let delay = limit - (limit.to_double() * jitter * 0.5).to_int()
  if delay > base {
    delay
  } else {
    base
  }
}

///|
fn finish_query(q : Resolution) -> Bool {
  if q.done_ {
    return false
  }
  q.done_ = true
  true
}

///|
/// Only a CNAME belonging to the question or an already followed alias
/// can introduce another owner. Ignore unrelated answers in the same packet.
fn add_alias(
  q : Resolution,
  owner : String,
  alias_name : String,
  ttl : Int32,
) -> Bool {
  let key = domain_key(alias_name)
  guard !q.names.contains(key) else { return false }
  guard q.names.get(domain_key(owner)) is Some(parent) else { return false }
  q.names[key] = if parent < ttl { parent } else { ttl }
  true
}

///|
/// A cached address cannot outlive any CNAME along its resolution path.
fn address_ttl(q : Resolution, owner : String, ttl : Int32) -> Int32 {
  match q.names.get(domain_key(owner)) {
    Some(bound) if bound < ttl => bound
    _ => ttl
  }
}

///|
/// resolveAny groups records by type while keeping the order within a type.
fn answer_priority(kind : Int32) -> Int32 {
  match kind {
    1 | 5 => 0
    28 => 1
    15 => 2
    2 => 3
    16 => 4
    33 => 5
    12 => 6
    35 => 7
    6 => 8
    52 => 9
    257 => 10
    _ => 11
  }
}

///|
fn accepts(q : Resolution, owner : String, kind : Int32) -> Bool {
  (kind == q.question || q.question == 255) &&
  q.names.contains(domain_key(owner))
}

///|
fn reverse_name(address : Bytes) -> String {
  let labels : Array[String] = []
  for i = address.length() - 1; i >= 0; i = i - 1 {
    let n = address[i].to_int()
    if address.length() == 4 {
      labels.push(n.to_string())
    } else {
      labels.push((n & 15).to_string(radix=16))
      labels.push((n >> 4).to_string(radix=16))
    }
  }
  labels.join(".") +
  (if address.length() == 4 { ".in-addr.arpa" } else { ".ip6.arpa" })
}

///|
fn response_error(code : Int32) -> String {
  match code {
    0 => ""
    1 => "EFORMERR"
    2 => "ESERVFAIL"
    3 => "ENOTFOUND"
    4 => "ENOTIMP"
    5 => "EREFUSED"
    _ => "EBADRESP"
  }
}

///|
/// Node's resolver delivers DNS status codes to the caller. Only a
/// transport failure should advance to the next name server.
fn retry_resolution(code : String) -> Bool {
  match code {
    "ETIMEOUT" | "ECONNREFUSED" => true
    _ => false
  }
}

///|
extern "js" fn publish_dns(
  endpoint : (String) -> FixedArray[String],
  create : (String, Int32, Int32, Int32) -> Resolution,
  next : (Resolution) -> Int32,
  delay : (Resolution, Int32, Int32, Double) -> Int32,
  finish : (Resolution) -> Bool,
  alias_name : (Resolution, String, String, Int32) -> Bool,
  ttl : (Resolution, String, Int32) -> Int32,
  priority : (Int32) -> Int32,
  accept : (Resolution, String, Int32) -> Bool,
  reverse : (Bytes) -> String,
  error : (Int32) -> String,
  retry : (String) -> Bool,
) -> Unit =
  #| (endpoint, create, next, delay, finish, alias, ttl, priority, accept, reverse, error, retry) => {
  #|   globalThis.__nodeMbt.net.dns = { endpoint, create, next, delay, finish, alias, ttl, priority, accept, reverse, error, retry }
  #| }

///|
fn install_dns() -> Unit {
  publish_dns(
    resolver_endpoint, resolution, next_server, retry_delay, finish_query, add_alias,
    address_ttl, answer_priority, accepts, reverse_name, response_error, retry_resolution,
  )
}
