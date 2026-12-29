///|
fn temporary_directory(tmpdir : String, tmp : String, temp : String) -> String {
  for dir in [tmpdir, tmp, temp] {
    if dir != "" {
      return if dir.length() > 1 && dir.has_suffix("/") {
        dir[:dir.length() - 1].to_owned()
      } else {
        dir
      }
    }
  }
  "/tmp"
}

///|
fn parse_mask(mask : String) -> Int32 {
  if mask == "" {
    return -1
  }
  let mut result = 0
  for ch in mask {
    if ch < '0' || ch > '7' || result > 0x0fffffff {
      return -1
    }
    result = result * 8 + ch.to_int() - 48
  }
  result
}

///|
/// Resolve a terminal name only after environment and platform overrides.
/// Node checks truecolor and xterm-256 before folding the terminal name.
fn terminal_colors(term : String, color_term : Bool) -> Int32 {
  if term.contains("truecolor") {
    return 24
  }
  if term.has_prefix("xterm-256") {
    return 8
  }
  let name = term.to_lower()
  match name {
    "mosh" | "rxvt-unicode-24bit" | "terminator" | "xterm-kitty" => return 24
    "eterm"
    | "cons25"
    | "console"
    | "cygwin"
    | "dtterm"
    | "gnome"
    | "hurd"
    | "jfbterm"
    | "konsole"
    | "kterm"
    | "mlterm"
    | "putty"
    | "st" => return 4
    _ => ()
  }
  if color_term ||
    name.contains("ansi") ||
    name.contains("color") ||
    name.contains("linux") ||
    name.contains("direct") ||
    name.has_prefix("rxvt") ||
    name.has_prefix("screen") ||
    name.has_prefix("xterm") ||
    name.has_prefix("vt100") ||
    name.has_prefix("vt220") {
    return 4
  }
  if name.has_prefix("con") {
    let mut i = 3
    while i < name.length() && name[i] >= 48 && name[i] <= 57 {
      i += 1
    }
    if i + 1 < name.length() &&
      name[i] == 120 &&
      name[i + 1] >= 48 &&
      name[i + 1] <= 57 {
      return 4
    }
  }
  1
}

///|
test "terminal depth keeps case-sensitive capabilities separate from terminal families" {
  assert_eq(terminal_colors("xterm-256color", false), 8)
  assert_eq(terminal_colors("XTERM-256color", false), 4)
  assert_eq(terminal_colors("screen-256color", false), 4)
  assert_eq(terminal_colors("xterm-truecolor", false), 24)
  assert_eq(terminal_colors("MOSH", false), 24)
  assert_eq(terminal_colors("con132x43", false), 4)
  assert_eq(terminal_colors("con132x", false), 1)
  assert_eq(terminal_colors("256", false), 1)
  assert_eq(terminal_colors("", true), 4)
}

///|
/// QuickJS reports -1 for an unlimited heap. In that case report the
/// smallest applicable OS ceiling, never the unbounded allocator sentinel.
fn heap_ceiling(
  total : Double,
  engine : Double,
  address : Double,
  group : Double,
) -> Double {
  let mut ceiling = total
  for limit in [engine, address, group] {
    if limit > 0 && (ceiling <= 0 || limit < ceiling) {
      ceiling = limit
    }
  }
  ceiling
}

///|
test "heap capacity combines process and runtime limits" {
  assert_eq(heap_ceiling(1000.0, -1.0, 0.0, 0.0), 1000.0)
  assert_eq(heap_ceiling(1000.0, 500.0, 300.0, 400.0), 300.0)
  assert_eq(heap_ceiling(1000.0, 250.0, 0.0, 400.0), 250.0)
}

///|
extern "js" fn expose_platform(
  tmp : (String, String, String) -> String,
  mask : (String) -> Int32,
  colors : (String, Bool) -> Int32,
  limit : (Double, Double, Double, Double) -> Double,
) -> Unit =
  #| (tmp, mask, colors, heapLimit) => { globalThis.__nodeMbt.platform = {tmp, mask, colors, heapLimit}; }

///|
fn install_platform() -> Unit {
  expose_platform(
    temporary_directory, parse_mask, terminal_colors, heap_ceiling,
  )
}
