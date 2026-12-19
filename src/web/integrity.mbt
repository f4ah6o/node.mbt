///|
/// Select the strongest supported Subresource Integrity algorithm, retaining
/// all matching digests of that strength. Hashing and comparison are performed
/// by node:crypto using the host crypto library.
fn integrity(raw : String, emit : (String) -> Unit) -> String {
  let mut strongest = ""
  let mut length = 0
  let expected = []
  let tokens = raw
    .replace_all(old="\t", new=" ")
    .replace_all(old="\r", new=" ")
    .replace_all(old="\n", new=" ")
    .replace_all(old="\u000c", new=" ")
  for token in tokens.split(" ") {
    guard token.split_once("-") is Some((algorithm, value)) else { continue }
    let strength = match algorithm {
      "sha256" => 43
      "sha384" => 64
      "sha512" => 86
      _ => continue
    }
    if strength < length {
      continue
    }
    if strength > length {
      expected.clear()
      strongest = algorithm.to_owned()
      length = strength
    }
    let value = match value.split_once("?") {
      Some((digest, _)) => digest
      None => value
    }
    let encoded = value.trim_end(chars="=")
    if encoded.length() != length || value.length() > (length + 3) / 4 * 4 {
      continue
    }
    let digest = encoded
      .to_owned()
      .replace_all(old="-", new="+")
      .replace_all(old="_", new="/")
    if digest.all(c => c is ('a'..<='z' | 'A'..<='Z' | '0'..<='9' | '+' | '/')) {
      expected.push(digest)
    }
  }
  for item in expected {
    emit(item)
  }
  strongest
}
