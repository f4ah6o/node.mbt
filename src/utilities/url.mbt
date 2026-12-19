///|
/// Keep query and fragment delimiters in the record. "?" and no query have
/// the same URL.search, but different hrefs and resolution behavior.
priv struct WebUrl {
  scheme : String
  authority : Bool
  opaque_path : Bool
  username : String
  password : String
  hostname : String
  port : String
  pathname : String
  query : String
  fragment : String
}

///|
fn scheme_port(scheme : String) -> String {
  match scheme {
    "http:" | "ws:" => "80"
    "https:" | "wss:" => "443"
    "ftp:" => "21"
    _ => ""
  }
}

///|
fn is_special(scheme : String) -> Bool {
  scheme == "file:" || scheme_port(scheme) != ""
}

///|
fn extract_scheme(input : String) -> (String, String) {
  guard input.split_once(":") is Some((prefix, tail)) &&
    prefix.get_char(0) is Some(first) &&
    first.is_ascii_alphabetic() &&
    prefix.all(c => {
      c.is_ascii_alphabetic() || c.is_ascii_digit() || "+-.".contains_char(c)
    }) else {
    return ("", input)
  }
  (prefix.to_owned().to_lower() + ":", tail.to_owned())
}

///|
fn is_drive(part : StringView) -> Bool {
  part.length() == 2 &&
  part.get_char(0) is Some(first) &&
  first.is_ascii_alphabetic() &&
  (part[1] == ':' || part[1] == '|')
}

///|
fn starts_drive(path : String) -> Bool {
  path.length() >= 2 &&
  is_drive(path[:2]) &&
  (path.length() == 2 || path[2] == '/')
}

///|
fn path_slashes(path : String, scheme : String) -> String {
  if is_special(scheme) {
    path.replace_all(old="\\", new="/")
  } else {
    path
  }
}

///|
fn url_path(input : String, scheme : String) -> String {
  if input.is_empty() && !is_special(scheme) {
    return ""
  }
  let path = path_slashes(input, scheme)
  let path = path.strip_prefix("/").unwrap_or(path[:])
  let parts : Array[String] = []
  let mut trailing = false
  for segment in path.split("/") {
    let lower = if segment.contains("%") {
      segment.to_owned().to_lower()
    } else {
      segment.to_owned()
    }
    match lower {
      "." | "%2e" => trailing = true
      ".." | ".%2e" | "%2e." | "%2e%2e" => {
        if !(scheme == "file:" && parts.length() == 1 && is_drive(parts[0][:])) {
          ignore(parts.pop())
        }
        trailing = true
      }
      _ => {
        if scheme == "file:" && parts.is_empty() && is_drive(segment) {
          parts.push(segment[:1].to_owned() + ":")
        } else {
          parts.push(segment.to_owned())
        }
        trailing = false
      }
    }
  }
  if trailing {
    parts.push("")
  }
  "/" + percent_encode(parts.join("/"), "path")
}

///|
fn parse_host_port(text : String, scheme : String) -> (String, String)? {
  let (host, port) = if text.has_prefix("[") {
    guard text.find("]") is Some(end) else { return None }
    let rest = text[end + 1:]
    if rest.is_empty() {
      (text, None)
    } else if rest.has_prefix(":") {
      (text[:end + 1].to_owned(), Some(rest[1:].to_owned()))
    } else {
      return None
    }
  } else {
    match text.split_once(":") {
      Some((host, value)) => (host.to_owned(), Some(value.to_owned()))
      None => (text, None)
    }
  }
  let special = is_special(scheme)
  guard canonical_host(host, special) is Some(host) else { return None }
  if (host.is_empty() && ((special && scheme != "file:") || port is Some(_))) ||
    (scheme == "file:" && port is Some(_)) {
    return None
  }
  let host = if scheme == "file:" && host == "localhost" { "" } else { host }
  let port = match port {
    Some(raw) if !raw.is_empty() => {
      guard parse_int_part(raw, 10) is Some(n) && n <= 65535U else {
        return None
      }
      let digits = n.to_string()
      if digits == scheme_port(scheme) {
        ""
      } else {
        digits
      }
    }
    _ => ""
  }
  Some((host, port))
}

///|
fn web_authority(
  scheme : String,
  text : String,
  query : String,
  fragment : String,
) -> WebUrl? {
  let slash = text.find("/").unwrap_or(text.length())
  let authority = text[:slash].to_owned()
  let path = text[slash:].to_owned()
  if scheme == "file:" && is_drive(authority[:]) {
    return Some({
      scheme,
      authority: true,
      opaque_path: false,
      username: "",
      password: "",
      hostname: "",
      port: "",
      pathname: url_path(text, scheme),
      query,
      fragment,
    })
  }
  let (username, password, address) = match authority.rev_split_once("@") {
    Some((user, address)) => {
      if scheme == "file:" || address.is_empty() {
        return None
      }
      let (name, pass) = match user.split_once(":") {
        Some((name, pass)) => (name.to_owned(), pass.to_owned())
        None => (user.to_owned(), "")
      }
      (
        percent_encode(name, "user"),
        percent_encode(pass, "user"),
        address.to_owned(),
      )
    }
    None => ("", "", authority)
  }
  guard parse_host_port(address, scheme) is Some((hostname, port)) else {
    return None
  }
  Some({
    scheme,
    authority: true,
    opaque_path: false,
    username,
    password,
    hostname,
    port,
    pathname: url_path(path, scheme),
    query,
    fragment,
  })
}

///|
fn relative_url(
  base_url : WebUrl,
  path : String,
  query : String,
  fragment : String,
) -> WebUrl? {
  if base_url.opaque_path &&
    !(path.is_empty() && query.is_empty() && !fragment.is_empty()) {
    return None
  }
  if path.is_empty() {
    let query = if query == "" { base_url.query } else { query }
    return Some({ ..base_url, query, fragment, })
  }
  let file = base_url.scheme == "file:"
  let previous = base_url.pathname
  let merged = if path.has_prefix("/") {
    // Relative slash paths on a file URL inherit its drive.
    if file &&
      !starts_drive(path[1:].to_owned()) &&
      previous.length() >= 3 &&
      is_drive(previous[1:3]) {
      previous[:3].to_owned() + path
    } else {
      path
    }
  } else if file && starts_drive(path) {
    path
  } else {
    let prefix = match previous.rev_before("/") {
      Some(dir) => dir.to_owned()
      None => ""
    }
    prefix + "/" + path
  }
  Some({
    ..base_url,
    pathname: url_path(merged, base_url.scheme),
    query,
    fragment,
  })
}

///|
fn parse_web_url(input : String, parent : WebUrl?) -> WebUrl? {
  let mut start = 0
  let mut end = input.length()
  while start < end && input[start].to_int() <= 32 {
    start += 1
  }
  while end > start && input[end - 1].to_int() <= 32 {
    end -= 1
  }
  let text = input[start:end]
    .to_owned()
    .replace_all(old="\t", new="")
    .replace_all(old="\n", new="")
    .replace_all(old="\r", new="")
  let (text, fragment) = match text.split_once("#") {
    Some((path, tail)) =>
      (path.to_owned(), "#" + percent_encode(tail.to_owned(), "fragment"))
    None => (text, "")
  }
  let (text, search) = match text.split_once("?") {
    Some((path, tail)) => (path.to_owned(), Some(tail.to_owned()))
    None => (text, None)
  }
  let (explicit, path) = extract_scheme(text)
  let scheme = if explicit.is_empty() {
    guard parent is Some(base_url) else { return None }
    base_url.scheme
  } else {
    explicit
  }
  let special = is_special(scheme)
  let query = match search {
    Some(value) =>
      "?" + percent_encode(value, if special { "special" } else { "query" })
    None => ""
  }
  let path = path_slashes(path, scheme)
  if path.has_prefix("//") {
    let tail = if special && scheme != "file:" {
      path.trim_start(chars="/").to_owned()
    } else {
      path[2:].to_owned()
    }
    return web_authority(scheme, tail, query, fragment)
  }
  if parent is Some(base_url) &&
    (explicit.is_empty() || (special && base_url.scheme == scheme)) {
    return relative_url(base_url, path, query, fragment)
  }
  if special && scheme != "file:" {
    return web_authority(
      scheme,
      path.trim_start(chars="/").to_owned(),
      query,
      fragment,
    )
  }
  let opaque_path = !special && !path.has_prefix("/")
  let pathname = if opaque_path {
    let encoded = percent_encode(path, "opaque")
    if encoded.has_suffix(" ") {
      encoded[:encoded.length() - 1].to_owned() + "%20"
    } else {
      encoded
    }
  } else {
    url_path(path, scheme)
  }
  Some({
    scheme,
    authority: scheme == "file:",
    opaque_path,
    username: "",
    password: "",
    hostname: "",
    port: "",
    pathname,
    query,
    fragment,
  })
}

///|
fn parse_url_fields(
  input : String,
  parent : String,
  has_parent : Bool,
) -> FixedArray[String] {
  let base_url = if has_parent {
    guard parse_web_url(parent, None) is Some(value) else { return [] }
    Some(value)
  } else {
    None
  }
  guard parse_web_url(input, base_url) is Some(u) else { return [] }
  [
    u.scheme,
    u.username,
    u.password,
    u.hostname,
    u.port,
    u.pathname,
    u.query,
    u.fragment,
    if u.authority {
      "//"
    } else {
      ""
    },
    if u.opaque_path {
      "opaque"
    } else {
      ""
    },
  ]
}

///|
fn host_fields(host : String, scheme : String) -> FixedArray[String] {
  match parse_host_port(host, scheme) {
    Some((hostname, port)) => [hostname, port]
    None => []
  }
}

///|
/// Component offsets in the serialized URL, including delimiters for an
/// empty query or fragment. The JS-facing URLContext uses UINT32_MAX for an
/// absent component. Its host_start points to '@' before the host, if any.
fn url_positions(
  protocol : String,
  slashes : String,
  username : String,
  password : String,
  hostname : String,
  port : String,
  path : String,
  query : String,
  fragment : String,
) -> FixedArray[Int32] {
  let scheme = match protocol {
    "http:" => 0
    "https:" => 2
    "ws:" => 3
    "ftp:" => 4
    "wss:" => 5
    "file:" => 6
    _ => 1
  }
  let user = protocol.length() + slashes.length() + username.length()
  let start = if password.is_empty() {
    user
  } else {
    user + 1 + password.length()
  }
  let auth = if username.is_empty() && password.is_empty() { 0 } else { 1 }
  let end = start + auth + hostname.length()
  let colon = if port.is_empty() { 0 } else { 1 + port.length() }
  let prefix = if slashes.is_empty() && path.has_prefix("//") { 2 } else { 0 }
  let pathname = end + colon + prefix
  let search = pathname + path.length()
  [
    protocol.length(),
    user,
    start,
    end,
    pathname,
    if query.is_empty() {
      -1
    } else {
      search
    },
    if fragment.is_empty() {
      -1
    } else {
      search + query.length()
    },
    scheme,
  ]
}

///|
extern "js" fn bind_urls(
  parse : (String, String, Bool) -> FixedArray[String],
  host : (String, String) -> FixedArray[String],
  path : (String, String) -> String,
  domain : (String, Bool) -> String,
  port : (String) -> String,
  special : (String) -> Bool,
  positions : (
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    String,
  ) -> FixedArray[Int32],
) -> Unit =
  #| (parseURL, parseHost, urlPath, urlDomain, defaultPort, special, urlPositions) => {
  #|   Object.assign(globalThis.__nodeMbt.utilsCore,
  #|     { parseURL, parseHost, urlPath, urlDomain, defaultPort, special, urlPositions });
  #| }

///|
fn install_urls() -> Unit {
  bind_urls(
    parse_url_fields, host_fields, url_path, url_domain, scheme_port, is_special,
    url_positions,
  )
}
