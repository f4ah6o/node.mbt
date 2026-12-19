(module
  (import "env" "observe" (func $observe (param i32)))
  (func $start i32.const 17 call $observe)
  (start $start))
