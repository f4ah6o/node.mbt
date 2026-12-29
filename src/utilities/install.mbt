///|
extern "js" fn bind(
  format : (String, Int32, (Int32, String) -> String) -> String,
  quote : (String) -> String,
  symbol : (String) -> String,
  style : (String, FixedArray[String], FixedArray[String]) -> String,
  hex_color : (String) -> String,
  compare : (
    JSValue,
    JSValue,
    Bool,
    Bool,
    Bool,
    (JSValue) -> String,
    (JSValue, JSValue) -> Bool,
  ) -> Bool,
  scan_args : (
    FixedArray[String],
    (String) -> String,
    (String) -> String,
    Bool,
    (String, Int32, String, String, String, Int32, Bool) -> Unit,
  ) -> Unit,
) -> Unit =
  #| (format, quote, symbol, style, hexColor, compare, scanArgs) => {
  #|   globalThis.__nodeMbt.utilsCore = { format, quote, symbol, style, hexColor, compare, scanArgs };
  #| }

///|
pub fn install() -> Unit {
  bind(
    format_args, inspect_string, inspect_symbol, style_text, hex_color, deep_equal,
    scan_args,
  )
  install_codec()
  bind_inspect(inspect_rows, inspect_budget)
  bind_highlight(highlight_regexp)
  bind_expression(assertion_expression)
  bind_diff(emit_diff)
  install_urls()
  bind_pattern(pattern_split, pattern_compile, pattern_escape)
  bind_legacy(legacy_parts, legacy_join_path, legacy_address)
  bind_metadata(parse_env, parse_mime_params, invalid_mime_char, mime_value)
  install_runner()
  install_history()
  install_source_maps()
  install_order()
  install_tags()
  install_clock()
  install_limit()
  bind_snapshots(snapshot_read, snapshot_entry, snapshot_quote, snapshot_line)
}
