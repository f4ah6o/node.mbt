///|
extern "js" fn publish(
  ip : (String) -> Int32,
  allowed : (String, Int32) -> Bool,
  rank : (String, Int32) -> Int32,
  socket : () -> Socket,
  step : (Socket, String) -> Bool,
  ready : (Socket, Bool, Bool) -> String,
  server : () -> Server,
  listen : (Server, String) -> Bool,
  count : (Server) -> Int32,
  traffic_class : (Double) -> Bool,
  seconds : (Double) -> Int32,
) -> Unit =
  #| (ip, allowed, rank, socket, step, ready, server, listen, count, trafficClass, seconds) => {
  #|   globalThis.__nodeMbt.net = { ip, allowed, rank, socket, step, ready, server, listen, count, trafficClass, seconds }
  #| }

///|
pub fn install() -> Unit {
  publish(
    ip_version, can_listen, family_rank, new_socket, socket_step, ready_state, new_server,
    server_step, count_clients, valid_traffic_class, tcp_seconds,
  )
  install_block_list()
  install_udp()
  install_dns()
}
