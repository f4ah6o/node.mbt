///|
/// The public counters are microseconds. Decimal baselines are allowed,
/// including those ahead of the current snapshot, yielding a negative delta.
fn valid_counter(value : Double) -> Bool {
  value >= 0.0 && value <= 9007199254740991.0
}

///|
extern "js" fn counts(user : Double, system : Double) -> Value =
  #| (user, system) => ({user, system})

///|
extern "js" fn loop_sample(
  idle : Double,
  active : Double,
  utilization : Double,
) -> Value =
  #| (idle, active, utilization) => ({idle, active, utilization})

///|
fn loop_utilization(
  idle : Double,
  active : Double,
  previous_idle : Double,
  previous_active : Double,
) -> Value {
  let elapsed_idle = idle - previous_idle
  let elapsed_active = active - previous_active
  loop_sample(
    elapsed_idle,
    elapsed_active,
    elapsed_active / (elapsed_idle + elapsed_active),
  )
}

///|
extern "js" fn expose_usage(
  valid : (Double) -> Bool,
  delta : (Double, Double, Double, Double) -> Value,
  utilization : (Double, Double, Double, Double) -> Value,
) -> Unit =
  #| (valid, delta, utilization) => { globalThis.__nodeMbt.cpuCore = {valid, delta, utilization}; }

///|
fn install_usage() -> Unit {
  expose_usage(
    valid_counter,
    (user, system, previous_user, previous_system) => {
      counts(user - previous_user, system - previous_system)
    },
    loop_utilization,
  )
}
