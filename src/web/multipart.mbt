///|
/// Parameters may contain semicolons inside a quoted filename.
fn parameters(value : String) -> Map[String, String] {
  let result : Map[String, String] = Map([])
  let mut quoted = false
  let mut escaped = false
  let mut part = StringBuilder()
  fn flush() {
    let text = part.to_string()
    if text.split_once("=") is Some((key, data)) {
      let key = key.trim().to_lower().to_owned()
      if !result.contains(key) {
        result[key] = data.trim().to_owned()
      }
    }
    part = StringBuilder()
  }
  for c in value {
    if escaped {
      part.write_char(c)
      escaped = false
    } else if c == '\\' && quoted {
      escaped = true
    } else if c == '"' {
      quoted = !quoted
    } else if c == ';' && !quoted {
      flush()
    } else {
      part.write_char(c)
    }
  }
  if !quoted {
    flush()
  }
  result
}

///|
/// Core UTF-8 initializes TextDecoder during module startup on the JS target.
/// Here the decoder is installed by the guest's buffer module after startup.
extern "js" fn decode_part(data : Bytes, start : Int32, end : Int32) -> String =
  #| (data, start, end) => new TextDecoder().decode(data.subarray(start, end))

///|
extern "js" fn encode_part(input : String) -> Bytes =
  #| input => new TextEncoder().encode(input)

///|
fn parse_parts(
  data : Bytes,
  mime : String,
  emit : (String, Bool, String, String, Int32, Int32) -> Unit,
) -> Bool {
  guard parameters(mime).get("boundary") is Some(boundary) else { return false }
  if boundary.is_empty() || boundary.any(c => c < ' ' || c > '~') {
    return false
  }
  let first = encode_part("--" + boundary)
  let marker = encode_part("\r\n--" + boundary)
  if !data.has_prefix(first) {
    return false
  }
  let mut offset = first.length()
  while offset <= data.length() {
    if data[offset:].has_prefix(b"--") {
      return offset + 2 == data.length() ||
        data[offset + 2:].has_prefix(b"\r\n")
    }
    guard data[offset:].has_prefix(b"\r\n") else { return false }
    offset += 2
    guard data[offset:].find(b"\r\n\r\n") is Some(width) else { return false }
    let headers = decode_part(data, offset, offset + width)
    let mut disposition = ""
    let mut content_type = "application/octet-stream"
    for line in headers.split("\r\n") {
      guard line.split_once(":") is Some((key, value)) else { return false }
      match key.to_lower().to_owned() {
        "content-disposition" => disposition = value.trim().to_owned()
        "content-type" => content_type = value.trim().to_owned()
        _ => ()
      }
    }
    guard disposition.split_once(";") is Some((kind, _)) &&
      kind.trim().to_lower() == "form-data" else {
      return false
    }
    let fields = parameters(disposition)
    guard fields.get("name") is Some(name) else { return false }
    let start = offset + width + 4
    offset = start
    // Keep the binary payload untouched, including bytes that resemble a
    // boundary but are not followed by a delimiter.
    while true {
      guard data[offset:].find(marker) is Some(delta) else { return false }
      let end = offset + delta
      offset = end + marker.length()
      if data[offset:].has_prefix(b"\r\n") || data[offset:].has_prefix(b"--") {
        let file = fields.get("filename")
        emit(
          name,
          file is Some(_),
          file.unwrap_or(""),
          content_type,
          start,
          end,
        )
        break
      }
    }
  }
  false
}
