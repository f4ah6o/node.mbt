///|
test "network option names and values" {
  assert_eq(network_option("--dns_result_order"), "order")
  assert_eq(network_option("--network-family-autoselection"), "auto")
  assert_eq(network_option("--enable-network-family-autoselection"), "auto")
  assert_eq(network_option("--no-network-family-autoselection"), "fixed")
  assert_eq(network_option("--unrelated"), "")
  assert_eq(network_timeout("0"), 0.0)
  assert_eq(network_timeout("  +001ms"), 1.0)
  assert_eq(network_timeout("60"), 60.0)
  assert_eq(network_timeout("invalid"), 0.0)
  assert_eq(network_timeout("-1"), 0xffffffffffffffffUL.to_double())
  assert_eq(
    network_timeout("18446744073709551616"),
    0xffffffffffffffffUL.to_double(),
  )
}
