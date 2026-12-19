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
fn terminal_colors(
  force : String,
  disabled : Bool,
  term : String,
  color_term : String,
) -> Int32 {
  if force != "unset" {
    return match force {
      "" | "1" | "true" => 4
      "2" => 8
      "3" => 24
      _ => 1
    }
  }
  if disabled || term == "dumb" {
    return 1
  }
  if color_term == "truecolor" || color_term == "24bit" {
    return 24
  }
  if term.contains("256") {
    return 8
  }
  if color_term != "" ||
    term.has_prefix("xterm") ||
    term.has_prefix("screen") ||
    term.has_prefix("ansi") ||
    term.has_prefix("linux") ||
    term.has_prefix("vt100") {
    return 4
  }
  1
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
  colors : (String, Bool, String, String) -> Int32,
  limit : (Double, Double, Double, Double) -> Double,
) -> Unit =
  #| (tmp, mask, colors, heapLimit) => { globalThis.__nodeMbt.platform = {tmp, mask, colors, heapLimit}; }

///|
fn install_platform() -> Unit {
  expose_platform(
    temporary_directory, parse_mask, terminal_colors, heap_ceiling,
  )
}
