///|
priv struct Resolution {
  question : Int32
  names : Map[String, Bool]
  servers : Int32
  mut index : Int32
  mut remaining : Int32
  mut done_ : Bool
}

///|
fn domain_key(host : String) -> String {
  host.trim_end(chars=".").to_lower().to_owned()
}

///|
fn resolution(
  host : String,
  question : Int32,
  servers : Int32,
  tries : Int32,
) -> Resolution {
  let names : Map[String, Bool] = Map([])
  names[domain_key(host)] = true
  { names, question, servers, index: 0, remaining: tries, done_: false, }
}

///|
/// Try the configured name servers in order. A reply, cancel, or timeout
/// that completed the request invalidates all later callbacks.
fn next_server(q : Resolution) -> Int32 {
  if q.done_ || q.remaining <= 0 || q.servers <= 0 {
    return -1
  }
  let i = q.index
  q.index += 1
  if q.index >= q.servers {
    q.index = 0
    q.remaining -= 1
  }
  i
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
fn add_alias(q : Resolution, owner : String, alias_name : String) -> Bool {
  let key = domain_key(alias_name)
  guard q.names.contains(domain_key(owner)) && !q.names.contains(key) else {
    return false
  }
  q.names[key] = true
  true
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
extern "js" fn publish_dns(
  create : (String, Int32, Int32, Int32) -> Resolution,
  next : (Resolution) -> Int32,
  finish : (Resolution) -> Bool,
  alias_name : (Resolution, String, String) -> Bool,
  accept : (Resolution, String, Int32) -> Bool,
  reverse : (Bytes) -> String,
  error : (Int32) -> String,
) -> Unit =
  #| (create, next, finish, alias, accept, reverse, error) => {
  #|   globalThis.__nodeMbt.net.dns = { create, next, finish, alias, accept, reverse, error }
  #| }

///|
fn install_dns() -> Unit {
  publish_dns(
    resolution, next_server, finish_query, add_alias, accepts, reverse_name, response_error,
  )
}
