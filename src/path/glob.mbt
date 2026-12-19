///|
/// Nested alternatives can require several passes through a component.
/// Share an upper bound across the passes so untrusted input stays bounded.
priv struct GlobBudget {
  mut remaining : Int32
}

///|
fn group_at(pattern : String, i : Int32) -> Bool {
  i + 1 < pattern.length() &&
  pattern[i + 1] == 40 &&
  (
    pattern[i] == 64 ||
    pattern[i] == 42 ||
    pattern[i] == 43 ||
    pattern[i] == 63 ||
    pattern[i] == 33
  )
}

///|
fn group_options(pattern : String, start : Int32) -> (Array[String], Int32)? {
  let options = []
  let mut level = 0
  let mut begin = start
  let mut in_class = false
  for i = start; i < pattern.length(); i = i + 1 {
    if pattern[i] == 91 {
      in_class = true
    } else if pattern[i] == 93 {
      in_class = false
    } else if !in_class {
      if pattern[i] == 40 {
        level += 1
      } else if pattern[i] == 41 {
        if level == 0 {
          options.push(pattern[begin:i].to_owned())
          return Some((options, i + 1))
        }
        level -= 1
      } else if pattern[i] == 124 && level == 0 {
        options.push(pattern[begin:i].to_owned())
        begin = i + 1
      }
    }
  }
  None
}

///|
/// Advance all reachable text offsets in parallel. For +(...) and *(...)
/// only offsets reached for the first time need a further pass.
fn glob_group(
  text : String,
  kind : UInt16,
  options : Array[String],
  row : FixedArray[Bool],
  budget : GlobBudget,
  depth : Int32,
) -> Bool {
  let count = row.length()
  let starts = row.copy()
  if kind != 42 && kind != 63 {
    row.fill(false)
  }
  if kind == 33 {
    for start = 0; start < count; start = start + 1 {
      if !starts[start] {
        continue
      }
      let forbidden = FixedArray::make(count, false)
      for option in options {
        let branch = FixedArray::make(count, false)
        branch[start] = true
        if !glob_tokens(text, option, branch, budget, depth) {
          return false
        }
        for i = start; i < count; i = i + 1 {
          forbidden[i] = forbidden[i] || branch[i]
        }
      }
      for i = start; i < count; i = i + 1 {
        row[i] = row[i] || !forbidden[i]
      }
    }
    return true
  }
  let mut pending = starts
  while true {
    let next = FixedArray::make(count, false)
    let mut changed = false
    for option in options {
      let branch = pending.copy()
      if !glob_tokens(text, option, branch, budget, depth) {
        return false
      }
      for i = 0; i < count; i = i + 1 {
        if branch[i] && !row[i] {
          row[i] = true
          next[i] = true
          changed = true
        }
      }
    }
    if !changed || (kind != 42 && kind != 43) {
      break
    }
    pending = next
  }
  true
}

///|
fn glob_tokens(
  text : String,
  pattern : String,
  reachable : FixedArray[Bool],
  budget : GlobBudget,
  depth : Int32,
) -> Bool {
  budget.remaining -= reachable.length()
  if depth > 32 || budget.remaining <= 0 {
    return false
  }
  if text.has_prefix(".") &&
    !pattern.has_prefix(".") &&
    !pattern.has_prefix("[.]") &&
    (!group_at(pattern, 0) || pattern.has_prefix("!(")) {
    reachable[0] = false
  }
  let mut i = 0
  while i < pattern.length() {
    let token = pattern[i]
    if group_at(pattern, i) &&
      group_options(pattern, i + 2) is Some((options, after)) {
      if !glob_group(text, token, options, reachable, budget, depth + 1) {
        return false
      }
      i = after
      continue
    }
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
        if pattern[cursor] == 58 && pattern[cursor - 1] == 91 {
          let mut stop = cursor + 1
          while stop + 1 < pattern.length() &&
                pattern[stop] != 58 &&
                pattern[stop] != 93 {
            stop += 1
          }
          if stop + 1 < pattern.length() &&
            pattern[stop] == 58 &&
            pattern[stop + 1] == 93 {
            cursor = stop + 2
            continue
          }
        }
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
  true
}

///|
fn glob_segment(text : String, pattern : String) -> Bool {
  if text == "" && pattern == "*" {
    return false
  }
  if !pattern.contains("*") &&
    !pattern.contains("?") &&
    !pattern.contains("[") &&
    !pattern.contains("(") {
    return text == pattern
  }
  let row = FixedArray::make(text.length() + 1, false)
  row[0] = true
  glob_tokens(text, pattern, row, { remaining: 1048576, }, 0) &&
  row[text.length()]
}

///|
fn class_member(name : StringView, value : UInt16) -> Bool {
  let digit = value >= 48 && value <= 57
  let upper = value >= 65 && value <= 90
  let lower = value >= 97 && value <= 122
  match name {
    "digit" => digit
    "alpha" => upper || lower
    "alnum" => upper || lower || digit
    "upper" => upper
    "lower" => lower
    "xdigit" => digit || (upper && value <= 70) || (lower && value <= 102)
    "space" => (value >= 9 && value <= 13) || value == 32
    "blank" => value == 9 || value == 32
    "cntrl" => value < 32 || value == 127
    "ascii" => value < 128
    "graph" => value > 32 && value < 127
    "print" => value >= 32 && value < 127
    "punct" => value > 32 && value < 127 && !upper && !lower && !digit
    "word" => upper || lower || digit || value == 95
    _ => false
  }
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
    if i + 3 < end && pattern[i] == 91 && pattern[i + 1] == 58 {
      let mut stop = i + 2
      while stop + 1 < end && pattern[stop] != 58 {
        stop += 1
      }
      if stop + 1 < end && pattern[stop + 1] == 93 {
        if class_member(pattern[i + 2:stop], value) {
          return !negate
        }
        i = stop + 2
        continue
      }
    }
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
fn glob_number(input : StringView) -> Int32? {
  let begin = if input.has_prefix("-") { 1 } else { 0 }
  guard input.length() > begin && input.length() - begin <= 9 else {
    return None
  }
  let mut result = 0
  for i = begin; i < input.length(); i = i + 1 {
    guard input[i] >= 48 && input[i] <= 57 else { return None }
    result = result * 10 + (input[i].to_int() - 48)
  }
  Some(if begin == 0 { result } else { -result })
}

///|
/// Brace ranges accept ascending or descending endpoints and optional steps.
fn glob_range(body : StringView) -> Array[String]? {
  let parts = body.split("..").to_array()
  guard parts.length() == 2 || parts.length() == 3 else { return None }
  let first = parts[0]
  let last = parts[1]
  let (start, end, letters) = match (glob_number(first), glob_number(last)) {
    (Some(start), Some(end)) => (start, end, false)
    _ if first.length() == 1 &&
      last.length() == 1 &&
      class_member("alpha", first[0]) &&
      class_member("alpha", last[0]) =>
      (first[0].to_int(), last[0].to_int(), true)
    _ => return None
  }
  let step = if parts.length() == 3 {
    guard glob_number(parts[2]) is Some(step) else { return None }
    step.abs().max(1)
  } else {
    1
  }
  let count = (end - start).abs() / step + 1
  guard count <= 4096 else { return Some([]) }
  let padded = (first.length() > 1 && first.has_prefix("0")) ||
    (last.length() > 1 && last.has_prefix("0")) ||
    first.has_prefix("-0") ||
    last.has_prefix("-0")
  let width = first.length().max(last.length())
  let results = []
  for i = 0; i < count; i = i + 1 {
    let n = if start <= end { start + i * step } else { start - i * step }
    let item = if letters {
      n.to_char().unwrap_or('_').to_string()
    } else if !padded {
      n.to_string()
    } else if n < 0 {
      "-" + (-n).to_string().pad_start(width - 1, '0')
    } else {
      n.to_string().pad_start(width, '0')
    }
    results.push(item)
  }
  Some(results)
}

///|
priv struct Brace {
  start : Int32
  mut last : Int32
  options : Array[String]
}

///|
/// Choose the outermost group at the earliest position. Commas in a nested
/// group do not split its parent. Literal braces may surround a valid group.
fn first_brace(pattern : String) -> (Int32, Int32, Array[String])? {
  let stack : Array[Brace] = []
  let mut result = None
  for i = 0; i < pattern.length(); i = i + 1 {
    if pattern[i] == 123 {
      stack.push({ start: i, last: i + 1, options: [], })
    } else if pattern[i] == 44 && !stack.is_empty() {
      let group = stack[stack.length() - 1]
      if group.options.length() < 4096 {
        group.options.push(pattern[group.last:i].to_owned())
      }
      group.last = i + 1
    } else if pattern[i] == 125 && stack.pop() is Some(group) {
      if group.options.is_empty() {
        if pattern[group.last:i].contains("..") &&
          glob_range(pattern[group.last:i]) is Some(items) {
          result = Some((group.start, i, items))
        }
      } else {
        group.options.push(pattern[group.last:i].to_owned())
        result = Some((group.start, i, group.options))
      }
      if stack.is_empty() && result is Some(_) {
        break
      }
    }
  }
  result
}

///|
/// Both fs.glob and path.matchesGlob interpret braces before matching segments.
/// A stack keeps the traversal iterative and visits alternatives in input order.
fn expand_glob(pattern : String) -> FixedArray[String] {
  if !pattern.contains("{") || !pattern.contains("}") {
    return [pattern]
  }
  let pending = [pattern]
  let result = []
  while pending.pop() is Some(candidate) {
    if first_brace(candidate) is Some((left, right, options)) {
      if options.is_empty() ||
        options.length() + pending.length() + result.length() > 4096 {
        return []
      }
      let before = candidate[:left].to_owned()
      let after = candidate[right + 1:].to_owned()
      for i = options.length() - 1; i >= 0; i = i - 1 {
        pending.push(before + options[i] + after)
      }
    } else {
      result.push(candidate)
    }
  }
  FixedArray::from_array(result)
}

///|
fn matches_glob(path : String, pattern : String, windows : Bool) -> Bool {
  let segments = glob_parts(path, windows)
  for candidate in expand_glob(pattern) {
    if glob_path(segments, candidate) {
      return true
    }
  }
  false
}
