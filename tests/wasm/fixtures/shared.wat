(module
  (memory (import "host" "memory") 1 4 shared)
  (export "memory" (memory 0))
  (func (export "add") (param i32 i32) (result i32)
    local.get 0 local.get 1 i32.atomic.rmw.add)
  (func (export "read") (param i32) (result i32)
    local.get 0 i32.atomic.load)
  (func (export "grow") (param i32) (result i32)
    local.get 0 memory.grow)
  ;; LEB-encoded 254 contains 0xfe 0x01. That is an immediate value,
  ;; unrelated to the wait32 instruction that starts with the same bytes.
  (func (export "constant") (result i32) i32.const 254))
