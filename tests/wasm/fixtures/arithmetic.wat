(module
  (@custom "sample" "one")
  (@custom "sample" "二")
  (func (export "add") (param i32 i32) (result i32)
    local.get 0 local.get 1 i32.add)
  (func (export "div") (param i32 i32) (result i32)
    local.get 0 local.get 1 i32.div_s)
  (func (export "numbers") (param i64 f32 f64) (result i64 f32 f64)
    local.get 0 i64.const 2 i64.mul
    local.get 1 f32.const 1.5 f32.add
    local.get 2 f64.neg)
  (func (export "simd") (param i32) (result i32)
    local.get 0 i32x4.splat
    v128.const i32x4 7 9 11 13
    i32x4.add i32x4.extract_lane 2)
  (func (export "echo") (param externref) (result externref)
    local.get 0)
  (func (export "spin")
    (loop $next br $next))
  (func (export "trap") unreachable))
