///|
/// Parse the side-effect-free subset used in property completion. The result
/// is a postfix expression, never a script. Calling functions, assignments,
/// and substitutions in template literals are not part of this grammar.
priv struct Completion {
  text : String
  mut pos : Int32
  program : Array[String]
}

///|
fn Completion::peek(self : Completion) -> Int32 {
  while self.pos < self.text.length() {
    let ch = self.text[self.pos].to_int()
    if !space(ch) {
      return ch
    }
    self.pos += 1
  }
  -1
}

///|
fn Completion::name(self : Completion, root : Bool) -> Bool {
  let ch = self.peek()
  if !ident(ch) || (ch >= 48 && ch <= 57) || ch >= 128 {
    return false
  }
  let begin = self.pos
  while self.pos < self.text.length() {
    let c = self.text[self.pos].to_int()
    if !ident(c) || c >= 128 {
      break
    }
    self.pos += 1
  }
  let name = self.text[begin:self.pos].to_owned()
  self.program.push((if root { "$" } else { "'" }) + name)
  true
}

///|
fn Completion::quoted(self : Completion, delimiter : Int32) -> Bool {
  self.pos += 1
  let begin = self.pos
  while self.pos < self.text.length() {
    let c = self.text[self.pos].to_int()
    if c == delimiter {
      self.program.push("'" + self.text[begin:self.pos].to_owned())
      self.pos += 1
      return true
    }
    if c == 92 ||
      c == 10 ||
      c == 13 ||
      (
        delimiter == 96 &&
        c == 36 &&
        self.pos + 1 < self.text.length() &&
        self.text[self.pos + 1] == '{'
      ) {
      return false
    }
    self.pos += 1
  }
  false
}

///|
fn Completion::expression(
  self : Completion,
  depth : Int32,
  minimum : Int32,
) -> Bool {
  if depth > 48 {
    return false
  }
  let start = self.peek()
  if start == 40 {
    self.pos += 1
    if !self.expression(depth + 1, 0) || self.peek() != 41 {
      return false
    }
    self.pos += 1
  } else if start == 39 || start == 34 || start == 96 {
    if !self.quoted(start) {
      return false
    }
  } else if start >= 48 && start <= 57 {
    let begin = self.pos
    while self.pos < self.text.length() &&
          self.text[self.pos] >= '0' &&
          self.text[self.pos] <= '9' {
      self.pos += 1
    }
    self.program.push("#" + self.text[begin:self.pos].to_owned())
  } else if !self.name(true) {
    return false
  }
  while true {
    let ch = self.peek()
    if ch == 46 ||
      (
        ch == 63 &&
        self.pos + 1 < self.text.length() &&
        self.text[self.pos + 1] == '.'
      ) {
      self.pos += if ch == 63 { 2 } else { 1 }
      if !self.name(false) {
        return false
      }
      self.program.push(".")
    } else if ch == 91 {
      self.pos += 1
      if !self.expression(depth + 1, 0) || self.peek() != 93 {
        return false
      }
      self.pos += 1
      self.program.push(".")
    } else if ch == 63 && minimum == 0 {
      self.pos += 1
      if !self.expression(depth + 1, 0) || self.peek() != 58 {
        return false
      }
      self.pos += 1
      if !self.expression(depth + 1, 0) {
        return false
      }
      self.program.push("?")
    } else {
      let priority = match ch {
        60 | 62 => 1
        43 | 45 => 2
        42 | 47 => 3
        _ => -1
      }
      if priority < minimum {
        break
      }
      let offset = self.pos
      self.pos += 1
      if !self.expression(depth + 1, priority + 1) {
        return false
      }
      self.program.push(self.text[offset:offset + 1].to_owned())
    }
  }
  true
}

///|
fn completion(text : String) -> FixedArray[String] {
  let parser : Completion = { text, pos: 0, program: [], }
  if !parser.expression(0, 0) || parser.peek() != -1 {
    return []
  }
  FixedArray::makei(parser.program.length(), i => parser.program[i])
}

///|
/// In editor mode a completion inserts just the common prefix. A separator
/// between independent groups prevents a partial insertion across groups.
fn editor_prefix(items : FixedArray[String]) -> String {
  if items.length() == 0 {
    return ""
  }
  let first = items[0]
  let mut size = first.length()
  for candidate in items {
    let mut i = 0
    while i < size && i < candidate.length() && first[i] == candidate[i] {
      i += 1
    }
    size = i
    if size == 0 {
      return ""
    }
  }
  first[:size].to_owned()
}

///|
fn editor_indent(line : String) -> String {
  let mut i = 0
  while i < line.length() && space(line[i].to_int()) {
    i += 1
  }
  line[:i].to_owned()
}

///|
extern "js" fn bind_completion(
  compile : (String) -> FixedArray[String],
  prefix : (FixedArray[String]) -> String,
  indent : (String) -> String,
) -> Unit =
  #| (completion, editorPrefix, editorIndent) => {
  #|   Object.assign(globalThis.__nodeMbt.replCore, { completion, editorPrefix, editorIndent });
  #| }

///|
test "editor prefixes stop at a separator and indentation is preserved" {
  assert_eq(editor_prefix(["Uint8Array", "Uint16Array"]), "Uint")
  assert_eq(editor_prefix(["TypeError", "", "TypedArray"]), "")
  assert_eq(editor_prefix(["console.log"]), "console.log")
  assert_eq(editor_indent("  let n = 0"), "  ")
  assert_eq(editor_indent("  \t "), "  \t ")
}

///|
test "computed-property completion never emits calls or setters" {
  let items = completion("obj[lookup['foo ' + 'key']].bar")
  inspect(items.length(), content="9")
  inspect(items[4], content="+")
  inspect(items[8], content=".")
  inspect(completion("obj[getKey()]").length(), content="0")
  inspect(completion("item[key = 1]").length(), content="0")
  inspect(completion("obj[`foo${key}`]").length(), content="0")
}
