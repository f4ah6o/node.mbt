///|
/// Legacy url.parse preserves slashes, dot segments, the written port, and
/// non-ASCII path characters, unlike the WHATWG URL constructor.
fn legacy_escape(input : String) -> String {
  let out = StringBuilder()
  for ch in input {
    if "\t\n\r \"'<>\\^|{}\u0060".contains_char(ch) {
      let n = ch.to_int()
      out.write_char('%')
      out.write_char(hex_char(n >> 4))
      out.write_char(hex_char(n & 15))
    } else {
      out.write_char(ch)
    }
  }
  out.to_string()
}

///|
fn legacy_parts(input : String, host_slashes : Bool) -> FixedArray[String] {
  let value = input.trim().to_owned()
  let (before_hash, hash) = match value.split_once("#") {
    Some((s, suffix)) => (s.to_owned(), "#" + suffix.to_owned())
    None => (value, "")
  }
  let (before_query, query) = match before_hash.split_once("?") {
    Some((s, suffix)) => (s.to_owned(), "?" + suffix.to_owned())
    None => (before_hash, "")
  }
  let (scheme, body) = extract_scheme(
    before_query.replace_all(old="\\", new="/"),
  )
  if scheme == "javascript:" ||
    (
      !host_slashes &&
      scheme == "" &&
      body.has_prefix("/") &&
      hash == "" &&
      !value.contains_char('@') &&
      !value.any(c => c.is_whitespace())
    ) {
    return [scheme, "", "", "", "", body, query, hash]
  }
  let slash_auth = body.has_prefix("//") &&
    body[2:].split("/").head() is Some(part) &&
    part.contains_char('@')
  let slashes = body.has_prefix("//") &&
    (scheme != "" || host_slashes || slash_auth)
  let mut rest = if slashes { body[2:].to_owned() } else { body }
  let mut auth = ""
  let mut host = ""
  let authority = slashes || (scheme != "" && !is_special(scheme))
  if authority {
    let end = rest.find("/").unwrap_or(rest.length())
    let address = rest[:end]
    let after_auth = match address.rev_split_once("@") {
      Some((info, addr)) => {
        auth = info.to_owned()
        addr.to_owned()
      }
      None => address.to_owned()
    }
    let end_host = after_auth
      .find_by(c => " %;'\"<>\\^|{}\u0060".contains_char(c))
      .unwrap_or(after_auth.length())
    host = after_auth[:end_host]
      .to_owned()
      .replace_all(old="\t", new="")
      .replace_all(old="\n", new="")
      .replace_all(old="\r", new="")
    rest = after_auth[end_host:].to_owned() + rest[end:].to_owned()
    if rest.is_empty() && !host.is_empty() && is_special(scheme) {
      rest = "/"
    }
  }
  [
    scheme,
    if slashes {
      "//"
    } else {
      ""
    },
    if authority {
      "host"
    } else {
      ""
    },
    auth,
    host,
    legacy_escape(rest),
    legacy_escape(query),
    legacy_escape(hash),
  ]
}

///|
fn legacy_join_path(
  parent : String,
  relative : String,
  rooted : Bool,
) -> String {
  let path = if relative.has_prefix("/") {
    relative
  } else {
    match parent.rev_before("/") {
      Some(dir) => dir.to_owned() + "/" + relative
      None => relative
    }
  }
  let absolute = rooted || path.has_prefix("/")
  let parts : Array[String] = []
  let mut trailing = false
  for item in path.strip_prefix("/").unwrap_or(path[:]).split("/") {
    match item {
      "." => trailing = true
      ".." => {
        if !parts.is_empty() && parts.last() != Some("..") {
          ignore(parts.pop())
        } else if !absolute {
          parts.push("..")
        }
        trailing = true
      }
      _ => {
        parts.push(item.to_owned())
        trailing = false
      }
    }
  }
  if trailing && !parts.is_empty() {
    parts.push("")
  }
  (if absolute { "/" } else { "" }) + parts.join("/")
}

///|
extern "js" fn bind_legacy(
  parts : (String, Bool) -> FixedArray[String],
  join_path : (String, String, Bool) -> String,
) -> Unit =
  #| (legacyParts, legacyPath) => {
  #|   Object.assign(globalThis.__nodeMbt.utilsCore, { legacyParts, legacyPath });
  #| }
