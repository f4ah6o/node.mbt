///|
/// QuickJS is the authority on grammar. This scan only chooses the evaluation
/// mode and whether a rejected, incomplete input should keep the prompt open.
priv struct Scan {
  async_input : Bool
  pending : Bool
  invalid : Bool
}

///|
fn space(code : Int32) -> Bool {
  code == 32 || (code >= 9 && code <= 13) || code == 0xa0 || code == 0xfeff
}

///|
fn ident(code : Int32) -> Bool {
  (code >= 97 && code <= 122) ||
  (code >= 65 && code <= 90) ||
  (code >= 48 && code <= 57) ||
  code == 95 ||
  code == 36 ||
  code >= 128
}

///|
fn operator(code : Int32) -> Bool {
  match code {
    33
    | 37
    | 38
    | 42
    | 43
    | 44
    | 45
    | 46
    | 47
    | 58
    | 60
    | 61
    | 62
    | 63
    | 94
    | 124
    | 126 => true
    _ => false
  }
}

///|
fn scan(text : String) -> Scan {
  let mut i = 0
  let mut quote = 0
  let mut line_comment = false
  let mut block_comment = false
  let mut last = 0
  let mut invalid = false
  let mut async_input = false
  let stack : Array[Int32] = []
  while i < text.length() {
    let ch = text[i].to_int()
    let next = if i + 1 < text.length() { text[i + 1].to_int() } else { 0 }
    i += 1
    if line_comment {
      if ch == 10 || ch == 13 {
        line_comment = false
      }
      continue
    }
    if block_comment {
      if ch == 42 && next == 47 {
        block_comment = false
        i += 1
      }
      continue
    }
    if quote != 0 {
      if ch == 92 {
        i += 1
      } else if ch == quote {
        quote = 0
      } else if (ch == 10 || ch == 13) && quote != 96 {
        invalid = true
      }
      continue
    }
    if space(ch) {
      continue
    }
    if ch == 47 && next == 47 {
      line_comment = true
      i += 1
      continue
    }
    if ch == 47 && next == 42 {
      block_comment = true
      i += 1
      continue
    }
    if ident(ch) {
      let begin = i - 1
      while i < text.length() && ident(text[i].to_int()) {
        i += 1
      }
      if i - begin == 5 && last != 46 && text[begin:i] == "await" {
        async_input = true
      }
    } else {
      match ch {
        34 | 39 | 96 => quote = ch
        40 => stack.push(41)
        91 => stack.push(93)
        123 => stack.push(125)
        41 | 93 | 125 => if stack.pop() != Some(ch) { invalid = true }
        _ => ()
      }
    }
    last = ch
  }
  let pending = block_comment ||
    quote == 96 ||
    !stack.is_empty() ||
    operator(last)
  { async_input, pending, invalid, }
}

///|
fn continuation(text : String, error : String) -> Bool {
  let info = scan(text)
  !info.invalid &&
  (
    info.pending ||
    error.contains("unexpected end of") ||
    error.contains("unexpected token in expression: ''")
  )
}

///|
fn command_end(line : String) -> Int32 {
  if line.length() < 2 || line[0] != 46 || (line[1] >= 48 && line[1] <= 57) {
    return 0
  }
  let mut i = 1
  while i < line.length() && !space(line[i].to_int()) {
    i += 1
  }
  i
}

///|
priv struct Session {
  mut buffer : String
  mut busy : Bool
  queued : @deque.Deque[String]
}

///|
fn session() -> Session {
  { buffer: "", busy: false, queued: @deque.Deque([]), }
}

///|
fn Session::submit(self : Session, line : String) -> Bool {
  if self.busy {
    self.queued.push_back(line)
    return false
  }
  self.busy = true
  true
}

///|
fn Session::finish(self : Session) -> Bool {
  self.busy = false
  !self.queued.is_empty()
}

///|
extern "js" fn expose(
  create : () -> Session,
  async_input : (String) -> Bool,
  continuation : (String, String) -> Bool,
  command_end : (String) -> Int32,
  submit : (Session, String) -> Bool,
  finish : (Session) -> Bool,
  take : (Session) -> String,
  pending : (Session) -> String,
  save : (Session, String) -> Unit,
) -> Unit =
  #| (create, asyncInput, continuation, commandEnd, submit, finish, take, pending, save) => {
  #|   globalThis.__nodeMbt.replCore = {
  #|     create, asyncInput, continuation, commandEnd, submit, finish, take, pending, save,
  #|   };
  #| }

///|
pub fn install() -> Unit {
  expose(
    session,
    text => scan(text).async_input,
    continuation,
    command_end,
    Session::submit,
    Session::finish,
    state => state.queued.remove(0),
    state => state.buffer,
    (state, line) => state.buffer = line,
  )
  bind_completion(completion, editor_prefix, editor_indent)
}

///|
test "comments and quoted delimiters do not force continuation" {
  inspect(scan("const s = 'await (' // [").pending, content="false")
  inspect(scan("const s = 'await (' // [").async_input, content="false")
  inspect(scan("let value = await fn()").async_input, content="true")
  inspect(continuation("function test() {", ""), content="true")
  inspect(continuation("(]", ""), content="false")
  inspect(command_end(".5 + 1"), content="0")
  inspect(command_end(".save file.js"), content="5")
}

///|
test "queued input waits for an outstanding evaluation" {
  let state = session()
  inspect(state.submit("first"), content="true")
  inspect(state.submit("next"), content="false")
  inspect(state.finish(), content="true")
  inspect(state.queued.remove(0), content="next")
}
