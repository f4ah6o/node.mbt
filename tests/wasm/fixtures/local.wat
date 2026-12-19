(module
  (memory (export "memory") 1 4)
  (func (export "load") (param i32) (result i32) local.get 0 i32.load8_u)
  (func (export "save") (param i32 i32) local.get 0 local.get 1 i32.store8)
  (func (export "expand") (result i32) i32.const 1 memory.grow))
