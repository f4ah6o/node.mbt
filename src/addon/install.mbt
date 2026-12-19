///|
extern "js" fn expose(inspect : (Bytes) -> String) -> Unit =
  #| inspect => { globalThis.__nodeMbt.addon = { inspect }; }

///|
pub fn install() -> Unit {
  expose(inspect_elf)
}
