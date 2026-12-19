///|
/// Arrange short array elements into columns. Terminal cell widths are provided
/// independently of strings so that ANSI escapes do not affect the layout.
/// A final "... more items" row is kept apart from the data columns.
fn inspect_rows(
  entries : FixedArray[String],
  widths : FixedArray[Int32],
  count : Int32,
  available : Double,
  compact : Double,
  numeric : Bool,
) -> FixedArray[String] {
  if count < 2 || count > entries.length() || count > widths.length() {
    return entries
  }
  let mut span = 2
  let mut total = 0.0
  for i in 0..<count {
    span = span.max(widths[i] + 2)
    total += widths[i].to_double() + 2.0
  }
  let cell = span.to_double()
  if cell * 3.0 >= available || (span > 8 && total <= 5.0 * cell) {
    return entries
  }
  // Bias the aspect ratio toward the average width when one element is
  // unusually wide. Cap horizontal density even for unbounded line lengths.
  let spread = (cell - total / entries.length().to_double()).sqrt()
  let weight = (cell - 3.0 - spread).max(1.0)
  let target = ((2.5 * count.to_double() / weight).sqrt() + 0.5).floor()
  let cols = target
    .min((available / cell).floor())
    .min(compact * 4.0)
    .min(15.0)
    .to_int()
  if cols < 2 {
    return entries
  }
  let widest = FixedArray::make(cols, 0)
  for i in 0..<count {
    let column = i % cols
    widest[column] = widest[column].max(widths[i])
  }
  let rows = (count + cols - 1) / cols
  let result = FixedArray::make(rows + entries.length() - count, "")
  for row in 0..<rows {
    let start = row * cols
    let stop = (start + cols).min(count)
    let line = StringBuilder()
    for i in start..<stop {
      let pad = widest[i - start] - widths[i]
      if numeric {
        for _ in 0..<pad {
          line.write_char(' ')
        }
      }
      line.write_string(entries[i])
      if i + 1 < stop {
        line.write_string(", ")
        if !numeric {
          for _ in 0..<pad {
            line.write_char(' ')
          }
        }
      }
    }
    result[row] = line.to_string()
  }
  for i in count..<entries.length() {
    result[rows + i - count] = entries[i]
  }
  result
}

///|
/// Node tracks rendered text independently at each indentation level. Once a
/// level passes the expansion limit, remaining siblings are inspected at
/// minimum depth. Check the remaining allowance before adding large strings.
fn inspect_budget() -> (Int32, Int32) -> Bool {
  let totals : Map[Int32, Int32] = Map([])
  fn(indent, size) {
    let previous = totals.get(indent).unwrap_or(0)
    if size > 0x08000000 - previous {
      return true
    }
    totals[indent] = previous + size
    false
  }
}

///|
extern "js" fn bind_inspect(
  rows : (FixedArray[String], FixedArray[Int32], Int32, Double, Double, Bool) -> FixedArray[
    String,
  ],
  budget : () -> (Int32, Int32) -> Bool,
) -> Unit =
  #| (inspectRows, inspectBudget) => {
  #|   Object.assign(globalThis.__nodeMbt.utilsCore, {inspectRows, inspectBudget});
  #| }
