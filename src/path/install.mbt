///|
extern "js" fn attach(
  normalize : (String, Bool) -> String,
  join : (FixedArray[String], Bool) -> String,
  resolve : (Int32, (Int32) -> String, (String) -> String, Bool) -> String,
  relative : (String, String, Bool) -> String,
  absolute : (String, Bool) -> Bool,
  dirname : (String, Bool) -> String,
  basename : (String, String, Bool) -> String,
  extname : (String, Bool) -> String,
  parse : (String, Bool) -> FixedArray[String],
  format : (String, Bool, String, String, String, Bool) -> String,
  namespaced : (String, String) -> String,
  matches_glob : (String, String, Bool) -> Bool,
  expand_glob : (String) -> FixedArray[String],
) -> Unit =
  #| (normalize, join, resolve, relative, absolute, dirname, basename,
  #|  extname, parse, format, namespaced, matchesGlob, expandGlob) => {
  #|   globalThis.__nodeMbt.pathCore = { normalize, join, resolve, relative,
  #|     absolute, dirname, basename, extname, parse, format, namespaced, matchesGlob, expandGlob };
  #| }

///|
#export_name("install")
pub fn install() -> Unit {
  attach(
    normalize, join, resolve, relative, absolute, dirname, basename, extname, parse,
    format, namespaced, matches_glob, expand_glob,
  )
}
