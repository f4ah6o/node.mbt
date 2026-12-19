///|
test "signature metadata retains platform names outside known aliases" {
  assert_eq(signature_name("id-ecPublicKey", "SHA384"), "ECDSA+SHA384")
  assert_eq(signature_name("RSASSA-PSS", "SHA256"), "RSA-PSS+SHA256")
  assert_eq(signature_name("rsaEncryption", "SHA512"), "RSA+SHA512")
  assert_eq(signature_name("ED25519", "UNDEF"), "Ed25519+UNDEF")
  assert_eq(signature_name("ED448", "UNDEF"), "Ed448+UNDEF")
  assert_eq(signature_name("platform", "UNDEF"), "platform+UNDEF")
}

///|
test "client identity check precedes application data" {
  let s = create(false, false)
  assert_true(advance(s, "start"))
  assert_false(advance(s, "send"))
  assert_false(advance(s, "receive"))
  assert_eq(negotiate(s, false), "reject")
  assert_false(advance(s, "secure"))
  assert_true(advance(s, "destroy"))
  assert_eq(negotiate(s, true), "")
}

///|
test "server requires client authentication only when requested" {
  let authenticated = create(true, true)
  assert_true(advance(authenticated, "start"))
  assert_eq(negotiate(authenticated, false), "reject")
  let server = create(true, false)
  assert_true(advance(server, "start"))
  assert_eq(negotiate(server, false), "secureConnection")
  assert_true(advance(server, "receive"))
  assert_true(advance(server, "peerClose"))
  assert_false(advance(server, "receive"))
  assert_true(advance(server, "send"))
  assert_true(advance(server, "finish"))
  assert_false(advance(server, "finish"))
  assert_false(advance(server, "send"))
  assert_true(advance(server, "destroy"))
  assert_false(advance(server, "destroy"))
}

///|
test "client close allows a final authenticated response" {
  let client = create(false, false)
  assert_true(advance(client, "start"))
  assert_eq(negotiate(client, true), "secureConnect")
  assert_eq(negotiate(client, true), "")
  assert_true(advance(client, "finish"))
  assert_true(advance(client, "receive"))
  assert_true(advance(client, "peerClose"))
  assert_true(advance(client, "ended"))
}

///|
test "wire protocol list boundaries" {
  assert_true(valid_protocols(b""))
  assert_true(valid_protocols(b"\x02h2\x08http/1.1"))
  assert_false(valid_protocols(b"\x00"))
  assert_false(valid_protocols(b"\x02h2\x04abc"))
}

///|
test "selecting an identity retains certificate revocation checks" {
  assert_eq(select_trust(false, 1, 0, false), "identity")
  assert_eq(select_trust(true, 0, 1, false), "selected")
  assert_eq(select_trust(true, 1, 1, true), "selected")
  assert_eq(select_trust(true, 1, 0, false), "retain")
  assert_eq(select_trust(true, 1, 1, false), "reject")
}

///|
test "application byte totals ignore handshake traffic and persist after close" {
  let s = create(false, false)
  assert_eq(application_bytes(s, true, 5), 5.0)
  assert_eq(application_bytes(s, false, 2048), 0.0)
  assert_true(advance(s, "start"))
  assert_true(advance(s, "pause"))
  assert_eq(negotiate(s, true), "secureConnect")
  assert_true(advance(s, "paused"))
  assert_true(advance(s, "resume"))
  assert_false(advance(s, "paused"))
  assert_eq(application_bytes(s, true, 2147483647), 2147483652.0)
  assert_eq(application_bytes(s, false, 17), 17.0)
  assert_true(advance(s, "destroy"))
  assert_eq(application_bytes(s, true, 1), 2147483652.0)
  assert_eq(application_bytes(s, false, 1), 17.0)
  assert_false(fragment_size(511))
  assert_true(fragment_size(512))
  assert_true(fragment_size(16384))
  assert_false(fragment_size(16385))
}

///|
test "name selection keeps pending data inaccessible" {
  let s = create(true, true)
  assert_true(advance(s, "start"))
  assert_true(advance(s, "choose"))
  assert_eq(negotiate(s, true), "")
  assert_false(advance(s, "receive"))
  assert_true(advance(s, "selected"))
  assert_false(advance(s, "selected"))
  assert_eq(negotiate(s, true), "secureConnection")
  assert_true(match_context("*.service.test", "worker.service.test"))
  assert_true(match_context("A.test", "a.test"))
  assert_false(match_context("*.service.test", "a.b.service.test"))
  assert_false(match_context("*.service.test", "service.test"))
  assert_eq(peer_name("host.service.test."), "host.service.test")
  assert_eq(peer_name("host.service.test.."), "host.service.test.")
  assert_eq(peer_name("::1"), "::1")
}
