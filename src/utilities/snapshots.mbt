///|
/// Snapshot files look like CommonJS, but the generated format is a small
/// data language. Parse it without executing code or template expressions.
fn snapshot_string(text : String, start : Int32) -> (String, Int32)? {
  let out = StringBuilder()
  let mut pos = start
  let mut mark = start
  while pos < text.length() {
    let c = text[pos]
    if c == '\u0060' {
      out.write_view(text[mark:pos])
      return Some((out.to_string(), pos + 1))
    }
    if c == '$' && pos + 1 < text.length() && text[pos + 1] == '{' {
      return None
    }
    if c == '\\' {
      out.write_view(text[mark:pos])
      pos += 1
      guard pos < text.length() else { return None }
      let unit = match text[pos] {
        'n' => 10
        'r' => 13
        'b' => 8
        'f' => 12
        't' => 9
        '"' | '\\' | '/' | '$' | '\u0060' => text[pos].to_int()
        'u' => {
          // Snapshot names can contain JSON-escaped lone surrogates.
          guard pos + 4 < text.length() else { return None }
          let mut value = 0
          for _ in 0..<4 {
            pos += 1
            let digit = hex_val(text[pos].to_int())
            guard digit >= 0 else { return None }
            value = value * 16 + digit
          }
          value
        }
        _ => return None
      }
      out.write_string(snapshot_unit(unit))
      mark = pos + 1
    }
    pos += 1
  }
  None
}

///|
fn snapshot_read(text : String, emit : (String, String) -> Unit) -> Bool {
  let mut pos = 0
  while pos < text.length() {
    if " \t\n\r".contains_code_unit(text[pos]) {
      pos += 1
      continue
    }
    if !text[pos:].has_prefix("exports[\u0060") {
      return false
    }
    guard snapshot_string(text, pos + 9) is Some((name, tail)) else {
      return false
    }
    if !text[tail:].has_prefix("] = \u0060") {
      return false
    }
    guard snapshot_string(text, tail + 5) is Some((body, end)) else {
      return false
    }
    if end == text.length() || text[end] != ';' {
      return false
    }
    emit(name, body)
    pos = end + 1
  }
  true
}

///|
fn snapshot_quote(text : String) -> String {
  let out = StringBuilder()
  let mut mark = 0
  for i in 0..<text.length() {
    let c = text[i]
    if c == '\\' ||
      c == '\u0060' ||
      (c == '$' && i + 1 < text.length() && text[i + 1] == '{') {
      out.write_view(text[mark:i])
      out.write_char('\\')
      mark = i
    }
  }
  out.write_view(text[mark:])
  out.to_string()
}

///|
extern "js" fn snapshot_unit(unit : Int32) -> String =
  #| (unit) => String.fromCharCode(unit)

///|
/// Encoded values are also used for comparing an existing snapshot.
fn snapshot_line(key : String, content : String) -> String {
  "exports[\u0060\{key}\u0060] = \u0060\{content}\u0060;\n"
}

///|
fn snapshot_entry(name : String, value : String) -> String {
  snapshot_line(snapshot_quote(name), snapshot_quote(value))
}

///|
extern "js" fn bind_snapshots(
  read : (String, (String, String) -> Unit) -> Bool,
  entry : (String, String) -> String,
  quote : (String) -> String,
  line : (String, String) -> String,
) -> Unit =
  #| (read, entry, quote, line) => { globalThis.__nodeMbt.testCore.snapshots = { read, entry, quote, line }; }
