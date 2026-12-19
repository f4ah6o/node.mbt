///|
fn network_option(key : String) -> String {
  match key.replace_all(old="_", new="-") {
    "--dns-result-order" => "order"
    "--network-family-autoselection-attempt-timeout" => "timeout"
    "--network-family-autoselection"
    | "--enable-network-family-autoselection" => "auto"
    "--no-network-family-autoselection"
    | "--no-enable-network-family-autoselection" => "fixed"
    _ => ""
  }
}

///|
/// Startup parsing follows the unsigned decimal CLI option. Unlike the
/// runtime setter, it accepts zero and does not enforce a 10 ms minimum.
fn network_timeout(input : String) -> Double {
  let text = input.trim_start(chars=" \t\n\r\u000b\u000c")
  let negative = text.has_prefix("-")
  let digits = if negative || text.has_prefix("+") { text[1:] } else { text }
  let mut n = 0UL
  for c in digits {
    if !c.is_ascii_digit() {
      break
    }
    let digit = (c.to_int() - '0'.to_int()).to_uint64()
    if n > (0xffffffffffffffffUL - digit) / 10UL {
      return 0xffffffffffffffffUL.to_double()
    }
    n = n * 10UL + digit
  }
  (if negative { 0UL - n } else { n }).to_double()
}

///|
extern "js" fn publish_network_options(
  kind : (String) -> String,
  timeout : (String) -> Double,
) -> Unit =
  #| (kind, timeout) => { globalThis.__nodeMbt.net.options = { kind, timeout } }

///|
fn install_network_options() -> Unit {
  publish_network_options(network_option, network_timeout)
}
