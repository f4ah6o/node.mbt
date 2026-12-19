///|
#external
priv type FormValue

///|
/// A form is an ordered multimap. File objects are retained by reference,
/// never serialized or copied into the host.
priv struct Form {
  entries : Array[(String, FormValue)]
}

///|
fn Form::remove(self : Form, name : String) -> Unit {
  let mut count = 0
  for entry in self.entries {
    if entry.0 != name {
      self.entries[count] = entry
      count += 1
    }
  }
  while self.entries.length() > count {
    ignore(self.entries.pop())
  }
}

///|
fn Form::put(
  self : Form,
  name : String,
  value : FormValue,
  append : Bool,
) -> Unit {
  if !append && self.entries.search_by(item => item.0 == name) is Some(index) {
    self.remove(name)
    self.entries.insert(index, (name, value))
  } else {
    self.entries.push((name, value))
  }
}

///|
fn Form::each(self : Form, emit : (String, FormValue) -> Unit) -> Unit {
  for (name, value) in self.entries {
    emit(name, value)
  }
}

///|
fn lines(input : String) -> String {
  input
  .replace_all(old="\r\n", new="\n")
  .replace_all(old="\r", new="\n")
  .replace_all(old="\n", new="\r\n")
}

///|
fn escape_parameter(input : String) -> String {
  input
  .replace_all(old="\r", new="%0D")
  .replace_all(old="\n", new="%0A")
  .replace_all(old="\"", new="%22")
}

///|
fn disposition(
  boundary : String,
  field : String,
  file : Bool,
  filename : String,
  mime : String,
) -> String {
  let name = escape_parameter(lines(field))
  let header = "--\{boundary}\r\nContent-Disposition: form-data; name=\"\{name}\""
  if file {
    let filename = if filename == "" {
      ""
    } else {
      "; filename=\"\{escape_parameter(filename)}\""
    }
    let content_type = if mime == "" {
      "application/octet-stream"
    } else {
      mime
    }
    "\{header}\{filename}\r\nContent-Type: \{content_type}\r\n\r\n"
  } else {
    header + "\r\n\r\n"
  }
}

///|
extern "js" fn bind_forms(
  make : () -> Form,
  put : (Form, String, FormValue, Bool) -> Unit,
  remove : (Form, String) -> Unit,
  each : (Form, (String, FormValue) -> Unit) -> Unit,
  lines : (String) -> String,
  disposition : (String, String, Bool, String, String) -> String,
  parse : (Bytes, String, (String, Bool, String, String, Int32, Int32) -> Unit) -> Bool,
) -> Unit =
  #| (make, put, remove, each, lines, disposition, parse) => {
  #|   globalThis.__nodeMbt.webCore.forms = { make, put, remove, each, lines, disposition, parse };
  #| }

///|
fn install_forms() -> Unit {
  bind_forms(
    () => { entries: [], },
    Form::put,
    Form::remove,
    Form::each,
    lines,
    disposition,
    parse_parts,
  )
}
