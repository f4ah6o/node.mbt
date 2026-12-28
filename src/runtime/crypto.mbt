///|
/// Enforce Web Crypto's distinct algorithm names before entering the OpenSSL
/// provider. Its digest registry accepts aliases that the web API rejects.
fn web_digest(label : String) -> String {
  match label.to_lower() {
    "sha-1" => "SHA1"
    "sha-256" => "SHA256"
    "sha-384" => "SHA384"
    "sha-512" => "SHA512"
    "sha3-256" => "SHA3-256"
    "sha3-384" => "SHA3-384"
    "sha3-512" => "SHA3-512"
    "cshake128" => "SHAKE128"
    "cshake256" => "SHAKE256"
    _ => ""
  }
}

///|
/// Node's generateKey lengths are in bits. HMAC discards a fractional byte.
fn secret_bytes(kind : String, bits : Int32) -> Int32 {
  match kind {
    "hmac" if bits >= 8 => bits / 8
    "aes" if bits == 128 || bits == 192 || bits == 256 => bits / 8
    _ => -1
  }
}

///|
/// For Web Crypto, omitting the HMAC length selects the hash block size.
fn hmac_default_bits(hash : String) -> Int32 {
  match hash {
    "SHA1" | "SHA256" => 512
    "SHA384" | "SHA512" => 1024
    _ => 0
  }
}

///|
fn hmac_permission(usage : String) -> Int32 {
  match usage {
    "sign" => 1
    "verify" => 2
    _ => 0
  }
}

///|
priv struct HashState {
  hmac : Bool
  mut done : Bool
}

///|
fn hash_state(hmac : Bool) -> HashState {
  { hmac, done: false, }
}

///|
fn hash_action(state : HashState, finish : Bool) -> String {
  if state.done {
    return if state.hmac && finish {
      "empty"
    } else {
      "ERR_CRYPTO_HASH_FINALIZED"
    }
  }
  if finish {
    state.done = true
  }
  "ok"
}

///|
/// Format version and variant fields after OpenSSL supplies the entropy.
fn format_uuid(bytes : FixedArray[Byte], version : Byte) -> String {
  bytes[6] = (bytes[6] & 0x0f) | version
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
fn uuid4(bytes : FixedArray[Byte]) -> String {
  format_uuid(bytes, 0x40)
}

///|
/// RFC 9562 stores a 48-bit millisecond timestamp in network byte order.
fn uuid7(bytes : FixedArray[Byte], milliseconds : Double) -> String {
  let mut rest = milliseconds
  for i = 5; i >= 0; i = i - 1 {
    bytes[i] = (rest % 256.0).to_int().to_byte()
    rest = (rest / 256.0).floor()
  }
  format_uuid(bytes, 0x70)
}

///|
fn cipher_iv_length(mode : String, bytes : Int32, fixed : Int32) -> Bool {
  match mode {
    "ccm" => bytes >= 7 && bytes <= 13
    "ocb" => bytes >= 1 && bytes <= 15
    "gcm" => bytes > 0
    _ => bytes == fixed
  }
}

///|
/// -1 denotes an omitted option. The decryption side requires the
/// negotiated length and never infers a shorter tag from the data.
fn cipher_tag_length(mode : String, bytes : Int32) -> Int32 {
  match mode {
    "gcm" =>
      if bytes == -1 {
        16
      } else if bytes == 4 || bytes == 8 || (bytes >= 12 && bytes <= 16) {
        bytes
      } else {
        -1
      }
    "ccm" =>
      if bytes >= 4 && bytes <= 16 && bytes % 2 == 0 {
        bytes
      } else {
        -1
      }
    "ocb" => if bytes >= 0 && bytes <= 16 { bytes } else { -1 }
    "chacha20-poly1305" =>
      if bytes == -1 {
        16
      } else if bytes >= 1 && bytes <= 16 {
        bytes
      } else {
        -1
      }
    "siv" | "gcm-siv" => if bytes == -1 || bytes == 16 { 16 } else { -1 }
    _ => 0
  }
}

///|
extern "js" fn expose_crypto(
  web : (String) -> String,
  uuid : (FixedArray[Byte]) -> String,
  uuid_v7 : (FixedArray[Byte], Double) -> String,
  state : (Bool) -> HashState,
  action : (HashState, Bool) -> String,
  size : (String, Int32) -> Int32,
  block : (String) -> Int32,
  usage : (String) -> Int32,
  iv_length : (String, Int32, Int32) -> Bool,
  tag_length : (String, Int32) -> Int32,
) -> Unit =
  #| (web, uuid, uuid7, state, action, size, block, usage, ivLength, tagLength) => {
  #|   globalThis.__nodeMbt.crypto = { web, uuid, uuid7, state, action, size, block, usage, ivLength, tagLength }
  #| }

///|
fn install_crypto() -> Unit {
  expose_crypto(
    web_digest, uuid4, uuid7, hash_state, hash_action, secret_bytes, hmac_default_bits,
    hmac_permission, cipher_iv_length, cipher_tag_length,
  )
}

///|
test "UUID v7 keeps the timestamp and random low bits" {
  assert_eq(
    uuid7(FixedArray::make(16, 0xff), 1108152157446.0),
    "01020304-0506-7fff-bfff-ffffffffffff",
  )
  assert_eq(
    uuid7(FixedArray::make(16, 0), 281474976710655.0),
    "ffffffff-ffff-7000-8000-000000000000",
  )
}

///|
test "secret key units and HMAC operation permissions" {
  assert_eq(secret_bytes("hmac", 263), 32)
  assert_eq(secret_bytes("hmac", 7), -1)
  assert_eq(secret_bytes("aes", 192), 24)
  assert_eq(secret_bytes("aes", 200), -1)
  assert_eq(hmac_default_bits(web_digest("SHA-256")), 512)
  assert_eq(hmac_default_bits(web_digest("sha-384")), 1024)
  assert_eq(hmac_permission("sign") | hmac_permission("verify"), 3)
  assert_eq(hmac_permission("encrypt"), 0)
}

///|
test "digest aliases are specific to the web and node APIs" {
  assert_eq(web_digest("sHa-384"), "SHA384")
  assert_eq(web_digest("SHA384"), "")
  assert_eq(web_digest("sHa3-384"), "SHA3-384")
  assert_eq(web_digest("SHA3-224"), "")
  assert_eq(web_digest("cShake128"), "SHAKE128")
  assert_eq(web_digest("SHAKE128"), "")
  let state = hash_state(false)
  assert_eq(hash_action(state, false), "ok")
  assert_eq(hash_action(state, true), "ok")
  assert_eq(hash_action(state, true), "ERR_CRYPTO_HASH_FINALIZED")
  let mac = hash_state(true)
  assert_eq(hash_action(mac, true), "ok")
  assert_eq(hash_action(mac, true), "empty")
  assert_eq(
    uuid4(FixedArray::make(16, 0xff)),
    "ffffffff-ffff-4fff-bfff-ffffffffffff",
  )
}

///|
test "authenticated cipher lengths require a negotiated tag and valid nonce" {
  assert_true(cipher_iv_length("gcm", 12, 12))
  assert_false(cipher_iv_length("gcm", 0, 12))
  assert_true(cipher_iv_length("ccm", 7, 12))
  assert_true(cipher_iv_length("ccm", 13, 12))
  assert_false(cipher_iv_length("ccm", 14, 12))
  assert_false(cipher_iv_length("ocb", 16, 12))
  assert_false(cipher_iv_length("cbc", 15, 16))
  assert_eq(cipher_tag_length("gcm", -1), 16)
  assert_eq(cipher_tag_length("gcm", 11), -1)
  assert_eq(cipher_tag_length("gcm", 12), 12)
  assert_eq(cipher_tag_length("ccm", -1), -1)
  assert_eq(cipher_tag_length("ccm", 5), -1)
  assert_eq(cipher_tag_length("ccm", 10), 10)
  assert_eq(cipher_tag_length("ocb", -1), -1)
  assert_eq(cipher_tag_length("siv", 15), -1)
  assert_eq(cipher_tag_length("chacha20-poly1305", -1), 16)
}
