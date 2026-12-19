///|
extern "js" fn bind(
  format : (String, Int, (Int, String) -> String) -> String,
  quote : (String) -> String,
  compare : (JSValue, JSValue, Bool, Bool, Bool) -> Bool,
  scan_args : (
    FixedArray[String],
    (String) -> String,
    (String) -> String,
    Bool,
    (String, Int, String, String, String, Int, Bool) -> Unit
  ) -> Unit,
) -> Unit =
  #| (format, quote, compare, scanArgs) => {
  #|   globalThis.__nodeMbt.utilsCore = { format, quote, compare, scanArgs };
  #| }

///|
pub fn install() -> Unit {
  bind(format_args, inspect_string, deep_equal, scan_args)
  install_codec()
  install_urls()
  bind_legacy(legacy_parts, legacy_join_path)
}
