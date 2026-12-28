///|
test "IPv4 rejects shortened and ambiguous decimal forms" {
  for s in ["127.0.0.1", "255.0.120.20", "0.0.0.0"] {
    assert_eq(ip_version(s), 4)
  }
  for
    s in [
      "1", "1.2.3", "1.2.3.4.5", "256.1.1.1", "00.0.0.0", "1..2.3", "1.2.3.4.",
    ] {
    assert_eq(ip_version(s), 0)
  }
}

///|
test "IPv6 compression, scoped and mixed forms" {
  for
    s in [
      "::", "::1", "::ffff:127.0.0.1", "fe80::1%eth0", "0:1:2:3:4:5:6:7", "1:2:3:4:5:6:127.0.0.1",
    ] {
    assert_eq(ip_version(s), 6)
  }
  for
    s in [
      "1:", "1::2::3", ":::", "127.0.0.1::", "0:1:2:3:4:5:6:7::", "::1%", "::1%foo_bar",
      "::1.2.3.4:0", "::1::",
    ] {
    assert_eq(ip_version(s), 0)
  }
}

///|
test "automatic family selection starts at the first usable address" {
  let addresses : FixedArray[String] = [
    "bad", "::1", "::1", "::2", "127.0.0.1", "127.0.0.2", "::3",
  ]
  let order = connection_order(addresses, [4, 6, 6, 6, 4, 4, 6])
  assert_eq(order, [1, 4, 3, 5, 6])
  assert_eq(connection_order(addresses, [4, 4, 4, 0, 4, 4]), [4, 5])
  assert_eq(connection_order([], []), [])
}

///|
test "server close waits for the handle and accepted connections" {
  let s = new_server()
  assert_true(server_step(s, "start"))
  assert_true(server_step(s, "listen"))
  assert_true(server_step(s, "accept"))
  assert_true(server_step(s, "accept"))
  assert_true(server_step(s, "close"))
  assert_false(server_step(s, "accept"))
  assert_true(server_step(s, "disconnect"))
  assert_false(server_step(s, "drained"))
  assert_true(server_step(s, "unbind"))
  assert_false(server_step(s, "drained"))
  assert_true(server_step(s, "disconnect"))
  assert_true(server_step(s, "drained"))
  assert_false(server_step(s, "drained"))
  assert_true(server_step(s, "start"))
}

///|
test "stale listener registrations and connections spanning a restart" {
  let s = new_server()
  assert_true(server_step(s, "start"))
  let first = listener_id(s)
  assert_true(server_step(s, "start"))
  assert_true(first != listener_id(s))
  assert_true(server_step(s, "listen"))
  assert_false(server_step(s, "start"))
  assert_true(server_step(s, "accept"))
  assert_true(server_step(s, "close"))
  assert_true(server_step(s, "unbind"))
  assert_false(server_step(s, "drained"))
  assert_true(server_step(s, "start"))
  assert_true(server_step(s, "listen"))
  assert_eq(count_clients(s), 1)
  assert_true(server_step(s, "disconnect"))
  assert_false(server_step(s, "drained"))
  assert_true(server_step(s, "listening"))
}

///|
test "a reserved TCP source must connect before it can read" {
  let s = new_socket()
  assert_true(socket_step(s, "reserve"))
  assert_true(socket_step(s, "reserved"))
  assert_false(socket_step(s, "pending"))
  assert_false(socket_step(s, "read"))
  assert_true(socket_step(s, "start"))
  assert_false(socket_step(s, "reserved"))
  assert_true(socket_step(s, "connected"))
  assert_true(socket_step(s, "read"))
  let unused = new_socket()
  assert_true(socket_step(unused, "reserve"))
  assert_true(socket_step(unused, "destroy"))
  assert_true(socket_step(unused, "close"))
}

///|
test "connect options can be corrected before a request starts" {
  for reserved in [false, true] {
    let s = new_socket()
    if reserved {
      assert_true(socket_step(s, "reserve"))
    }
    for _ in 0..<2 {
      assert_true(socket_step(s, "prepare"))
      assert_eq(socket_step(s, "reserved"), reserved)
      assert_true(socket_step(s, "connecting"))
      assert_true(socket_step(s, "pending"))
      assert_eq(ready_state(s, true, true), "opening")
      assert_false(socket_step(s, "read"))
    }
    assert_true(socket_step(s, "start"))
    assert_false(socket_step(s, "prepare"))
    assert_false(socket_step(s, "reserved"))
    assert_true(socket_step(s, "retry"))
    assert_true(socket_step(s, "prepare"))
    assert_eq(socket_step(s, "reserved"), reserved)
    assert_true(socket_step(s, "start"))
    assert_true(socket_step(s, "connected"))
    assert_false(socket_step(s, "retry"))
    assert_false(socket_step(s, "prepare"))
  }
  let s = new_socket()
  assert_true(socket_step(s, "prepare"))
  assert_true(socket_step(s, "destroy"))
  assert_true(socket_step(s, "close"))
  assert_true(socket_step(s, "prepare"))
}

///|
test "a failed address stays visible until destroy without accepting reads" {
  let s = new_socket()
  assert_true(socket_step(s, "start"))
  assert_true(socket_step(s, "failed"))
  assert_false(socket_step(s, "connecting"))
  assert_false(socket_step(s, "pending"))
  assert_eq(ready_state(s, true, true), "open")
  assert_false(socket_step(s, "read"))
  assert_false(socket_step(s, "connected"))
  assert_true(socket_step(s, "destroy"))
  assert_true(socket_step(s, "close"))
}

///|
test "socket read pressure and one-shot close" {
  let s = new_socket()
  assert_true(socket_step(s, "start"))
  assert_eq(ready_state(s, true, true), "opening")
  assert_false(socket_step(s, "read"))
  assert_true(socket_step(s, "connected"))
  assert_true(socket_step(s, "read"))
  assert_false(socket_step(s, "read"))
  assert_true(socket_step(s, "data"))
  assert_true(socket_step(s, "read"))
  assert_true(socket_step(s, "eof"))
  assert_false(socket_step(s, "read"))
  assert_eq(ready_state(s, false, true), "writeOnly")
  assert_true(socket_step(s, "destroy"))
  assert_true(socket_step(s, "close"))
  assert_false(socket_step(s, "close"))
}

///|
test "a constructor abort can close before a transport exists" {
  let s = new_socket()
  assert_true(socket_step(s, "destroy"))
  assert_true(socket_step(s, "pending"))
  assert_true(socket_step(s, "close"))
  assert_true(socket_step(s, "initialize"))
  assert_eq(ready_state(s, true, true), "open")
  assert_true(socket_step(s, "start"))
  assert_false(socket_step(s, "initialize"))
  assert_true(socket_step(s, "destroy"))
  assert_true(socket_step(s, "close"))
}

///|
test "TCP traffic class and keepalive units" {
  assert_true(valid_traffic_class(0.0))
  assert_true(valid_traffic_class(255.0))
  assert_false(valid_traffic_class(256.0))
  assert_false(valid_traffic_class(-1.0))
  assert_false(valid_traffic_class(2.25))
  assert_eq(tcp_seconds(-1.0), 0)
  assert_eq(tcp_seconds(999.0), 0)
  assert_eq(tcp_seconds(5999.9), 5)
  assert_eq(tcp_seconds(-2001.0), -2)
  assert_eq(tcp_seconds(2147483648000.0), -2147483648)
  assert_eq(tcp_seconds(-2147483649000.0), 2147483647)
  assert_eq(tcp_seconds(4294967297000.0), 1)
  assert_eq(tcp_seconds(0.0 / 0.0), 0)
  assert_eq(tcp_seconds(1.0 / 0.0), 0)
}

///|
test "listen is limited to ephemeral loopback ports" {
  assert_true(can_listen("::1", 0))
  assert_true(can_listen("127.0.0.1", 0))
  assert_false(can_listen("0.0.0.0", 0))
  assert_false(can_listen("127.0.0.1", 80))
}

///|
test "BlockList maps IPv4 peers and checks arbitrary prefix lengths" {
  let rules = new_rules()
  let loopback = b"\x7f\x00\x00\x01"
  let mapped = b"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\xff\xff\x7f\x00\x00\x01"
  assert_true(
    change_rule(rules, true, "Address", "loopback", loopback, loopback, 0),
  )
  assert_true(blocked(rules, mapped))
  assert_true(change_rule(rules, true, "Address", "mapped", mapped, mapped, 0))
  let labels : Array[String] = []
  list_rules(rules, label => labels.push(label))
  assert_eq(labels.length(), 1)
  assert_eq(labels[0], "mapped")
  assert_true(
    change_rule(rules, false, "Address", "loopback", loopback, loopback, 0),
  )
  assert_false(blocked(rules, mapped))
  assert_true(
    change_rule(rules, true, "Subnet", "subnet", loopback, loopback, 31),
  )
  assert_true(blocked(rules, b"\x7f\x00\x00\x00"))
  assert_false(blocked(rules, b"\x7f\x00\x00\x02"))
  assert_false(
    change_rule(rules, true, "Range", "bad", loopback, b"\x00\x00\x00\x00", 0),
  )
}

///|
test "UDP reconnect and cancellation preserve one-shot close" {
  let s = datagram()
  assert_false(udp_step(s, "connect"))
  assert_true(udp_step(s, "bind"))
  assert_true(udp_step(s, "bound"))
  assert_true(udp_step(s, "connect"))
  assert_false(udp_step(s, "connect"))
  assert_true(udp_step(s, "disconnect"))
  assert_true(udp_step(s, "connect"))
  assert_true(udp_step(s, "close"))
  assert_false(udp_step(s, "connected"))
  assert_true(udp_step(s, "closed"))
  assert_false(udp_step(s, "closed"))
}

///|
test "resolution retries and one-shot completion" {
  let q = resolution("demo.test", 1, 2, 2)
  for status in [1, 2, 3, 4, 5] {
    assert_false(retry_resolution(response_error(status)))
  }
  assert_true(retry_resolution("ETIMEOUT"))
  assert_true(retry_resolution("ECONNREFUSED"))
  for i in [0, 1, 0, 1, -1] {
    assert_eq(next_server(q), i)
  }
  assert_true(finish_query(q))
  assert_false(finish_query(q))
}

///|
test "resolver endpoints distinguish IPv6 literals from explicit ports" {
  assert_eq(resolver_endpoint("127.0.0.1"), ["127.0.0.1", ""])
  assert_eq(resolver_endpoint("127.0.0.1:00053"), ["127.0.0.1", "00053"])
  assert_eq(resolver_endpoint("::1:5300"), ["::1:5300", ""])
  assert_eq(resolver_endpoint("::1:65535"), ["::1", "65535"])
  assert_eq(resolver_endpoint("[::1]:5300"), ["::1", "5300"])
  assert_eq(resolver_endpoint("[::1]"), ["::1", ""])
  assert_eq(resolver_endpoint("hostname"), [])
  assert_eq(resolver_endpoint("[::1"), [])
  assert_eq(resolver_endpoint("127.0.0.1:"), [])
}

///|
test "DNS retry delays double per round and respect maxTimeout" {
  let q = resolution("delay.test", 1, 2, 4)
  for expected in [100, 100, 200, 200, 400, 400, 800, 800] {
    assert_true(next_server(q) >= 0)
    assert_eq(retry_delay(q, 100, 0, 0.0), expected)
    assert_eq(retry_delay(q, 100, 100, 0.8), 100)
  }
  assert_eq(retry_delay(q, 100, 500, 0.5), 375)
  assert_eq(retry_delay(q, 1234567890, 0, 0.0), 2147483647)
  assert_eq(next_server(q), -1)
}

///|
test "aliases must start at the requested name" {
  let q = resolution("a.test.", 1, 2, 1)
  assert_true(add_alias(q, "A.test", "alias.test.", 30))
  assert_false(add_alias(q, "other.test", "foreign.test", 2))
  assert_false(add_alias(q, "alias.test", "a.test", 20))
  assert_true(add_alias(q, "alias.test", "final.test", 45))
  assert_eq(address_ttl(q, "FINAL.TEST.", 50), 30)
  assert_eq(address_ttl(q, "final.test", 10), 10)
  assert_true(answer_priority(28) < answer_priority(15))
  assert_true(answer_priority(2) < answer_priority(16))
  assert_true(accepts(q, "Alias.TEST", 1))
  assert_false(accepts(q, "alias.test", 28))
  assert_false(accepts(q, "foreign.test", 1))
  assert_eq(reverse_name(b"\x7f\x00\x00\x01"), "1.0.0.127.in-addr.arpa")
}
