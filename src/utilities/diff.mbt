///|
/// Myers' shortest edit path. Row d only stores the d + 1 reachable
/// diagonals k = 2*i - d. Keep a trace to reconstruct the sequence exactly,
/// including ties between an insertion and a deletion.
fn edit_path(
  a : FixedArray[String],
  b : FixedArray[String],
  result : Array[Int32],
) -> Bool {
  let n = a.length()
  let m = b.length()
  let rows : Array[FixedArray[Int32]] = []
  // Extremely different inputs need quadratic trace space. Switch to a
  // linear-space longest common subsequence in that case.
  let max_edits = 1024
  if n - m > max_edits || m - n > max_edits {
    return false
  }
  for d = 0; d <= n + m && d <= max_edits; d = d + 1 {
    let row = FixedArray::make(d + 1, 0)
    rows.push(row)
    for i = 0; i <= d; i = i + 1 {
      let mut x = if d == 0 {
        0
      } else {
        let prev = rows[d - 1]
        if i == 0 || (i < d && prev[i - 1] < prev[i]) {
          prev[i]
        } else {
          prev[i - 1] + 1
        }
      }
      let mut y = x + d - 2 * i
      while x < n && y < m && a[x] == b[y] {
        x += 1
        y += 1
      }
      row[i] = x
      if x >= n && y >= m {
        let mut slot = i
        for depth = d; depth > 0; depth = depth - 1 {
          let prev = rows[depth - 1]
          let insert = slot == 0 ||
            (slot < depth && prev[slot - 1] < prev[slot])
          if !insert {
            slot -= 1
          }
          let px = prev[slot]
          let py = px + depth - 1 - 2 * slot
          while x > px && y > py {
            result.push(0)
            x -= 1
            y -= 1
          }
          result.push(if insert { -1 } else { 1 })
          x = px
          y = py
        }
        for _ in 0..<x {
          result.push(0)
        }
        result.rev_in_place()
        return true
      }
    }
  }
  false
}

///|
/// Longest common subsequence length for every prefix of the second range.
fn lcs_row(
  a : FixedArray[String],
  x : Int32,
  count : Int32,
  b : FixedArray[String],
  y : Int32,
  width : Int32,
  step : Int32,
) -> FixedArray[Int32] {
  let row = FixedArray::make(width + 1, 0)
  for i in 0..<count {
    let mut diagonal = 0
    let token = a[x + i * step]
    for j in 0..<width {
      let prior = row[j + 1]
      if token == b[y + j * step] {
        row[j + 1] = diagonal + 1
      } else if row[j] > prior {
        row[j + 1] = row[j]
      }
      diagonal = prior
    }
  }
  row
}

///|
/// Hirschberg reconstruction keeps the working set proportional to the
/// input even if only a few tokens are shared between the two sides.
fn linear_path(
  a : FixedArray[String],
  x : Int32,
  end_x : Int32,
  b : FixedArray[String],
  y : Int32,
  end_y : Int32,
  out : Array[Int32],
) -> Unit {
  let mut start_x = x
  let mut start_y = y
  while start_x < end_x && start_y < end_y && a[start_x] == b[start_y] {
    out.push(0)
    start_x += 1
    start_y += 1
  }
  let n = end_x - start_x
  let m = end_y - start_y
  if n == 1 {
    for j in start_y..<end_y {
      if a[start_x] == b[j] {
        for _ in start_y..<j {
          out.push(-1)
        }
        out.push(0)
        for _ in (j + 1)..<end_y {
          out.push(-1)
        }
        return
      }
    }
  } else if n > 1 && m > 0 {
    let mut shared = false
    let keys : Map[String, Bool] = Map([])
    for i in start_x..<end_x {
      keys[a[i]] = true
    }
    for j in start_y..<end_y {
      if keys.contains(b[j]) {
        shared = true
        break
      }
    }
    if shared {
      let mid = start_x + n / 2
      let left = lcs_row(a, start_x, mid - start_x, b, start_y, m, 1)
      let right = lcs_row(a, end_x - 1, end_x - mid, b, end_y - 1, m, -1)
      let mut best = 0
      let mut cut = start_y
      for j = 0; j <= m; j = j + 1 {
        let matched = left[j] + right[m - j]
        if matched > best {
          cut = start_y + j
          best = matched
        }
      }
      linear_path(a, start_x, mid, b, start_y, cut, out)
      linear_path(a, mid, end_x, b, cut, end_y, out)
      return
    }
  }
  for _ in 0..<n {
    out.push(1)
  }
  for _ in 0..<m {
    out.push(-1)
  }
}

///|
fn diff_ops(a : FixedArray[String], b : FixedArray[String]) -> Array[Int32] {
  let path = []
  if !edit_path(a, b, path) {
    linear_path(a, 0, a.length(), b, 0, b.length(), path)
  }
  path
}

///|
fn emit_diff(
  a : FixedArray[String],
  b : FixedArray[String],
  emit : (Int32) -> Unit,
) -> Unit {
  for op in diff_ops(a, b) {
    emit(op)
  }
}

///|
extern "js" fn bind_diff(
  diff : (FixedArray[String], FixedArray[String], (Int32) -> Unit) -> Unit,
) -> Unit =
  #| diff => { globalThis.__nodeMbt.utilsCore.diff = diff; }
