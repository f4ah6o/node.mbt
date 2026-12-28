///|
/// Read only the supplied text. The caller decides whether to install any
/// entries into an environment. No expansion or evaluation is performed.
fn parse_env(text : String, emit : (String, String) -> Unit) -> Unit {
  let input = text.replace_all(old="\r", new="")
  let whitespace = " \t\n"
  let mut rest = input.trim(chars=whitespace)
  while !rest.is_empty() {
    let line_end = rest.find("\n").unwrap_or(rest.length())
    let next = if line_end == rest.length() { line_end } else { line_end + 1 }
    let line = rest[:line_end]
    if line.is_empty() || line.has_prefix("#") {
      rest = rest[next:]
      continue
    }
    guard line.split_once("=") is Some((raw_key, _)) else {
      rest = rest[next:].trim_start(chars=whitespace)
      continue
    }
    rest = rest[raw_key.length() + 1:]
    let key = raw_key.trim(chars=whitespace)
    // An immediate newline or EOF completes the assignment before
    // processing the export prefix or consuming a following blank line.
    if rest.is_empty() || rest.has_prefix("\n") {
      emit(key.to_owned(), "")
      continue
    }
    rest = rest.trim_start(chars=whitespace)
    if key.is_empty() {
      continue
    }
    let name = key.strip_prefix("export ").unwrap_or(key)
      .trim_start(chars=whitespace)
      .to_owned()
    if rest.is_empty() {
      emit(name, "")
      break
    }
    let quote = rest[0]
    if "\"'\u0060".contains_code_unit(quote) {
      if rest[1:].find_code_unit(quote) is Some(length) {
        let value = rest[1:length + 1].to_owned()
        if quote == '"' {
          emit(name, value.replace_all(old="\\n", new="\n"))
        } else {
          emit(name, value)
        }
        rest = rest[length + 2:]
        // Ignore everything between the end quote and the next line.
        let end = rest.find("\n").unwrap_or(rest.length())
        rest = if end < rest.length() { rest[end + 1:] } else { rest[end:] }
        continue
      }
    }
    let end = rest.find("\n").unwrap_or(rest.length())
    let value = rest[:end]
    if "\"'\u0060".contains_code_unit(quote) {
      // An unterminated quote keeps the literal prefix and any '#'.
      emit(name, value.to_owned())
    } else {
      let literal = value.before("#").unwrap_or(value)
      emit(name, literal.trim_end(chars=whitespace).to_owned())
    }
    rest = rest[end:].trim_start(chars=whitespace)
  }
}

///|
fn invalid_mime_char(input : String, parameter : Bool) -> Int32 {
  for offset, ch in input {
    if parameter {
      let code = ch.to_int()
      if (code < 32 && code != 9) || code == 127 || code > 255 {
        return offset
      }
    } else if !(ch.is_ascii_alphabetic() ||
      ch.is_ascii_digit() ||
      "!#$%&'*+-.^_\u0060|~".contains_char(ch)) {
      return offset
    }
  }
  -1
}

///|
/// A quoted string can contain both semicolons and backslash escapes, so
/// simply splitting the header on semicolons would lose parameter boundaries.
fn parse_mime_params(text : String, emit : (String, String) -> Unit) -> Unit {
  let mut cursor = 0
  while cursor < text.length() {
    while cursor < text.length() && " \t\r\n;".contains_code_unit(text[cursor]) {
      cursor += 1
    }
    let start = cursor
    while cursor < text.length() && text[cursor] != ';' && text[cursor] != '=' {
      cursor += 1
    }
    if cursor == text.length() {
      break
    }
    if text[cursor] == ';' {
      continue
    }
    let name = text[start:cursor].to_owned()
    cursor += 1
    let quoted = cursor < text.length() && text[cursor] == '"'
    let value = if quoted {
      cursor += 1
      let out = StringBuilder()
      while cursor < text.length() {
        if text[cursor] == '"' {
          cursor += 1
          break
        }
        if text[cursor] == '\\' && cursor + 1 < text.length() {
          cursor += 1
        }
        out.write_view(text[cursor:cursor + 1])
        cursor += 1
      }
      while cursor < text.length() && text[cursor] != ';' {
        cursor += 1
      }
      out.to_string()
    } else {
      let start = cursor
      while cursor < text.length() && text[cursor] != ';' {
        cursor += 1
      }
      text[start:cursor].trim_end(chars=" \t\r\n").to_owned()
    }
    if !name.is_empty() &&
      (quoted || !value.is_empty()) &&
      invalid_mime_char(name, false) == -1 &&
      invalid_mime_char(value, true) == -1 {
      emit(name.to_lower(), value)
    }
  }
}

///|
fn mime_value(value : String) -> String {
  if !value.is_empty() && invalid_mime_char(value, false) == -1 {
    value
  } else {
    "\"" +
    value.replace_all(old="\\", new="\\\\").replace_all(old="\"", new="\\\"") +
    "\""
  }
}

///|
extern "js" fn bind_metadata(
  env : (String, (String, String) -> Unit) -> Unit,
  params : (String, (String, String) -> Unit) -> Unit,
  invalid : (String, Bool) -> Int32,
  value : (String) -> String,
) -> Unit =
  #| (parseEnv, mimeParams, invalidMime, mimeValue) => {
  #|   Object.assign(globalThis.__nodeMbt.utilsCore,
  #|     { parseEnv, mimeParams, invalidMime, mimeValue });
  #| }
