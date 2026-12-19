///|
/// parseEnv only examines the supplied text. In particular, variable
/// expansion and reads or writes of the process environment do not belong here.
fn parse_env(text : String, emit : (String, String) -> Unit) -> Unit {
  let input = text.replace_all(old="\r", new="")
  let mut cursor = 0
  while cursor < input.length() {
    let next = input[cursor:].find("\n").unwrap_or(input.length() - cursor) +
      cursor
    let line = input[cursor:next]
    cursor = next + 1
    guard line.split_once("=") is Some((name, value)) else { continue }
    let name = name.trim()
    if name.is_empty() || name.has_prefix("#") {
      continue
    }
    let name = name
      .strip_prefix("export ")
      .unwrap_or(name)
      .trim_start()
      .to_owned()
    let value = value.trim_start(chars=" \t")
    if !value.is_empty() && "\"'\u0060".contains_code_unit(value[0]) {
      let start = next - value.length() + 1
      if input[start:].find_code_unit(value[0]) is Some(offset) {
        let end = start + offset
        let quoted = input[start:end].to_owned()
        if value[0] == '"' {
          emit(name, quoted.replace_all(old="\\n", new="\n"))
        } else {
          emit(name, quoted)
        }
        cursor = end +
          input[end:].find("\n").unwrap_or(input.length() - end) +
          1
        continue
      }
    }
    let raw = value.before("#").unwrap_or(value)
    emit(name, raw.trim_end().to_owned())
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
