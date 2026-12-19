///|
/// Keep token offsets in UTF-16 code units while classifying Unicode
/// identifiers with the same Unicode tables as the guest JavaScript engine.
extern "js" fn pattern_id_width(
  text : String,
  pos : Int32,
  first : Bool,
) -> Int32 =
  #| (s, pos, first) => {
  #|   const ch = String.fromCodePoint(s.codePointAt(pos));
  #|   return (first ? /[$_\p{ID_Start}]/u : /[$_\u200c\u200d\p{ID_Continue}]/u).test(ch) ? ch.length : 0;
  #| }

///|
fn pattern_name_end(text : String, start : Int32) -> Int32 {
  let mut pos = start
  while pos < text.length() {
    let n = pattern_id_width(text, pos, pos == start)
    if n == 0 {
      break
    }
    pos += n
  }
  pos
}

///|
/// Nested captures inside a custom regexp would shift every subsequent
/// parameter's index. Permit noncapturing groups and lookarounds.
fn pattern_regex_end(text : String, start : Int32) -> Int32 {
  let mut pos = start + 1
  let mut depth = 1
  let mut in_set = false
  if pos >= text.length() || text[pos] == '?' {
    return -1
  }
  while pos < text.length() {
    let c = text[pos]
    if c.to_int() > 127 {
      return -1
    }
    pos += 1
    if c == '\\' {
      if pos == text.length() || text[pos].to_int() > 127 {
        return -1
      }
      pos += 1
    } else if c == '[' {
      in_set = true
    } else if c == ']' {
      in_set = false
    } else if !in_set && c == '(' {
      if pos == text.length() || text[pos] != '?' {
        return -1
      }
      depth += 1
    } else if !in_set && c == ')' {
      depth -= 1
      if depth == 0 {
        return if pos == start + 2 { -1 } else { pos }
      }
    }
  }
  -1
}

///|
/// Separators inside groups and IPv6 hosts are not component boundaries.
/// A question mark after a parameter modifies that parameter.
fn pattern_find(
  text : String,
  start : Int32,
  separators : String,
) -> (Int32, Int32) {
  let mut pos = start
  let mut group = 0
  let mut ipv6 = false
  let mut parameter = false
  while pos < text.length() {
    let escaped = text[pos] == '\\' && pos + 1 < text.length()
    let index = if escaped { pos + 1 } else { pos }
    let c = text[index]
    if !escaped && c == '(' {
      let end = pattern_regex_end(text, pos)
      if end < 0 {
        break
      }
      pos = end
      parameter = true
      continue
    }
    if !escaped && c == ':' {
      let end = pattern_name_end(text, pos + 1)
      if end > pos + 1 {
        parameter = true
        pos = end
        continue
      }
    }
    if !escaped && c == '{' {
      group += 1
    } else if !escaped && c == '}' {
      group -= 1
    } else if group == 0 && c == '[' {
      ipv6 = true
    } else if group == 0 && c == ']' {
      ipv6 = false
    } else if group == 0 &&
      !ipv6 &&
      separators.contains_code_unit(c) &&
      !(parameter && !escaped && c == '?') {
      return (pos, index + 1)
    }
    parameter = !escaped && (c == '*' || c == '}')
    pos = index + 1
  }
  (text.length(), text.length())
}

///|
fn pattern_authority(text : String, set : (String, String) -> Unit) -> Unit {
  let (at, after_at) = pattern_find(text, 0, "@")
  let mut start = 0
  if at < text.length() {
    let (colon, after_colon) = pattern_find(text, 0, ":")
    if colon < at {
      set("username", text[:colon].to_owned())
      set("password", text[after_colon:at].to_owned())
    } else {
      set("username", text[:at].to_owned())
    }
    start = after_at
  }
  let (colon, after_colon) = pattern_find(text, start, ":")
  set("hostname", text[start:colon].to_owned())
  set("port", text[after_colon:].to_owned())
}

///|
fn pattern_split(
  text : String,
  has_base : Bool,
  set : (String, String) -> Unit,
) -> Bool {
  let n = text.length()
  let (colon, after_colon) = pattern_find(text, 0, ":/?#")
  let absolute = colon < n && text[after_colon - 1] == ':'
  if !absolute && !has_base {
    return false
  }
  let mut start = 0
  let mut special = false
  let mut authority = false
  if absolute {
    let scheme = text[:colon].to_owned()
    set("protocol", scheme)
    special = is_special(scheme.to_lower() + ":")
    start = after_colon
    if text[start:].has_prefix("//") || special {
      authority = true
      if text[start:].has_prefix("//") {
        start += 2
      }
      let (end, _) = pattern_find(text, start, "/?#")
      pattern_authority(text[start:end].to_owned(), set)
      start = end
    } else {
      set("hostname", "")
      set("port", "")
    }
  }
  let (end, after) = pattern_find(text, start, "?#")
  if end > start || (absolute && !authority) {
    set("pathname", text[start:end].to_owned())
  } else if authority && end < n {
    set("pathname", if special { "/" } else { "" })
  } else if !absolute && start == n {
    set("pathname", "")
  }
  if end < n {
    if text[after - 1] == '?' {
      let (hash, after_hash) = pattern_find(text, after, "#")
      set("search", text[after:hash].to_owned())
      if hash < n {
        set("hash", text[after_hash:].to_owned())
      }
    } else {
      if end > start || absolute {
        set("search", "")
      }
      set("hash", text[after:].to_owned())
    }
  }
  true
}

///|
fn pattern_escape(text : String, regex : Bool) -> String {
  let special = if regex { "\\.+*?^${}()|[]/" } else { "\\+*?:{}()" }
  let out = StringBuilder()
  for c in text {
    if regex && "-:!#%&,;=@~".contains_char(c) {
      out.write_string("\\x" + c.to_int().to_string(radix=16))
      continue
    }
    if special.contains_char(c) {
      out.write_char('\\')
    }
    out.write_char(c)
  }
  out.to_string()
}

///|
fn pattern_literal(part : String, text : String) -> String? {
  if text.is_empty() {
    return Some("")
  }
  match part {
    "protocol" => {
      if text.any(c => {
          !(c.is_ascii_alphabetic() ||
          c.is_ascii_digit() ||
          "+-.".contains_char(c))
        }) {
        return None
      }
      Some(text.to_lower())
    }
    "username" | "password" => Some(percent_encode(text, "user"))
    "hostname" => {
      let value = pattern_clean(text)
      let end = value
        .find_by(c => "/\\?#".contains_char(c))
        .unwrap_or(value.length())
      canonical_host(value[:end].to_owned(), true)
    }
    "ipv6" =>
      if text.any(c => hex_val(c.to_int()) < 0 && !"[]:".contains_char(c)) {
        None
      } else {
        Some(text.to_lower())
      }
    "port" => {
      let value = pattern_clean(text)
      let end = value
        .find_by(c => !c.is_ascii_digit())
        .unwrap_or(value.length())
      guard end > 0 &&
        parse_int_part(value[:end], 10) is Some(port) &&
        port <= 65535U else {
        return None
      }
      Some(port.to_string())
    }
    "pathname" =>
      if text.has_prefix("/") {
        Some(url_path(text, "https:"))
      } else {
        let value = url_path("/-" + text, "https:")
        let start = if value.has_prefix("/-") { 2 } else { 1 }
        Some(value[start:].to_owned())
      }
    "search" => Some(percent_encode(text, "special"))
    "hash" => Some(percent_encode(text, "fragment"))
    _ => Some(percent_encode(text, "opaque"))
  }
}

///|
fn pattern_clean(text : String) -> String {
  text
  .replace_all(old="\t", new="")
  .replace_all(old="\r", new="")
  .replace_all(old="\n", new="")
}

///|
fn pattern_fixed(text : String, start : Int32, merge : Bool) -> (String, Int32) {
  let out = StringBuilder()
  let mut pos = start
  let mut mark = start
  while pos < text.length() {
    let c = text[pos]
    if c == '\\' && pos + 1 < text.length() {
      out.write_view(text[mark:pos])
      mark = pos + 1
      pos += 2
    } else if c == '{' && merge {
      let (body, end) = pattern_fixed(text, pos + 1, false)
      if body.is_empty() ||
        end >= text.length() ||
        text[end] != '}' ||
        !pattern_modifier(text, end + 1).is_empty() {
        break
      }
      out.write_view(text[mark:pos])
      out.write_string(body)
      pos = end + 1
      mark = pos
    } else if "\\+*?:{}()".contains_code_unit(c) {
      break
    } else {
      pos += 1
    }
  }
  out.write_view(text[mark:pos])
  (out.to_string(), pos)
}

///|
fn pattern_modifier(text : String, pos : Int32) -> String {
  if pos < text.length() && "*+?".contains_code_unit(text[pos]) {
    text[pos:pos + 1].to_owned()
  } else {
    ""
  }
}

///|
fn pattern_regexp_source(source : String) -> String {
  let escaped = StringBuilder()
  let mut skip = false
  let mut in_set = false
  for c in source {
    if skip {
      skip = false
    } else if c == '\\' {
      skip = true
    } else if c == '[' {
      in_set = true
    } else if c == ']' {
      in_set = false
    } else if !in_set && c == '/' {
      escaped.write_char('\\')
    }
    escaped.write_char(c)
  }
  escaped.to_string()
}

///|
fn pattern_group(
  prefix : String,
  suffix : String,
  expression : String,
  modifier : String,
) -> String {
  let before = pattern_escape(prefix, true)
  let after = pattern_escape(suffix, true)
  if modifier == "+" || modifier == "*" {
    let opt = if modifier == "*" { "?" } else { "" }
    let body = "(?:\{expression})(?:\{after}\{before}(?:\{expression}))*"
    "(?:\{before}(\{body})\{after})\{opt}"
  } else {
    "(?:\{before}(\{expression})\{after})\{modifier}"
  }
}

///|
/// Compile a URL component into an anchored regexp and ordered group keys.
/// Preserve a separate canonical pattern for the public component getters.
fn pattern_compile(
  part : String,
  text : String,
  capture : (String) -> Unit,
  finish : (String, String, Bool) -> Unit,
) -> Bool {
  let segment = match part {
    "hostname" | "ipv6" => "[^.]+?"
    "pathname" => "[^\\/]+?"
    _ => ".+?"
  }
  let regex = StringBuilder()
  let display = StringBuilder()
  let mut has_regex = false
  let mut pos = 0
  let mut unnamed = 0
  let mut after_parameter = false
  let names : Map[String, Bool] = Map([])
  while pos < text.length() {
    let (fixed, end) = pattern_fixed(text, pos, true)
    pos = end
    let mut prefix = ""
    let mut suffix = ""
    let mut literal = fixed
    let grouped = pos < text.length() && text[pos] == '{'
    if part == "pathname" &&
      !grouped &&
      pos < text.length() &&
      fixed.has_suffix("/") &&
      !(pos >= 2 && text[pos - 2] == '\\') {
      prefix = "/"
      literal = fixed[:fixed.length() - 1].to_owned()
    }
    guard pattern_literal(part, literal) is Some(literal) else { return false }
    if !literal.is_empty() || !prefix.is_empty() {
      after_parameter = false
    }
    regex.write_string(pattern_escape(literal, true))
    display.write_string(pattern_escape(literal, false))
    if pos == text.length() {
      break
    }
    if grouped {
      let (before, tail) = pattern_fixed(text, pos + 1, false)
      guard pattern_literal(part, before) is Some(value) else { return false }
      prefix = value
      pos = tail
      if pos >= text.length() {
        return false
      }
      if text[pos] == '}' {
        pos += 1
        let modifier = pattern_modifier(text, pos)
        pos += modifier.length()
        if prefix.is_empty() {
          continue
        }
        after_parameter = false
        let body = pattern_escape(prefix, true)
        let printed = pattern_escape(prefix, false)
        if modifier.is_empty() {
          regex.write_string(body)
          display.write_string(printed)
        } else {
          regex.write_string("(?:\{body})\{modifier}")
          display.write_string("{\{printed}}\{modifier}")
        }
        continue
      }
    }
    let named = text[pos] == ':'
    let name = if named {
      let end = pattern_name_end(text, pos + 1)
      if end == pos + 1 {
        return false
      }
      let id = text[pos + 1:end].to_owned()
      pos = end
      id
    } else {
      unnamed += 1
      (unnamed - 1).to_string()
    }
    if names.contains(name) {
      return false
    }
    names[name] = true
    let source = if pos < text.length() && text[pos] == '(' {
      let tail = pattern_regex_end(text, pos)
      if tail < 0 {
        return false
      }
      let body = text[pos + 1:tail - 1].to_owned()
      pos = tail
      body
    } else if named {
      segment
    } else if text[pos] == '*' {
      pos += 1
      ".*"
    } else {
      return false
    }
    if source != segment && source != ".*" {
      has_regex = true
    }
    if grouped {
      let (after, tail) = pattern_fixed(text, pos, false)
      if tail == text.length() || text[tail] != '}' {
        return false
      }
      guard pattern_literal(part, after) is Some(value) else { return false }
      suffix = value
      pos = tail + 1
    }
    let modifier = pattern_modifier(text, pos)
    pos += modifier.length()
    capture(name)
    regex.write_string(
      pattern_group(prefix, suffix, pattern_regexp_source(source), modifier),
    )
    let mut look = pos
    while text[look:].has_prefix("{}") {
      look += 2
      look += pattern_modifier(text, look).length()
    }
    let mut follow = look
    if follow + 1 < text.length() && text[follow] == '\\' {
      follow += 1
    }
    let plain = named && source == segment
    let next_group = if text[look:].has_prefix("{(") {
      let tail = pattern_regex_end(text, look + 1)
      tail > 0 && tail < text.length() && text[tail] == '}'
    } else {
      false
    }
    let ambiguous = plain &&
      modifier.is_empty() &&
      follow < text.length() &&
      (
        pattern_id_width(text, follow, false) > 0 ||
        text[look] == '(' ||
        text[look] == '*' ||
        next_group
      )
    let braces = ambiguous ||
      !suffix.is_empty() ||
      (!prefix.is_empty() && !(part == "pathname" && prefix == "/")) ||
      (part == "pathname" && literal.has_suffix("/") && prefix.is_empty())
    if braces {
      display.write_char('{')
    }
    display.write_string(pattern_escape(prefix, false))
    if named {
      display.write_string(":" + name)
      if source != segment {
        display.write_string("(\{source})")
      }
    } else {
      display.write_string(
        if source == ".*" && (!after_parameter || braces) {
          "*"
        } else {
          "(\{source})"
        },
      )
    }
    if plain && !suffix.is_empty() && pattern_id_width(suffix, 0, false) > 0 {
      display.write_char('\\')
    }
    display.write_string(pattern_escape(suffix, false))
    if braces {
      display.write_char('}')
    }
    display.write_string(modifier)
    after_parameter = modifier.is_empty()
  }
  finish(display.to_string(), "^(?:" + regex.to_string() + ")$", has_regex)
  true
}

///|
extern "js" fn bind_pattern(
  split : (String, Bool, (String, String) -> Unit) -> Bool,
  compile : (String, String, (String) -> Unit, (String, String, Bool) -> Unit) -> Bool,
  escape : (String, Bool) -> String,
) -> Unit =
  #| (split, compile, escape) => { globalThis.__nodeMbt.utilsCore.pattern = { split, compile, escape }; }
