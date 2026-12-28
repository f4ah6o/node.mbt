///|
/// QuickJS values and pending libuv requests are owned by one engine.
#external
type Engine

///|
#borrow(args)
extern "C" fn open_engine(args : Bytes) -> Engine = "nm_open"

///|
#borrow(engine, stage)
extern "C" fn invoke(engine : Engine, stage : Bytes) -> Int = "nm_invoke"

///|
#borrow(engine)
extern "C" fn Engine::stopped(engine : Engine) -> Bool = "nm_stopped"

///|
#borrow(engine)
extern "C" fn Engine::execute_job(engine : Engine) -> Bool = "nm_job"

///|
#borrow(engine)
extern "C" fn Engine::rejection(engine : Engine) -> Bool = "nm_rejection"

///|
#borrow(engine)
extern "C" fn Engine::has_io(engine : Engine) -> Bool = "nm_alive"

///|
#borrow(engine)
extern "C" fn Engine::poll(engine : Engine, timeout_ms : Int) -> Unit = "nm_poll"

///|
#borrow(engine)
extern "C" fn Engine::complete_one(engine : Engine) -> Bool = "nm_complete"

///|
#borrow(engine)
extern "C" fn Engine::close(engine : Engine) -> Int = "nm_close"

///|
/// Node drains the next-tick queue before a microtask checkpoint. A tick
/// posted *inside* a Promise waits for the entire microtask queue.
fn Engine::checkpoint(self : Engine) -> Unit {
  while !self.stopped() {
    // A handled throw leaves the remaining ticks ahead of the pending
    // microtasks. Resume them at the next callback boundary.
    if invoke(self, b"ticks") < 0 {
      return
    }
    while !self.stopped() && self.execute_job() {
      continue
    }
    if self.stopped() || (invoke(self, b"needsTicks") == 0 && !self.rejection()) {
      break
    }
  }
}

///|
fn Engine::alive(self : Engine) -> Bool {
  self.has_io() || invoke(self, b"hasRefs") != 0
}

///|
fn Engine::run(self : Engine) -> Int {
  if !self.stopped() {
    ignore(invoke(self, b"start"))
    self.checkpoint()
    // Includes beforeExit even if the loop starts without native handles.
    ignore(invoke(self, b"enterLoop"))
  }
  while !self.stopped() {
    if !self.alive() {
      if invoke(self, b"beforeExit") >= 0 {
        self.checkpoint()
      }
      if self.stopped() || !self.alive() {
        break
      }
    }
    self.poll(invoke(self, b"delay"))
    // libuv may finish a batch in one poll. Process one JS callback at a
    // time, including its ticks and Promise reactions, before the next.
    while !self.stopped() && self.complete_one() {
      self.checkpoint()
    }
    if !self.stopped() {
      let n = invoke(self, b"beginCheck")
      for i = 0; i < n && !self.stopped(); i = i + 1 {
        ignore(invoke(self, b"immediate"))
        if invoke(self, b"timerInterrupted") == 0 {
          self.checkpoint()
        }
      }
    }
    if !self.stopped() {
      let n = invoke(self, b"beginTimers")
      for i = 0; i < n && !self.stopped(); i = i + 1 {
        ignore(invoke(self, b"timer"))
        if invoke(self, b"timerInterrupted") == 0 || i + 1 == n {
          self.checkpoint()
        }
      }
    }
  }
  if !self.stopped() {
    ignore(invoke(self, b"exit"))
  }
  self.close()
}

///|
/// Worker threads own their JS contexts. This function pointer has no closed
/// over state; only borrowed engine handles cross this boundary.
extern "C" fn register_worker_runner(
  run : FuncRef[(Engine) -> Int],
) -> Unit = "nm_register_worker_runner"

///|
fn main {
  register_worker_runner(engine => engine.run())
  let args = @json.to_json(@env.args()).stringify()
  let engine = open_engine(@utf8.encode(args))
  let status = engine.run()
  @env.exit(status)
}
