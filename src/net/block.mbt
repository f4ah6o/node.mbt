///|
/// Match both IPv4 and IPv4-mapped IPv6 peers against the same 128-bit form.
fn as_v6(address : Bytes) -> Bytes {
  if address.length() == 16 {
    return address
  }
  Bytes::makei(16, i => {
    if i < 10 {
      b'\x00'
    } else if i < 12 {
      b'\xff'
    } else {
      address[i - 12]
    }
  })
}

///|
fn same_net(addr : Bytes, target : Bytes, bits : Int32) -> Bool {
  let octets = bits / 8
  for i in 0..<octets {
    if addr[i] != target[i] {
      return false
    }
  }
  if bits % 8 == 0 {
    return true
  }
  let shift = 8 - bits % 8
  addr[octets].to_int() >> shift == target[octets].to_int() >> shift
}

///|
priv enum Filter {
  Subnet(Bytes, Int32)
  Range(Bytes, Bytes)
}

///|
priv struct Rule {
  text : String
  filter : Filter
}

///|
priv struct BlockList {
  addresses : Map[Bytes, String]
  subnets : Array[Rule]
  ranges : Array[Rule]
}

///|
fn new_rules() -> BlockList {
  { addresses: Map([]), subnets: [], ranges: [], }
}

///|
fn blocked(rules : BlockList, address : Bytes) -> Bool {
  let ip = as_v6(address)
  if rules.addresses.contains(ip) {
    return true
  }
  for group in [rules.subnets, rules.ranges] {
    for rule in group {
      let matches = match rule.filter {
        Range(lo, hi) => ip >= lo && ip <= hi
        Subnet(addr, bits) => same_net(ip, addr, bits)
      }
      if matches {
        return true
      }
    }
  }
  false
}

///|
fn change_rule(
  rules : BlockList,
  add : Bool,
  kind : String,
  text : String,
  start : Bytes,
  end : Bytes,
  prefix : Int32,
) -> Bool {
  let first = as_v6(start)
  let (group, filter) = match kind {
    "Address" => {
      // An IPv4 address and its IPv4-mapped IPv6 spelling share one rule.
      // The last spelling supplied is the one returned by rules/toJSON.
      if add {
        rules.addresses[first] = text
      } else {
        rules.addresses.remove(first)
      }
      return true
    }
    "Range" => {
      let last = as_v6(end)
      if first > last {
        return false
      }
      (rules.ranges, Range(first, last))
    }
    "Subnet" => {
      if prefix < 0 || prefix > start.length() * 8 {
        return false
      }
      let bits = if start.length() == 4 { 96 + prefix } else { prefix }
      (rules.subnets, Subnet(first, bits))
    }
    _ => return false
  }
  if add {
    group.push({ text, filter, })
  } else {
    for i = group.length() - 1; i >= 0; i = i - 1 {
      if group[i].text == text {
        ignore(group.remove(i))
        break
      }
    }
  }
  true
}

///|
fn list_rules(rules : BlockList, append : (String) -> Unit) -> Unit {
  let addresses : Array[String] = []
  for _, text in rules.addresses {
    addresses.push(text)
  }
  addresses.rev_each(append)
  for group in [rules.subnets, rules.ranges] {
    group.rev_each(rule => append(rule.text))
  }
}

///|
extern "js" fn publish_block_list(
  create : () -> BlockList,
  change : (BlockList, Bool, String, String, Bytes, Bytes, Int32) -> Bool,
  check : (BlockList, Bytes) -> Bool,
  list : (BlockList, (String) -> Unit) -> Unit,
  size : (BlockList) -> Int32,
) -> Unit =
  #| (create, change, check, list, size) => {
  #|   globalThis.__nodeMbt.net.rules = { create, change, check, list, size }
  #| }

///|
fn install_block_list() -> Unit {
  publish_block_list(new_rules, change_rule, blocked, list_rules, rules => {
    rules.addresses.length() + rules.subnets.length() + rules.ranges.length()
  })
}
