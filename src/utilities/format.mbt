///|
/// A format specifier consumes one argument, except %% and unknown specifiers.
/// The renderer is the only part that needs access to arbitrary JS values.
fn format_args(
  format : String,
  count : Int,
  render : (Int, String) -> String,
) -> String {
  if count == 0 {
    return format
  }
  let out = StringBuilder()
  let mut arg = 0
  let mut start = 0
  let mut pos = 0
  while pos + 1 < format.length() {
    if format[pos] == '%' {
      let spec = format[pos + 1]
      if spec == '%' {
        out.write_view(format[start:pos + 1])
        pos += 2
        start = pos
        continue
      }
      if arg < count && "sdifjoOc".contains_code_unit(spec) {
        out.write_view(format[start:pos])
        out.write_string(render(arg, format[pos + 1:pos + 2].to_owned()))
        arg += 1
        pos += 2
        start = pos
        continue
      }
    }
    pos += 1
  }
  out.write_view(format[start:])
  for i = arg; i < count; i = i + 1 {
    out.write_char(' ')
    out.write_string(render(i, ""))
  }
  out.to_string()
}

///|
/// Prefer the simplest literal whose delimiter does not need escaping.
fn inspect_string(str : String) -> String {
  let quote = if !str.contains_char('\'') {
    '\''
  } else if !str.contains_char('"') {
    '"'
  } else if !str.contains_char('\u0060') && !str.contains("${") {
    '\u0060'
  } else {
    '\''
  }
  let out = StringBuilder()
  out.write_char(quote)
  for c in str {
    match c {
      '\n' => out.write_string("\\n")
      '\r' => out.write_string("\\r")
      '\t' => out.write_string("\\t")
      '\u0008' => out.write_string("\\b")
      '\u000c' => out.write_string("\\f")
      '\\' => out.write_string("\\\\")
      _ if c == quote => {
        out.write_char('\\')
        out.write_char(c)
      }
      _ if c.to_int() < 32 || (c.to_int() >= 127 && c.to_int() < 160) => {
        out.write_string("\\x")
        out.write_string(c.to_int().to_string(radix=16).to_upper().pad_start(2, '0'))
      }
      _ => out.write_char(c)
    }
  }
  out.write_char(quote)
  out.to_string()
}
