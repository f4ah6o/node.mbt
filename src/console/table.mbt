///|
/// Table cells arrive pre-inspected. Width is measured separately to account
/// for control sequences, combining marks, and wide terminal characters.
fn table(
  cells : FixedArray[FixedArray[String]],
  measure : (String) -> Int32,
) -> String {
  if cells.length() == 0 || cells[0].length() == 0 {
    return ""
  }
  let columns = cells[0].length()
  let widths = FixedArray::make(columns, 0)
  let lengths = FixedArray::makei(cells.length(), i => {
    FixedArray::makei(columns, j => {
      let width = measure(cells[i][j])
      if width > widths[j] {
        widths[j] = width
      }
      width
    })
  })
  let out = StringBuilder()
  fn edge(left : Char, joint : Char, right : Char) -> Unit {
    out.write_char(left)
    for j in 0..<columns {
      if j != 0 {
        out.write_char(joint)
      }
      for _ in 0..<(widths[j] + 2) {
        out.write_char('─')
      }
    }
    out.write_char(right)
  }
  edge('┌', '┬', '┐')
  for i in 0..<cells.length() {
    out.write_string("\n│")
    for j in 0..<columns {
      out.write_char(' ')
      out.write_string(cells[i][j])
      for _ in 0..<(widths[j] - lengths[i][j] + 1) {
        out.write_char(' ')
      }
      out.write_char('│')
    }
    if i == 0 {
      out.write_char('\n')
      edge('├', '┼', '┤')
    }
  }
  out.write_char('\n')
  edge('└', '┴', '┘')
  out.to_string()
}

///|
fn indent(text : String, prefix : String) -> String {
  if prefix.is_empty() {
    return text
  }
  let out = StringBuilder()
  out.write_string(prefix)
  let mut start = 0
  for i in 0..<text.length() {
    if text[i] == '\n' {
      out.write_view(text[start:i + 1])
      out.write_string(prefix)
      start = i + 1
    }
  }
  out.write_view(text[start:])
  out.to_string()
}

///|
extern "js" fn expose(
  table : (FixedArray[FixedArray[String]], (String) -> Int32) -> String,
  indent : (String, String) -> String,
) -> Unit =
  #| (table, indent) => {
  #|   globalThis.__nodeMbt.consoleCore = { table, indent };
  #| }

///|
pub fn install() -> Unit {
  expose(table, indent)
}

///|
test "headers, padding and separator remain for empty tables" {
  inspect(
    table([["A", "XY"]], s => s.length()),
    content=(
      #|┌───┬────┐
      #|│ A │ XY │
      #|├───┼────┤
      #|└───┴────┘
    ),
  )
  inspect(indent("one\ntwo\n", "  "), content="  one\n  two\n  ")
}

///|
test "measure a wide cell by its width on the terminal" {
  let result = table([["x"], ["月"]], s => if s == "月" { 2 } else { 1 })
  inspect(
    result,
    content=(
      #|┌────┐
      #|│ x  │
      #|├────┤
      #|│ 月 │
      #|└────┘
    ),
  )
}
