///|
/// Color a rendered RegExp, preserving its original escapes. This scanner
/// never compiles or runs the pattern. Group nesting rotates the palette.
fn highlight_regexp(
  literal : String,
  opens : FixedArray[String],
  closes : FixedArray[String],
) -> String {
  let n = literal.length()
  if n < 2 || opens.length() == 0 || opens.length() != closes.length() {
    return literal
  }
  let mut end = n - 1
  while end > 0 && literal[end] != '/' {
    end -= 1
  }
  if end == 0 {
    return literal
  }
  let out = StringBuilder()
  fn emit(start : Int32, stop : Int32, depth : Int32) -> Unit {
    if start < stop {
      let index = depth % opens.length()
      out.write_string(opens[index])
      out.write_view(literal[start:stop])
      out.write_string(closes[index])
    }
  }
  fn digits(from : Int32) -> Int32 {
    let mut i = from
    while i < end && literal[i] >= '0' && literal[i] <= '9' {
      i += 1
    }
    i
  }
  emit(0, 1, 0)
  let mut depth = 1
  let mut pos = 1
  let mut in_class = false
  while pos < end {
    let code = literal[pos]
    let text = depth + 1
    if code == '\\' && pos + 1 < end {
      let escape = literal[pos + 1]
      let mut stop = pos + 2
      let named = escape == 'k' && stop < end && literal[stop] == '<'
      let braced = "pPu".contains_code_unit(escape) &&
        stop < end &&
        literal[stop] == '{'
      if named || braced {
        let terminator = if named { '>'.to_int() } else { '}'.to_int() }
        stop += 1
        let mut last = stop
        while last < end && literal[last].to_int() != terminator {
          last += 1
        }
        if last < end {
          let outer = if named {
            (depth - 1).max(0)
          } else if in_class {
            text
          } else {
            depth
          }
          emit(pos, stop, outer)
          emit(stop, last, if named { depth } else { outer + 1 })
          emit(last, last + 1, outer)
          pos = last + 1
          continue
        }
      } else if escape == 'x' {
        stop = (stop + 2).min(end)
      } else if escape >= '0' && escape <= '9' {
        stop = digits(stop)
      }
      emit(pos, stop, text)
      pos = stop
      continue
    }
    if in_class {
      if code == ']' {
        emit(pos, pos + 1, depth)
        in_class = false
      } else {
        let range = code == '-' &&
          literal[pos - 1] != '[' &&
          literal[pos + 1] != ']'
        emit(pos, pos + 1, if range { text + 1 } else { text })
      }
      pos += 1
      continue
    }
    if code == '[' {
      emit(pos, pos + 1, depth)
      in_class = true
    } else if code == '(' {
      emit(pos, pos + 1, depth)
      pos += 1
      if pos + 1 < end && literal[pos] == '?' {
        if ":=!".contains_code_unit(literal[pos + 1]) {
          emit(pos, pos + 2, depth)
          pos += 2
        } else if literal[pos + 1] == '<' && pos + 2 < end {
          if "=!".contains_code_unit(literal[pos + 2]) {
            emit(pos, pos + 3, depth)
            pos += 3
          } else {
            emit(pos, pos + 2, depth)
            pos += 2
            let name = pos
            while pos < end && literal[pos] != '>' {
              pos += 1
            }
            emit(name, pos, text)
            if pos < end {
              emit(pos, pos + 1, depth)
              pos += 1
            }
          }
        } else {
          emit(pos, pos + 1, text)
          pos += 1
        }
      }
      depth += 1
      continue
    } else if code == ')' {
      depth = (depth - 1).max(0)
      emit(pos, pos + 1, depth)
    } else if code == '{' {
      let left_end = digits(pos + 1)
      let comma = left_end < end && literal[left_end] == ','
      let right_start = if comma { left_end + 1 } else { left_end }
      let last = digits(right_start)
      if last > pos + 1 && last < end && literal[last] == '}' {
        emit(pos, pos + 1, depth)
        emit(pos + 1, left_end, depth + 2)
        emit(left_end, right_start, text)
        emit(right_start, last, depth + 2)
        emit(last, last + 1, depth)
        pos = last + 1
        continue
      }
      emit(pos, pos + 1, text)
    } else if "^$|?*+,".contains_code_unit(code) {
      emit(pos, pos + 1, depth + 3)
    } else if code == '.' {
      emit(pos, pos + 1, depth + 2)
    } else {
      emit(pos, pos + 1, text)
    }
    pos += 1
  }
  emit(end, end + 1, 0)
  emit(end + 1, n, 1)
  out.to_string()
}

///|
extern "js" fn bind_highlight(
  highlight : (String, FixedArray[String], FixedArray[String]) -> String,
) -> Unit =
  #| highlight => { globalThis.__nodeMbt.utilsCore.highlightRegExp = highlight; }
