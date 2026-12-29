///|
/// Multiline commands occupy one history entry. The newest line comes first
/// and a carriage return separates older lines within the same record.
fn reverse_lines(
  text : String,
  delimiter : String,
  separator : String,
) -> String {
  if !text.contains(delimiter) {
    return text
  }
  let parts = text.split(delimiter).to_array()
  let output : Array[String] = []
  for i = parts.length() - 1; i >= 0; i = i - 1 {
    output.push(parts[i].to_owned())
  }
  output.join(separator)
}

///|
fn history_record(text : String) -> String {
  reverse_lines(text, "\n", "\r")
}

///|
fn history_line(text : String) -> String {
  reverse_lines(text, "\r", "\n")
}

///|
/// Read physical lines independently of the platform line ending. Do not
/// deduplicate here: interactive duplicate removal only applies to new input.
fn history_file(contents : String, limit : Int32) -> FixedArray[String] {
  let records : Array[String] = []
  for line in contents.split("\n") {
    if records.length() >= limit {
      break
    }
    let end = if line.has_suffix("\r") {
      line.length() - 1
    } else {
      line.length()
    }
    if end > 0 {
      records.push(line[:end].to_owned())
    }
  }
  FixedArray::makei(records.length(), i => records[i])
}

///|
/// Both ends of the search range represent the original partial line. A
/// further move past either end should leave the terminal display untouched.
fn history_move(
  entries : FixedArray[String],
  start : Int32,
  step : Int32,
  prefix : String,
  current : String,
) -> Int32 {
  let mut i = start + step
  while i >= 0 && i < entries.length() {
    if entries[i] != current && entries[i].has_prefix(prefix) {
      break
    }
    i += step
  }
  i
}

///|
extern "js" fn bind_history(
  encode : (String) -> String,
  decode : (String) -> String,
  parse : (String, Int32) -> FixedArray[String],
  navigate : (FixedArray[String], Int32, Int32, String, String) -> Int32,
) -> Unit =
  #| (historyRecord, historyLine, historyFile, historyMove) => Object.assign(
  #|   globalThis.__nodeMbt.readlineCore,{ historyRecord, historyLine, historyFile, historyMove })

///|
fn install_history() -> Unit {
  bind_history(history_record, history_line, history_file, history_move)
}

///|
test "history preserves empty lines, duplicate records and non-ASCII text" {
  inspect(history_record("a\n\n日本語"), content="日本語\r\ra")
  inspect(history_line("日本語\r\ra"), content="a\n\n日本語")
  let lines = history_file("first\r\n\nfirst\nb\ra\ntail", 3)
  inspect(lines.length(), content="3")
  inspect(lines[1], content="first")
  inspect(lines[2], content="b\ra")
}

///|
test "prefix navigation reaches both ends and skips nonmatching records" {
  let rows : FixedArray[String] = ["ab", "ba", "abc"]
  inspect(history_move(rows, -1, 1, "ab", ""), content="0")
  inspect(history_move(rows, -1, 1, "ab", rows[0]), content="2")
  inspect(history_move(rows, 0, 1, "ab", ""), content="2")
  inspect(history_move(rows, 2, 1, "ab", ""), content="3")
  inspect(history_move(rows, 3, -1, "ba", ""), content="1")
  inspect(history_move(rows, 1, -1, "ba", ""), content="-1")
}
