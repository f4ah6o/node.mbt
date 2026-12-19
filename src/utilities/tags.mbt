///|
/// Preserve ECMAScript Unicode case folding (in particular U+0130 can
/// expand to two code points). Token positions stay in source code units.
extern "js" fn tag_lower(label : String) -> String =
  #| value => value.toLowerCase()

///|
fn tag_space(ch : UInt16) -> Bool {
  let n = ch.to_int()
  (n >= 9 && n <= 13) ||
  n == 32 ||
  n == 160 ||
  n == 0x1680 ||
  (n >= 0x2000 && n <= 0x200a) ||
  n == 0x2028 ||
  n == 0x2029 ||
  n == 0x202f ||
  n == 0x205f ||
  n == 0x3000 ||
  n == 0xfeff
}

///|
fn tag_validation(label : String) -> String {
  if label.is_empty() {
    return "must not be empty"
  }
  for index = 0; index < label.length(); index = index + 1 {
    if tag_space(label[index]) || "&|!()*".contains_code_unit(label[index]) {
      return "contains a forbidden character. Tags must not contain whitespace, operator characters (&, |, !, (, ), *), or be the reserved words 'and', 'or', or 'not'"
    }
  }
  match tag_lower(label) {
    "and" | "or" | "not" =>
      "must not be the reserved word 'and', 'or', or 'not'"
    _ => ""
  }
}

///|
/// Match a single tag with zero or more '*' runs. Only the most recent
/// wildcard needs a retry point. All other characters are literal.
fn tag_match(pattern : String, value : String) -> Bool {
  let mut cursor = 0
  let mut offset = 0
  let mut retry = -1
  let mut restart = 0
  while offset < value.length() {
    if cursor < pattern.length() && pattern[cursor] == '*' {
      cursor += 1
      restart = cursor
      retry = offset
    } else if cursor < pattern.length() && pattern[cursor] == value[offset] {
      cursor += 1
      offset += 1
    } else if retry >= 0 {
      retry += 1
      offset = retry
      cursor = restart
    } else {
      return false
    }
  }
  while cursor < pattern.length() && pattern[cursor] == '*' {
    cursor += 1
  }
  cursor == pattern.length()
}

///|
priv struct TagFilter {
  code : Array[String]
  error : String
}

///|
fn tag_error(message : String) -> TagFilter {
  { code: [], error: message, }
}

///|
fn tag_precedence(token : String) -> Int32 {
  match token {
    "or" => 1
    "and" => 2
    "not" => 3
    _ => 0
  }
}

///|
/// Compile once, then reuse the postfix program for every declaration.
/// Neither parsing nor evaluation needs a recursive call stack.
fn compile_tag_filter(expr : String) -> TagFilter {
  let tokens : Array[(String, Int32)] = []
  let mut i = 0
  while i < expr.length() {
    let start = i
    let ch = expr[i]
    i += 1
    if tag_space(ch) {
      continue
    }
    let token = if ch == '&' || ch == '|' {
      let op = if ch == '&' { "and" } else { "or" }
      if i == expr.length() || expr[i] != ch {
        let single = expr[start:i].to_owned()
        return tag_error(
          "unexpected '\{single}' at position \{start}; use '\{single}\{single}' or '\{op}'",
        )
      }
      i += 1
      op
    } else if ch == '!' {
      "not"
    } else if ch == '(' || ch == ')' {
      expr[start:i].to_owned()
    } else {
      while i < expr.length() &&
            !tag_space(expr[i]) &&
            !"&|!()".contains_code_unit(expr[i]) {
        i += 1
      }
      tag_lower(expr[start:i].to_owned())
    }
    tokens.push((token, start))
  }
  if tokens.is_empty() {
    return tag_error("must not be empty")
  }
  let code : Array[String] = []
  let operators : Array[String] = []
  let mut operand = true
  let mut depth = 0
  for entry in tokens {
    let (token, start) = entry
    if operand {
      match token {
        "and" | "or" | ")" => {
          let name = if token == ")" { "RPAREN" } else { token.to_upper() }
          return tag_error("unexpected token '\{name}' at position \{start}")
        }
        "(" => {
          depth += 1
          operators.push(token)
        }
        "not" => operators.push(token)
        _ => {
          code.push(token)
          operand = false
        }
      }
    } else if token == "and" || token == "or" {
      while operators.last() is Some(top) &&
            tag_precedence(top) >= tag_precedence(token) {
        code.push(operators.pop().unwrap())
      }
      operators.push(token)
      operand = true
    } else if token == ")" && depth > 0 {
      depth -= 1
      while operators.last() != Some("(") {
        code.push(operators.pop().unwrap())
      }
      ignore(operators.pop())
    } else if depth > 0 {
      return tag_error("expected ')' at position \{start}")
    } else {
      return tag_error("unexpected token at position \{start}")
    }
  }
  if operand {
    let (last, position) = tokens.last().unwrap()
    return match last {
      "not" => tag_error("expected operand after 'not' at position \{position}")
      "(" => tag_error("unmatched '(' at position \{position}")
      _ => tag_error("unexpected token 'EOF' at position \{i}")
    }
  }
  if depth > 0 {
    return tag_error("expected ')' at position \{i}")
  }
  while operators.pop() is Some(top) {
    code.push(top)
  }
  { code, error: "", }
}

///|
fn TagFilter::accept(self : TagFilter, labels : FixedArray[String]) -> Bool {
  let stack : Array[Bool] = []
  for op in self.code {
    match op {
      "and" | "or" => {
        let right = stack.pop().unwrap()
        let left = stack.pop().unwrap()
        stack.push(if op == "or" { left || right } else { left && right })
      }
      "not" => stack.push(!stack.pop().unwrap())
      _ => {
        let mut found = false
        for label in labels {
          if tag_match(op, label) {
            found = true
            break
          }
        }
        stack.push(found)
      }
    }
  }
  stack.last() == Some(true)
}

///|
extern "js" fn bind_tags(
  validation : (String) -> String,
  compile : (String) -> TagFilter,
  error : (TagFilter) -> String,
  accept : (TagFilter, FixedArray[String]) -> Bool,
) -> Unit =
  #| (tagValidation, compileTagFilter, tagError, acceptTags) => {
  #|   Object.assign(globalThis.__nodeMbt.testCore, { tagValidation, compileTagFilter, tagError, acceptTags });
  #| }

///|
fn install_tags() -> Unit {
  bind_tags(
    tag_validation,
    compile_tag_filter,
    filter => filter.error,
    TagFilter::accept,
  )
}
