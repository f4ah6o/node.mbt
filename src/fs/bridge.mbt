///|
extern "js" fn bind(
  flags : (String, (String) -> Int32) -> Int32,
  file_type : (Int32) -> Int32,
  parent_end : (String) -> Int32,
  retryable : (String) -> Bool,
  read_size : (Double, Double, Int32) -> Int32,
  read_storage : (Double, Bool, Bool, Int32) -> String,
  transfer : (Bool, Bool, Int32, Bool) -> Transfer,
  bound_read : (Transfer, Int32, Bool) -> Unit,
  step : (Transfer, Double, Bool, Bool) -> String,
  amount : (Transfer) -> Int32,
  position : (Transfer) -> Int32,
) -> Unit =
  #| (flags, fileType, parentEnd, retryable, readSize, readStorage, transfer, boundRead, step, amount, position) => {
  #|   globalThis.__nodeMbt.fsCore = {
  #|     flags, fileType, parentEnd, retryable, readSize, readStorage, transfer, boundRead, step, amount, position
  #|   };
  #| }

///|
pub fn install() -> Unit {
  install_requests()
  install_watch()
  install_dir()
  install_tree()
  install_glob()
  install_writer()
  install_stream()
  install_handle()
  install_file_iter()
  bind(
    flags,
    file_type,
    parent_end,
    retryable,
    read_size,
    read_storage,
    new_transfer,
    Transfer::bound_read,
    Transfer::step,
    task => task.amount,
    task => task.position,
  )
}
