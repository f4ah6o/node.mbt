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
fn parse_mask(mask : String) -> Int {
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
fn terminal_colors(force : String, disabled : Bool, term : String, color_term : String) -> Int {
  if force != "unset" {
    return match force {
      "0" | "false" => 1
      "2" => 8
      "3" => 24
      _ => 4
    }
  }
  if disabled || (term == "dumb" && color_term == "") {
    return 1
  }
  if color_term == "truecolor" || color_term == "24bit" {
    return 24
  }
  if term.contains("256") {
    return 8
  }
  if color_term != "" || term.has_prefix("xterm") || term.has_prefix("screen") ||
    term.has_prefix("ansi") || term.has_prefix("linux") || term.has_prefix("vt100") {
    return 4
  }
  1
}

///|
extern "js" fn expose_platform(
  tmp : (String, String, String) -> String,
  mask : (String) -> Int,
  colors : (String, Bool, String, String) -> Int,
) -> Unit =
  #| (tmp, mask, colors) => { globalThis.__nodeMbt.platform = {tmp, mask, colors}; }

///|
fn install_platform() -> Unit {
  expose_platform(temporary_directory, parse_mask, terminal_colors)
}
