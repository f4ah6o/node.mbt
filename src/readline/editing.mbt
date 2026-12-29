///|
/// The line editor groups ASCII identifier characters, whitespace and other
/// runs. Word movement consumes trailing whitespace, so reversing direction
/// returns to the beginning of the same word. Offsets remain UTF-16 indices.
fn word_class(code : Int32) -> Int32 {
  if (code >= 9 && code <= 13) ||
    code == 32 ||
    code == 0xa0 ||
    code == 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code == 0x2028 ||
    code == 0x2029 ||
    code == 0x202f ||
    code == 0x205f ||
    code == 0x3000 ||
    code == 0xfeff {
    0
  } else if (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code == 95 {
    1
  } else {
    2
  }
}

///|
fn word_left(line : String, cursor : Int32) -> Int32 {
  let mut i = cursor.clamp(min=0, max=line.length())
  while i > 0 && word_class(line[i - 1].to_int()) == 0 {
    i -= 1
  }
  if i > 0 {
    let kind = word_class(line[i - 1].to_int())
    while i > 0 && word_class(line[i - 1].to_int()) == kind {
      i -= 1
    }
  }
  i
}

///|
fn word_right(line : String, cursor : Int32) -> Int32 {
  let mut i = cursor.clamp(min=0, max=line.length())
  if i < line.length() {
    let kind = word_class(line[i].to_int())
    while i < line.length() && word_class(line[i].to_int()) == kind {
      i += 1
    }
    while i < line.length() && word_class(line[i].to_int()) == 0 {
      i += 1
    }
  }
  i
}

///|
/// Keep Ctrl-K and Ctrl-U deletions across line submissions. Meta-Y rotates
/// the most recently inserted entry, without consuming it.
priv struct KillRing {
  entries : Array[String]
  mut selected : Int32
}

///|
fn kill_ring() -> KillRing {
  { entries: [], selected: 0, }
}

///|
fn KillRing::save(self : KillRing, text : String) -> Unit {
  if text.is_empty() {
    return
  }
  let entries = self.entries
  if entries.is_empty() || entries[entries.length() - 1] != text {
    if entries.length() == 32 {
      ignore(entries.remove(0))
    }
    entries.push(text)
  }
  self.selected = entries.length() - 1
}

///|
fn KillRing::recall(self : KillRing, rotate : Bool) -> String {
  if self.entries.is_empty() {
    return ""
  }
  if rotate {
    self.selected = (self.selected + self.entries.length() - 1) %
      self.entries.length()
  }
  self.entries[self.selected]
}

///|
/// Undo restores both the text and its UTF-16 offset. A new submitted
/// line receives fresh stacks, but keeps the terminal's kill ring.
priv struct EditHistory {
  undo : Array[(String, Int32)]
  redo : Array[(String, Int32)]
}

///|
fn edit_history() -> EditHistory {
  { undo: [], redo: [], }
}

///|
fn EditHistory::save(self : EditHistory, text : String, cursor : Int32) -> Unit {
  self.undo.push((text, cursor))
  if self.undo.length() > 2048 {
    ignore(self.undo.remove(0))
  }
}

///|
fn EditHistory::recall(
  self : EditHistory,
  text : String,
  cursor : Int32,
  redo : Bool,
  restore : (String, Int32) -> Unit,
) -> Unit {
  let (source, target) = if redo {
    (self.redo, self.undo)
  } else {
    (self.undo, self.redo)
  }
  match source.pop() {
    None => ()
    Some((old, pos)) => {
      target.push((text, cursor))
      restore(old, pos)
    }
  }
}

///|
extern "js" fn bind_editing(
  left : (String, Int32) -> Int32,
  right : (String, Int32) -> Int32,
  create : () -> KillRing,
  save : (KillRing, String) -> Unit,
  recall : (KillRing, Bool) -> String,
  edits : () -> EditHistory,
  stash : (EditHistory, String, Int32) -> Unit,
  recall_edit : (EditHistory, String, Int32, Bool, (String, Int32) -> Unit) -> Unit,
) -> Unit =
  #| (wordLeft, wordRight, killRing, saveKill, recallKill, editHistory, saveEdit, recallEdit) => {
  #|   Object.assign(globalThis.__nodeMbt.readlineCore,
  #|     { wordLeft, wordRight, killRing, saveKill, recallKill, editHistory, saveEdit, recallEdit });
  #| }

///|
fn install_editing() -> Unit {
  bind_editing(
    word_left,
    word_right,
    kill_ring,
    KillRing::save,
    KillRing::recall,
    edit_history,
    EditHistory::save,
    EditHistory::recall,
  )
}

///|
test "word boundaries preserve emoji and trailing spaces" {
  let line = "foo 日😀/x"
  inspect(word_right(line, 0), content="4")
  inspect(word_right(line, 4), content="8")
  inspect(word_left(line, 8), content="4")
  inspect(word_left(line, 4), content="0")
}

///|
test "kill ring ignores duplicates and cycles" {
  let ring = kill_ring()
  ring.save("first")
  ring.save("second")
  ring.save("second")
  inspect(ring.recall(false), content="second")
  inspect(ring.recall(true), content="first")
  inspect(ring.recall(true), content="second")
}

///|
test "edit snapshots retain the cursor and evict the oldest edits" {
  let edits = edit_history()
  for i in 0..<2049 {
    edits.save("edit", i)
  }
  inspect(edits.undo.length(), content="2048")
  inspect(edits.undo[0].1, content="1")
  let mut last = ("", 0)
  edits.recall("😀", 2, false, (line, pos) => last = (line, pos))
  assert_true(last == ("edit", 2048))
  edits.recall(last.0, last.1, true, (line, pos) => last = (line, pos))
  assert_true(last == ("😀", 2))
}
