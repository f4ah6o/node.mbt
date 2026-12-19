///|
/// QuickJS points at the opening parenthesis of an invocation. Look back
/// through the member expression, then use the matching closing parenthesis
/// to discard surrounding code on the same source line.
fn assertion_expression(text : String, offset : Int32) -> String {
  if offset < 1 || offset >= text.length() || text[offset] != '(' {
    return ""
  }
  let mut first = offset
  while first > 0 && " \t".contains_code_unit(text[first - 1]) {
    first -= 1
  }
  let mut brackets = 0
  while first > 0 {
    let ch = text[first - 1]
    if ch == ']' {
      brackets += 1
    } else if ch == '[' && brackets > 0 {
      brackets -= 1
    } else if brackets == 0 &&
      !(ch == '.' ||
      ch == '$' ||
      ch == '_' ||
      (ch >= 'A' && ch <= 'Z') ||
      (ch >= 'a' && ch <= 'z') ||
      (ch >= '0' && ch <= '9') ||
      ch.to_int() >= 128) {
      break
    }
    first -= 1
  }
  if first < offset && text[first] == '.' {
    first += 1
  }
  if first == offset || brackets != 0 {
    return ""
  }
  let mut pos = offset
  let mut depth = 0
  let mut delimiter = 0
  let mut escaped = false
  while pos < text.length() {
    let ch = text[pos]
    pos += 1
    if escaped {
      escaped = false
    } else if delimiter > 0 {
      if ch == '\\' {
        escaped = true
      } else if ch.to_int() == delimiter {
        delimiter = 0
      }
    } else if ch == '\'' || ch == '"' || ch == '\u0060' {
      delimiter = ch.to_int()
    } else if ch == '(' {
      depth += 1
    } else if ch == ')' {
      depth -= 1
      if depth == 0 {
        break
      }
    }
  }
  let out = StringBuilder()
  for c in text[first:pos].trim_end() {
    let code = c.to_int()
    if code < 32 || (code >= 127 && code < 160) {
      out.write_string("\\u")
      out.write_string(code.to_string(radix=16).pad_start(4, '0'))
    } else {
      out.write_char(c)
    }
  }
  out.to_string()
}

///|
extern "js" fn bind_expression(get : (String, Int32) -> String) -> Unit =
  #| get => { globalThis.__nodeMbt.utilsCore.expression = get; }
