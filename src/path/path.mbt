// Adapted from f4ah6o/nodecute's modules/path (MIT). See NOTICE.

///|
fn sep(windows : Bool) -> String {
  if windows {
    "\\"
  } else {
    "/"
  }
}

///|
fn at_sep(path : String, i : Int32, windows : Bool) -> Bool {
  i >= 0 && i < path.length() && (path[i] == 47 || (windows && path[i] == 92))
}

///|
fn drive(path : String) -> Bool {
  path.length() > 1 &&
  path[1] == 58 &&
  ((path[0] >= 65 && path[0] <= 90) || (path[0] >= 97 && path[0] <= 122))
}

///|
fn absolute(path : String, windows : Bool) -> Bool {
  at_sep(path, 0, windows) || (windows && drive(path) && at_sep(path, 2, true))
}

///|
fn slashes(path : String, windows : Bool) -> String {
  if windows {
    path.replace_all(old="/", new="\\")
  } else {
    path
  }
}

///|
/// Array of segments, independent of the root/device. Preserve leading ".."
/// only in relative paths, including drive-relative paths such as "C:..".
fn reduce_segments(path : String, rooted : Bool, windows : Bool) -> String {
  let segments : Array[String] = []
  let separator = sep(windows)
  for part in slashes(path, windows).split(separator) {
    if part.is_empty() || part == "." {
      continue
    }
    if part == ".." {
      if !segments.is_empty() && segments[segments.length() - 1] != ".." {
        ignore(segments.pop())
      } else if !rooted {
        segments.push("..")
      }
    } else {
      segments.push(part.to_owned())
    }
  }
  segments.join(separator)
}

///|
fn normalize(path : String, windows : Bool) -> String {
  if windows {
    return win_normalize(path)
  }
  let rooted = absolute(path, false)
  let trailing = path.has_suffix("/")
  let tail = reduce_segments(path, rooted, false)
  if tail == "" {
    if rooted {
      "/"
    } else if trailing {
      "./"
    } else {
      "."
    }
  } else {
    (if rooted { "/" } else { "" }) + tail + (if trailing { "/" } else { "" })
  }
}

///|
fn join(parts : FixedArray[String], windows : Bool) -> String {
  let used : Array[String] = []
  for part in parts {
    if part != "" {
      used.push(part)
    }
  }
  if used.is_empty() {
    return "."
  }
  let joined = used.join(sep(windows))
  if windows {
    win_join(joined, used[0])
  } else {
    normalize(joined, false)
  }
}

///|
/// Access arguments on demand. Node stops inspecting (and validating) them
/// once the path is absolute and, on Win32, the drive is known.
fn resolve(
  count : Int32,
  arg : (Int32) -> String,
  cwd : (String) -> String,
  windows : Bool,
) -> String {
  let mut device = ""
  let mut rooted = false
  let parts : Array[String] = []
  for i = count - 1; i >= -1; i = i - 1 {
    let path = if i < 0 { cwd(device) } else { arg(i) }
    if path == "" {
      continue
    }
    let root = get_root(path, windows)
    if root.device != "" {
      if device != "" && fold(root.device) != fold(device) {
        continue
      }
      if device == "" {
        device = root.device
      }
    }
    if !rooted {
      parts.push(path[root.offset:].to_owned())
      rooted = root.absolute
    }
    if rooted && (!windows || device != "") {
      break
    }
  }
  let separator = sep(windows)
  parts.rev_in_place()
  let tail = reduce_segments(parts.join(separator), rooted, windows)
  if rooted {
    device + separator + tail
  } else if device == "" && tail == "" {
    "."
  } else {
    device + tail
  }
}

///|
fn relative(from : String, to : String, windows : Bool) -> String {
  if windows && win_relative(from, to) is Some(rel) {
    return rel
  }
  let separator = sep(windows)
  let left = from.split(separator).filter(s => !s.is_empty()).to_array()
  let right = to.split(separator).filter(s => !s.is_empty()).to_array()
  let mut common = 0
  while common < left.length() && common < right.length() {
    if windows {
      if fold(left[common].to_owned()) != fold(right[common].to_owned()) {
        break
      }
    } else if left[common] != right[common] {
      break
    }
    common += 1
  }
  if windows && common == 0 && !left.is_empty() && !right.is_empty() {
    return to
  }
  let result : Array[String] = []
  for i = common; i < left.length(); i = i + 1 {
    result.push("..")
  }
  for i = common; i < right.length(); i = i + 1 {
    result.push(right[i].to_owned())
  }
  result.join(separator)
}

///|
fn last_segment(path : String, start : Int32, windows : Bool) -> (Int32, Int32) {
  let mut end = path.length()
  while end > start && at_sep(path, end - 1, windows) {
    end -= 1
  }
  let mut i = end
  while i > start && !at_sep(path, i - 1, windows) {
    i -= 1
  }
  (i, end)
}

///|
fn dirname(path : String, windows : Bool) -> String {
  let offset = get_root(path, windows).parse_offset
  let (start, _) = last_segment(path, offset, windows)
  if start == offset {
    if offset == 0 {
      "."
    } else {
      path[:offset].to_owned()
    }
  } else if !windows && start == 2 && offset == 1 {
    "//"
  } else {
    path[:start - 1].to_owned()
  }
}

///|
fn basename(path : String, suffix : String, windows : Bool) -> String {
  let offset = if windows && drive(path) { 2 } else { 0 }
  let (start, end) = last_segment(path, offset, windows)
  let base = path[start:end].to_owned()
  if suffix == "" || suffix.length() > path.length() {
    return base
  }
  if suffix == path {
    return ""
  }
  if suffix.length() < base.length() && base.has_suffix(suffix) {
    return path[start:end - suffix.length()].to_owned()
  }
  if suffix.length() > base.length() && suffix.has_suffix(base) {
    // A suffix ending in the entire component can leave trailing separators.
    return path[start:].to_owned()
  }
  base
}

///|
fn extension(base : String) -> String {
  if base == ".." {
    return ""
  }
  match base.rev_find(".") {
    Some(i) if i > 0 => base[i:].to_owned()
    _ => ""
  }
}

///|
fn extname(path : String, windows : Bool) -> String {
  extension(basename(path, "", windows))
}

///|
fn parse(path : String, windows : Bool) -> FixedArray[String] {
  let offset = get_root(path, windows).parse_offset
  let root = path[:offset].to_owned()
  let (start, end) = last_segment(path, offset, windows)
  let dir = if start > offset { path[:start - 1].to_owned() } else { root }
  let base = path[start:end].to_owned()
  // POSIX parse counts the leading slash when determining the extension of "/..".
  let ext = if !windows && start == 1 && base == ".." {
    "."
  } else {
    extension(base)
  }
  [root, dir, base, ext, base[:base.length() - ext.length()].to_owned()]
}

///|
fn format(
  dir : String,
  is_root : Bool,
  base : String,
  name : String,
  ext : String,
  windows : Bool,
) -> String {
  let filename = if base != "" {
    base
  } else if ext == "" || ext.has_prefix(".") {
    name + ext
  } else {
    name + "." + ext
  }
  if dir == "" || is_root {
    dir + filename
  } else {
    dir + sep(windows) + filename
  }
}
