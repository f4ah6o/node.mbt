///|
/// Source Map v3 encodes the generated column as a delta on the current
/// line. The source, original position and symbol deltas carry across lines,
/// but start over at each section in an index map.
priv struct MapCursor {
  text : String
  mut offset : Int32
}

///|
fn MapCursor::peek(self : MapCursor) -> Int32 {
  if self.offset < self.text.length() {
    self.text[self.offset].to_int()
  } else {
    -1
  }
}

///|
fn MapCursor::separator(self : MapCursor) -> Bool {
  let code = self.peek()
  code == 44 || code == 59
}

///|
fn MapCursor::read_delta(self : MapCursor) -> Int32 {
  let mut value = 0U
  let mut shift = 0
  while self.offset < self.text.length() && !self.separator() {
    let code = self.peek()
    self.offset += 1
    let digit = if code >= 65 && code <= 90 {
      code - 65
    } else if code >= 97 && code <= 122 {
      code - 71
    } else if code >= 48 && code <= 57 {
      code + 4
    } else if code == 43 {
      62
    } else if code == 47 {
      63
    } else {
      0
    }
    value = value | ((digit & 31).reinterpret_as_uint() << shift)
    if digit < 32 {
      break
    }
    shift = (shift + 5) & 31
  }
  let magnitude = (value >> 1).reinterpret_as_int()
  if (value & 1U) == 0U {
    magnitude
  } else if magnitude == 0 {
    // The otherwise unused negative-zero encoding represents INT32_MIN.
    -2147483648
  } else {
    -magnitude
  }
}

///|
priv struct MapPoint {
  line : Int32
  column : Int32
  order : Int32
  section : Int32
  source : Int32
  source_line : Int32
  source_column : Int32
  name : Int32
}

///|
priv struct SourceIndex {
  points : Array[MapPoint]
  mut sorted : Bool
}

///|
fn source_index() -> SourceIndex {
  { points: [], sorted: true, }
}

///|
fn SourceIndex::decode(
  self : SourceIndex,
  section : Int32,
  line_offset : Int32,
  column_offset : Int32,
  text : String,
) -> Unit {
  let cursor : MapCursor = { text, offset: 0, }
  let mut line = line_offset
  let mut column = column_offset
  let mut source = 0
  let mut source_line = 0
  let mut source_column = 0
  let mut name = 0
  while cursor.offset < text.length() {
    match cursor.peek() {
      59 => {
        cursor.offset += 1
        line += 1
        column = 0
        continue
      }
      44 => {
        cursor.offset += 1
        continue
      }
      _ => ()
    }
    column += cursor.read_delta()
    let mapped = !cursor.separator()
    let mut symbol = -1
    if mapped {
      source += cursor.read_delta()
      source_line += cursor.read_delta()
      source_column += cursor.read_delta()
      if !cursor.separator() {
        name += cursor.read_delta()
        symbol = name
      }
    }
    if self.points.last() is Some(prev) &&
      (prev.line > line || (prev.line == line && prev.column > column)) {
      self.sorted = false
    }
    self.points.push({
      line,
      column,
      order: self.points.length(),
      section: if mapped {
        section
      } else {
        -1
      },
      source,
      source_line,
      source_column,
      name: symbol,
    })
  }
}

///|
/// Select the last generated location <= the requested pair. Duplicate
/// offsets retain declaration order, even when sections require sorting.
fn SourceIndex::lookup(
  self : SourceIndex,
  line : Int32,
  column : Int32,
) -> FixedArray[Int32] {
  if !self.sorted {
    self.points.sort_by((a, b) => {
      if a.line != b.line {
        a.line.compare(b.line)
      } else if a.column != b.column {
        a.column.compare(b.column)
      } else {
        a.order.compare(b.order)
      }
    })
    self.sorted = true
  }
  let mut start = 0
  let mut end = self.points.length()
  while start < end {
    let mid = start + (end - start) / 2
    let p = self.points[mid]
    if p.line > line || (p.line == line && p.column > column) {
      end = mid
    } else {
      start = mid + 1
    }
  }
  if start == 0 {
    return []
  }
  let p = self.points[start - 1]
  [
    p.line,
    p.column,
    p.section,
    p.source,
    p.source_line,
    p.source_column,
    p.name,
  ]
}

///|
fn source_line_lengths(text : String) -> FixedArray[Int32] {
  let result : Array[Int32] = []
  let mut start = 0
  for i = 0; i < text.length(); i = i + 1 {
    match text[i].to_int() {
      10 | 0x2028 | 0x2029 => {
        result.push(i - start)
        start = i + 1
      }
      _ => ()
    }
  }
  result.push(text.length() - start)
  FixedArray::makei(result.length(), i => result[i])
}

///|
/// Recognize the last line-comment directive, ignoring quoted text and
/// block comments. V8 requires one space or tab after # or @.
fn source_directive(text : String, key : String) -> String {
  let mut i = 0
  let mut value = ""
  while i + 1 < text.length() {
    let c = text[i].to_int()
    i += 1
    if c == 34 || c == 39 || c == 96 {
      while i < text.length() {
        let next = text[i].to_int()
        i += 1
        if next == c {
          break
        }
        if next == 92 {
          i += 1
        }
      }
      continue
    }
    if c != 47 {
      continue
    }
    if text[i] == '*' {
      i += 1
      guard text[i:].find("*/") is Some(end) else { break }
      i += end + 2
      continue
    }
    if text[i] != '/' {
      continue
    }
    i += 1
    let start = i
    while i < text.length() {
      let b = text[i].to_int()
      if b == 10 || b == 13 || b == 0x2028 || b == 0x2029 {
        break
      }
      i += 1
    }
    let comment = text[start:i]
    if comment.length() > 2 &&
      (comment[0] == '#' || comment[0] == '@') &&
      (comment[1] == ' ' || comment[1] == '\t') &&
      comment[2:].has_prefix(key) {
      let raw = comment[2 + key.length():].trim()
      value = if raw.contains(" ") || raw.contains("\t") {
        ""
      } else {
        raw.to_owned()
      }
    }
  }
  value
}

///|
extern "js" fn bind_source_maps(
  create : () -> SourceIndex,
  decode : (SourceIndex, Int32, Int32, Int32, String) -> Unit,
  lookup : (SourceIndex, Int32, Int32) -> FixedArray[Int32],
  lengths : (String) -> FixedArray[Int32],
  directive : (String, String) -> String,
) -> Unit =
  #| (sourceIndex, decodeMappings, lookupMapping, lineLengths, sourceDirective) => {
  #|   Object.assign(globalThis.__nodeMbt.utilsCore, { sourceIndex, decodeMappings, lookupMapping, lineLengths, sourceDirective });
  #| }

///|
fn install_source_maps() -> Unit {
  bind_source_maps(
    source_index,
    SourceIndex::decode,
    SourceIndex::lookup,
    source_line_lengths,
    source_directive,
  )
}

///|
test "source map directives only come from line comments" {
  let key = "sourceMappingURL="
  inspect(source_directive("1;//# sourceMappingURL=x\n", key), content="x")
  inspect(source_directive("/* //# sourceMappingURL=q */", key), content="")
  inspect(source_directive("'//# sourceMappingURL=y'", key), content="")
  inspect(
    source_directive("//# sourceMappingURL=x\n//@ sourceMappingURL=z", key),
    content="z",
  )
}

///|
test "source map deltas retain section offsets, signed extremes and order" {
  let index = source_index()
  index.decode(0, 0, 0, "UAAA,FAAE,FAAE")
  inspect(index.lookup(0, 5).length(), content="0")
  inspect(index.lookup(0, 6)[5], content="4")
  inspect(index.lookup(0, 8)[5], content="2")
  index.decode(1, 1, 5, "AAAB")
  inspect(index.lookup(1, 5)[5], content="-2147483648")
  index.decode(2, 2, 0, "AAA+/////D")
  inspect(index.lookup(3, 0)[5], content="2147483647")
  let lengths = source_line_lengths("a\r\n🐟\u2028z")
  inspect(lengths.length(), content="3")
  inspect(lengths[0], content="2")
  inspect(lengths[1], content="2")
  inspect(lengths[2], content="1")
}
