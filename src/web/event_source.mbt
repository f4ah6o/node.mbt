///|
/// The UTF-8 decoder may split a stream at any character boundary. Keep
/// only the current line and the fields of the yet undispatched event.
priv struct EventStream {
  mut line : StringBuilder
  mut skip_lf : Bool
  mut kind : String
  mut id : String
  mut retry : Int32
  data : Array[String]
}

///|
fn EventStream::new(id : String, retry : Int32) -> EventStream {
  { line: StringBuilder(), skip_lf: false, kind: "", id, retry, data: [], }
}

///|
fn EventStream::field(self : EventStream, line : String) -> Unit {
  let (name, value) = match line.split_once(":") {
    Some((name, rest)) => {
      // Strip exactly one optional space. Leading tabs and all later
      // whitespace are data.
      let value = if rest.has_prefix(" ") { rest[1:] } else { rest }
      (name.to_owned(), value.to_owned())
    }
    None => (line, "")
  }
  match name {
    "data" => self.data.push(value)
    "event" => self.kind = value
    "id" => if !value.contains("\u0000") { self.id = value }
    "retry" => {
      if value.is_empty() {
        return
      }
      let mut delay = 0
      for c in value {
        if !c.is_ascii_digit() {
          return
        }
        let digit = c.to_int() - 48
        if delay > (2147483647 - digit) / 10 {
          return
        }
        delay = delay * 10 + digit
      }
      self.retry = delay
    }
    _ => ()
  }
}

///|
/// Commit the event ID and retry time at a blank line, even when there
/// were no data fields. An incomplete event at EOF is never dispatched.
fn EventStream::feed(
  self : EventStream,
  text : String,
  emit : (String, String, String, Int32, Bool) -> Bool,
) -> Unit {
  for c in text {
    let skip = self.skip_lf && c == '\n'
    self.skip_lf = c == '\r'
    if skip {
      continue
    }
    if c != '\n' && c != '\r' {
      self.line.write_char(c)
      continue
    }
    let line = self.line.to_string()
    self.line = StringBuilder()
    if line.is_empty() {
      let kind = if self.kind.is_empty() { "message" } else { self.kind }
      let data = self.data.join("\n")
      let has_data = !self.data.is_empty()
      self.kind = ""
      self.data.clear()
      if !emit(kind, data, self.id, self.retry, has_data) {
        return
      }
    } else if !line.has_prefix(":") {
      self.field(line)
    }
  }
}

///|
extern "js" fn bind_event_stream(
  make : (String, Int32) -> EventStream,
  feed : (EventStream, String, (String, String, String, Int32, Bool) -> Bool) -> Unit,
) -> Unit =
  #| (make, feed) => { globalThis.__nodeMbt.webCore.eventStream = { make, feed }; }

///|
fn install_event_stream() -> Unit {
  bind_event_stream(EventStream::new, EventStream::feed)
}
