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
  listener_id : (Server) -> Int32,
  traffic_class : (Double) -> Bool,
  seconds : (Double) -> Int32,
  order : (FixedArray[String], FixedArray[Int32]) -> FixedArray[Int32],
) -> Unit =
  #| (ip, allowed, rank, socket, step, ready, server, listen, count, listenerId, trafficClass, seconds, order) => {
  #|   globalThis.__nodeMbt.net = { ip, allowed, rank, socket, step, ready, server, listen, count, listenerId, trafficClass, seconds, order }
  #| }

///|
pub fn install() -> Unit {
  publish(
    ip_version, can_listen, family_rank, new_socket, socket_step, ready_state, new_server,
    server_step, count_clients, listener_id, valid_traffic_class, tcp_seconds, connection_order,
  )
  install_block_list()
  install_udp()
  install_dns()
  install_network_options()
}
