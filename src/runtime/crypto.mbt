///|
/// Enforce Web Crypto's distinct algorithm names before entering the OpenSSL
/// provider. Its digest registry accepts aliases that the web API rejects.
fn web_digest(label : String) -> String {
  match label.to_lower() {
    "sha-1" => "SHA1"
    "sha-256" => "SHA256"
    "sha-384" => "SHA384"
    "sha-512" => "SHA512"
    _ => ""
  }
}

///|
priv struct HashState {
  hmac : Bool
  mut done : Bool
}

///|
fn hash_state(hmac : Bool) -> HashState {
  { hmac, done: false }
}

///|
fn hash_action(state : HashState, finish : Bool) -> String {
  if state.done {
    return if state.hmac && finish { "empty" } else { "ERR_CRYPTO_HASH_FINALIZED" }
  }
  if finish {
    state.done = true
  }
  "ok"
}

///|
/// Format version and variant fields after OpenSSL supplies the entropy.
fn uuid4(bytes : FixedArray[Byte]) -> String {
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  let out = StringBuilder()
  for i in 0..<16 {
    if i == 4 || i == 6 || i == 8 || i == 10 {
      out.write_char('-')
    }
    let n = bytes[i].to_int()
    if n < 16 {
      out.write_char('0')
    }
    out.write_string(n.to_string(radix=16))
  }
  out.to_string()
}

///|
extern "js" fn expose_crypto(
  web : (String) -> String,
  uuid : (FixedArray[Byte]) -> String,
  state : (Bool) -> HashState,
  action : (HashState, Bool) -> String,
) -> Unit =
  #| (web, uuid, state, action) => { globalThis.__nodeMbt.crypto = {web, uuid, state, action}; }

///|
fn install_crypto() -> Unit {
  expose_crypto(web_digest, uuid4, hash_state, hash_action)
}

///|
test "digest aliases are specific to the web and node APIs" {
  assert_eq(web_digest("sHa-384"), "SHA384")
  assert_eq(web_digest("SHA384"), "")
  let state = hash_state(false)
  assert_eq(hash_action(state, false), "ok")
  assert_eq(hash_action(state, true), "ok")
  assert_eq(hash_action(state, true), "ERR_CRYPTO_HASH_FINALIZED")
  let mac = hash_state(true)
  assert_eq(hash_action(mac, true), "ok")
  assert_eq(hash_action(mac, true), "empty")
  assert_eq(uuid4(FixedArray::make(16, 0xff)), "ffffffff-ffff-4fff-bfff-ffffffffffff")
}
