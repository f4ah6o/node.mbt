///|
/// Normalization preserves a device separately from the remaining segments.
/// parse and dirname expose the original (possibly mixed-slash) root.
priv struct Root {
  device : String
  absolute : Bool
  offset : Int32
  parse_offset : Int32
}

///|
fn get_root(path : String, windows : Bool) -> Root {
  let rooted = absolute(path, windows)
  let offset = if rooted { 1 } else { 0 }
  let plain = Root::{
    device: "",
    absolute: rooted,
    offset,
    parse_offset: offset,
  }
  if !windows {
    return plain
  }
  if drive(path) {
    let size = offset + 2
    return {
      device: path[:2].to_owned(),
      absolute: rooted,
      offset: size,
      parse_offset: size,
    }
  }
  if !rooted || !at_sep(path, 1, true) || at_sep(path, 2, true) {
    return plain
  }
  let mut host_end = 2
  while host_end < path.length() && !at_sep(path, host_end, true) {
    host_end += 1
  }
  let mut share = host_end
  while at_sep(path, share, true) {
    share += 1
  }
  guard share < path.length() else { return plain }
  let mut end = share
  while end < path.length() && !at_sep(path, end, true) {
    end += 1
  }
  let host = path[2:host_end].to_owned()
  let parse_offset = if end == path.length() { end } else { end + 1 }
  if host == "?" || host == "." {
    { device: "\\\\" + host, absolute: true, offset: 4, parse_offset, }
  } else {
    {
      device: "\\\\" + host + "\\" + path[share:end].to_owned(),
      absolute: true,
      offset: end,
      parse_offset,
    }
  }
}

///|
fn reserved(device : StringView) -> Bool {
  guard device.length() == 3 || device.length() == 4 else { return false }
  let name = device.to_owned().to_upper()
  match name {
    "NUL" | "AUX" | "PRN" | "CON" => true
    _ =>
      name.length() == 4 &&
      (name.has_prefix("COM") || name.has_prefix("LPT")) &&
      "123456789¹²³".contains(name[3:])
  }
}

///|
fn win_normalize(path : String) -> String {
  let root = get_root(path, true)
  let mut device = root.device
  let mut offset = root.offset
  let mut prefix = ""
  let colon = path.find(":")
  if path.length() > 1 {
    let name_end = colon.unwrap_or(path.length() - 1)
    if reserved(path[:name_end]) {
      prefix = ".\\"
      if colon is Some(i) {
        offset = i + 1
        device = path[:offset].to_owned()
      }
    } else if (device == "\\\\?" || device == "\\\\.") &&
      name_end > 4 &&
      colon is Some(_) &&
      reserved(path[4:name_end]) {
      offset = name_end + 1
      device = "\\\\?\\" + path[4:offset].to_owned()
    }
  }
  let mut tail = reduce_segments(path[offset:].to_owned(), root.absolute, true)
  if !root.absolute && tail == "" {
    tail = "."
  }
  if tail != "" && at_sep(path, path.length() - 1, true) {
    tail += "\\"
  }
  if root.absolute {
    return device + "\\" + tail
  }
  // A lexical reduction must not turn a relative component into a drive.
  if device == "" &&
    colon is Some(_) &&
    (
      drive(tail) ||
      path.has_suffix(":") ||
      path.contains(":/") ||
      path.contains(":\\")
    ) {
    prefix = ".\\"
  }
  prefix + device + tail
}

///|
fn win_join(joined : String, first : String) -> String {
  let was_unc = first.length() > 2 &&
    at_sep(first, 0, true) &&
    at_sep(first, 1, true) &&
    !at_sep(first, 2, true)
  let mut i = 0
  while at_sep(joined, i, true) {
    i += 1
  }
  let path = if !was_unc && i > 1 {
    "\\" + joined[i:].to_owned()
  } else {
    joined
  }
  for component in path.split("\\") {
    if component.find(":") is Some(colon) && reserved(component[:colon]) {
      return slashes(path, true)
    }
  }
  win_normalize(path)
}

///|
fn namespaced(path : String, resolved : String) -> String {
  if resolved.length() <= 2 {
    path
  } else if resolved.has_prefix("\\\\") &&
    resolved[2] != 63 &&
    resolved[2] != 46 {
    "\\\\?\\UNC\\" + resolved[2:].to_owned()
  } else if drive(resolved) && at_sep(resolved, 2, true) {
    "\\\\?\\" + resolved
  } else {
    resolved
  }
}

///|
/// The JS engine includes locale-independent Unicode case folding, including
/// expansions such as capital dotted I.
extern "js" fn fold(value : String) -> String =
  #| value => value.toLowerCase()

///|
/// Node retains trailing separators of root shares when the source is a
/// complete prefix. Compare UTF-16 offsets only while folding doesn't expand
/// the text. Otherwise the caller compares components in their original form.
fn win_relative(from : String, to : String) -> String? {
  let source = fold(from)
  let target = fold(to)
  if source == target {
    return Some("")
  }
  if source.length() != from.length() || target.length() != to.length() {
    return None
  }
  let a = source.trim(chars="\\")
  let b = target.trim(chars="\\")
  let dest = to.trim_start(chars="\\")
  let mut split = -1
  let mut i = 0
  while i < a.length() && i < b.length() && a[i] == b[i] {
    if a[i] == 92 {
      split = i
    }
    i += 1
  }
  if i < a.length() && i < b.length() {
    if split < 0 {
      return Some(to)
    }
  } else {
    if i < b.length() {
      if b[i] == 92 {
        return Some(dest[i + 1:].to_owned())
      }
      if i == 2 {
        return Some(dest[i:].to_owned())
      }
    }
    if i < a.length() {
      if a[i] == 92 {
        split = i
      } else if i == 2 {
        split = 3
      }
    }
    if split < 0 {
      split = 0
    }
  }
  let result : Array[String] = []
  for j = split + 1; j <= a.length(); j = j + 1 {
    if j == a.length() || a[j] == 92 {
      result.push("..")
    }
  }
  if result.is_empty() && split < b.length() && b[split] == 92 {
    split += 1
  }
  let remainder = if split < b.length() {
    dest[split:b.length()].to_owned()
  } else {
    ""
  }
  Some(result.join("\\") + remainder)
}
