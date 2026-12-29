///|
/// A format specifier consumes one argument, except %% and unknown specifiers.
/// The renderer is the only part that needs access to arbitrary JS values.
fn format_args(
  format : String,
  count : Int32,
  render : (Int32, String) -> String,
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
  inspect_delimited(str, quote, true)
}

///|
/// Symbol property names escape control characters like a single-quoted
/// string but do not include the surrounding quotes.
fn inspect_symbol(str : String) -> String {
  inspect_delimited(str, '\'', false)
}

///|
fn inspect_delimited(str : String, quote : Char, delimit : Bool) -> String {
  let out = StringBuilder()
  if delimit {
    out.write_char(quote)
  }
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
        out.write_string(
          c.to_int().to_string(radix=16).to_upper().pad_start(2, '0'),
        )
      }
      _ => out.write_char(c)
    }
  }
  if delimit {
    out.write_char(quote)
  }
  out.to_string()
}

///|
/// SGR foreground/background and text attributes use independent reset codes.
/// Restore an outer style after an inner span closes, except at the very end.
fn style_text(
  text : String,
  starts : FixedArray[String],
  ends : FixedArray[String],
) -> String {
  let prefix = StringBuilder()
  let suffix = StringBuilder()
  let mut body = text
  for i, start in starts {
    let open = "\u001b[\{start}m"
    let close = "\u001b[\{ends[i]}m"
    prefix.write_string(open)
    suffix.write_string("\u001b[\{ends[ends.length() - 1 - i]}m")
    let mut pos = 0
    let out = StringBuilder()
    while body[pos:].find(close) is Some(offset) {
      let after = pos + offset + close.length()
      if after == body.length() {
        break
      }
      out.write_view(body[pos:pos + offset])
      // SGR 22 clears both dim and bold. Reopening just one attribute
      // without first emitting the reset would keep both active.
      if ends[i] == "22" {
        out.write_string(close)
      }
      out.write_string(open)
      pos = after
    }
    if pos != 0 {
      out.write_view(body[pos:])
      body = out.to_string()
    }
  }
  prefix.to_string() + body + suffix.to_string()
}

///|
fn hex_color(style : String) -> String {
  let n = style.length()
  if (n != 4 && n != 7) || !style.has_prefix("#") {
    return ""
  }
  let step = if n == 4 { 1 } else { 2 }
  let rgb = StringBuilder()
  rgb.write_string("38;2")
  for pos = 1; pos < n; pos = pos + step {
    let a = hex_val(style[pos].to_int())
    let b = hex_val(style[pos + step - 1].to_int())
    if a < 0 || b < 0 {
      return ""
    }
    rgb.write_char(';')
    rgb.write_string((16 * a + b).to_string())
  }
  rgb.to_string()
}
