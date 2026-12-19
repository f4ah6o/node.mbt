///|
/// Match one path component. Each row marks reachable offsets after the
/// current token, so repeated wildcards do not cause exponential backtracking.
fn glob_segment(text : String, pattern : String) -> Bool {
  if text == pattern {
    return true
  }
  if text == "" ||
    (
      text.has_prefix(".") &&
      !pattern.has_prefix(".") &&
      !pattern.has_prefix("[.]")
    ) {
    return false
  }
  let reachable = FixedArray::make(text.length() + 1, false)
  reachable[0] = true
  let mut i = 0
  while i < pattern.length() {
    let token = pattern[i]
    if token == 42 {
      for index = 1; index <= text.length(); index = index + 1 {
        reachable[index] = reachable[index] || reachable[index - 1]
      }
      i += 1
      continue
    }
    let mut end = i
    if token == 91 {
      let mut cursor = i + 2
      while cursor < pattern.length() {
        if pattern[cursor] == 93 {
          end = cursor
          break
        }
        cursor += 1
      }
    }
    for index = text.length() - 1; index >= 0; index = index - 1 {
      reachable[index + 1] = reachable[index] &&
        (if end != i {
          class_matches(pattern, i + 1, end, text[index])
        } else {
          token == 63 || token == text[index]
        })
    }
    reachable[0] = false
    i = end + 1
  }
  reachable[text.length()]
}

///|
fn class_matches(
  pattern : String,
  start : Int32,
  end : Int32,
  value : UInt16,
) -> Bool {
  let negate = pattern[start] == 33 || pattern[start] == 94
  let mut i = if negate { start + 1 } else { start }
  while i < end {
    if i + 2 < end && pattern[i + 1] == 45 {
      if value >= pattern[i] && value <= pattern[i + 2] {
        return !negate
      }
      i += 3
    } else {
      if value == pattern[i] {
        return !negate
      }
      i += 1
    }
  }
  negate
}

///|
fn glob_parts(path : String, windows : Bool) -> Array[String] {
  let input = if windows { path.replace_all(old="\\", new="/") } else { path }
  let parts : Array[String] = []
  for part in input.split("/") {
    if part == "" && !parts.is_empty() {
      continue
    }
    if part == ".." && !parts.is_empty() {
      let last = parts[parts.length() - 1]
      if last != "" && last != ".." && last != "**" && last != "." {
        ignore(parts.pop())
        continue
      }
    }
    parts.push(part.to_owned())
  }
  if input.length() > 0 && input.has_suffix("/") {
    parts.push("")
  }
  parts
}

///|
fn glob_path(segments : Array[String], pattern : String) -> Bool {
  let count = segments.length()
  let row = FixedArray::make(count + 1, false)
  row[0] = true
  let tokens = glob_parts(pattern, true)
  for i, token in tokens {
    if token == "**" {
      if i + 1 == tokens.length() {
        row[count] = false
      }
      for j = 0; j < count; j = j + 1 {
        if !segments[j].has_prefix(".") && row[j] {
          row[j + 1] = true
        }
      }
    } else {
      for j = count - 1; j >= 0; j = j - 1 {
        row[j + 1] = row[j] && glob_segment(segments[j], token)
      }
      row[0] = false
    }
  }
  row[count] || (count > 0 && segments[count - 1] == "" && row[count - 1])
}

///|
fn matches_glob(path : String, pattern : String, windows : Bool) -> Bool {
  let segments = glob_parts(path, windows)
  let pending = [pattern]
  let mut expanded = 0
  while pending.pop() is Some(candidate) {
    let mut left = -1
    let mut split = false
    for i = 0; i < candidate.length(); i = i + 1 {
      if candidate[i] == 123 {
        left = i
      } else if candidate[i] == 125 && left >= 0 {
        let body = candidate[left + 1:i]
        if body.contains(",") {
          let before = candidate[:left].to_owned()
          let after = candidate[i + 1:].to_owned()
          for option in body.split(",") {
            expanded += 1
            if expanded > 4096 {
              return false
            }
            pending.push(before + option.to_owned() + after)
          }
          split = true
          break
        }
        left = -1
      }
    }
    if !split && glob_path(segments, candidate) {
      return true
    }
  }
  false
}
