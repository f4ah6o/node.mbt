///|
/// Each power of two above the exact range has the same number of
/// sub-buckets. Only nonempty counts consume storage. The virtual length
/// permits interoperable export without allocating an array sized for 2^63.
priv struct Distribution {
  unit : Int32
  half : Int32
  slots : Int32
  highest : Int64
  bins : Map[Int32, Int64]
  mut total : Int64
  mut exceeds : Int64
  mut raw_min : Int64
  mut raw_max : Int64
  alpha : Double
  threshold : Int64
  mut average : Double
  mut variance : Double
  mut error_rate : Double
}

///|
fn Distribution::new(
  lowest : Int64,
  highest : Int64,
  figures : Int32,
  alpha : Double,
  threshold : Int64,
) -> Distribution {
  let unit = 63 - lowest.clz()
  let mut precision = 1
  for i = 0; i < figures; i = i + 1 {
    precision *= 10
  }
  let half = 32 - (precision - 1).clz()
  let buckets = (64 - highest.clz() - unit - half).max(1)
  let slots = if unit + half >= 62 { 0 } else { (buckets + 1) << half }
  {
    unit,
    half,
    slots,
    highest,
    bins: {},
    total: 0L,
    exceeds: 0L,
    raw_min: 9223372036854775807L,
    raw_max: 0L,
    alpha,
    threshold,
    average: 0.0,
    variance: 0.0,
    error_rate: 0.0,
  }
}

///|
fn Distribution::index(self : Distribution, value : Int64) -> Int32 {
  let exponent = (63 - value.clz() - self.half - self.unit).max(0)
  (exponent << self.half) + (value >> (self.unit + exponent)).to_int()
}

///|
fn Distribution::span(self : Distribution, index : Int32) -> (Int64, Int64) {
  let exponent = ((index >> self.half) - 1).max(0)
  let shift = self.unit + exponent
  let low = (index - (exponent << self.half)).to_int64() << shift
  (low, 1L << shift)
}

///|
fn Distribution::ordered(self : Distribution) -> Array[Int32] {
  let keys = self.bins.keys().to_array()
  keys.sort()
  keys
}

///|
fn Distribution::increment(
  self : Distribution,
  index : Int32,
  count : Int64,
) -> Unit {
  self.bins[index] = self.bins.get_or_default(index, 0L) + count
  self.total += count
}

///|
/// For coordinated omission correction, equal-bucket missing samples can
/// be counted together even if the expected interval is one nanosecond.
fn Distribution::record(
  self : Distribution,
  value : Int64,
  interval : Int64,
) -> Unit {
  if value > self.highest {
    self.exceeds += 1L
    return
  }
  if self.alpha > 0.0 {
    let error = if self.threshold > 0L && value > self.threshold {
      1.0
    } else {
      0.0
    }
    if self.total == 0L {
      self.average = value.to_double()
      self.error_rate = error
    } else {
      let delta = value.to_double() - self.average
      self.average += self.alpha * delta
      self.variance = (1.0 - self.alpha) *
        (self.variance + self.alpha * delta * delta)
      self.error_rate += self.alpha * (error - self.error_rate)
    }
  }
  self.raw_max = self.raw_max.max(value)
  if interval <= 0L || value < interval {
    if value != 0L {
      self.raw_min = self.raw_min.min(value)
    }
    self.increment(self.index(value), 1L)
    return
  }
  let mut next = value
  while next >= interval {
    let index = self.index(next)
    let (low, _) = self.span(index)
    let count = (next - low.max(interval)) / interval + 1L
    self.increment(index, count)
    next -= count * interval
  }
  self.raw_min = self.raw_min.min(next + interval)
}

///|
fn Distribution::upper(self : Distribution, index : Int32) -> Int64 {
  let (low, width) = self.span(index)
  low + (width - 1L)
}

///|
fn Distribution::read(self : Distribution, property : String) -> Int64 {
  match property {
    "count" => self.total
    "exceeds" => self.exceeds
    "size" => self.slots.to_int64()
    "min" if self.bins.contains(0) => 0L
    "min" if self.total == 0L => self.raw_min
    "min" => self.span(self.index(self.raw_min)).0
    "max" if self.raw_max == 0L => 0L
    "max" => self.upper(self.index(self.raw_max))
    "rawMin" => self.raw_min
    _ => self.raw_max
  }
}

///|
fn Distribution::percentile(self : Distribution, percentile : Double) -> Int64 {
  let rank = (percentile * self.total.to_double() / 100.0 + 0.5)
    .to_int64()
    .max(1L)
  let mut count = 0L
  for index in self.ordered() {
    count += self.bins[index]
    if count >= rank {
      return self.upper(index)
    }
  }
  self.upper(0)
}

///|
fn Distribution::percentiles(
  self : Distribution,
  emit : (Double, Int64) -> Unit,
) -> Unit {
  let mut percentile = 0.0
  let mut count = 0L
  let mut low = 0L
  for index in self.ordered() {
    count += self.bins[index]
    low = self.span(index).0
    let reached = 100.0 * count.to_double() / self.total.to_double()
    while percentile <= reached && percentile < 100.0 {
      emit(percentile, low)
      percentile += (100.0 - percentile) / 2.0
      if count == self.total {
        break
      }
    }
  }
  emit(100.0, low)
}

///|
fn Distribution::lookup(
  self : Distribution,
  value : Int64,
  cumulative : Bool,
) -> Double {
  if self.total == 0L || value < 0L {
    return 0.0
  }
  let limit = self.index(value)
  if !cumulative {
    return self.bins.get_or_default(limit, 0L).to_double()
  }
  let mut count = 0L
  for index, n in self.bins {
    if index <= limit {
      count += n
    }
  }
  count.to_double() / self.total.to_double()
}

///|
fn Distribution::metric(self : Distribution, key : String) -> Double {
  match key {
    "ewmaMean" => return self.average
    "ewmaVariance" => return self.variance
    "ewmaErrorRate" => return self.error_rate
    "skewness" if self.total < 3L => return 0.0
    "kurtosis" if self.total < 4L => return 0.0
    _ => ()
  }
  let keys = self.ordered()
  let mut total = 0.0
  for index in keys {
    let (low, width) = self.span(index)
    total += (low + (width >> 1)).to_double() * self.bins[index].to_double()
  }
  let n = self.total.to_double()
  let mean = total / n
  if key == "mean" {
    return mean
  }
  let mut second = 0.0
  let mut higher = 0.0
  for index in keys {
    let (low, width) = self.span(index)
    let delta = (low + (width >> 1)).to_double() - mean
    let squared = delta * delta
    let multiple = squared * self.bins[index].to_double()
    second += multiple
    if key == "skewness" {
      higher += delta * multiple
    } else if key == "kurtosis" {
      higher += squared * multiple
    }
  }
  let variance = second / n
  if variance == 0.0 {
    return 0.0
  }
  match key {
    "skewness" => higher / n / (variance * variance.sqrt())
    "kurtosis" => higher / n / (variance * variance) - 3.0
    _ => variance.sqrt()
  }
}

///|
/// Return the occupied bins in ascending order for snapshots, CBOR export,
/// and comparisons. The externally visible count remains 64-bit.
fn Distribution::each(
  self : Distribution,
  emit : (Int32, Int64, Int64, Int64) -> Unit,
) -> Unit {
  for index in self.ordered() {
    let (low, width) = self.span(index)
    emit(index, low, width, self.bins[index])
  }
}

///|
fn Distribution::restore(
  self : Distribution,
  index : Int32,
  count : Int64,
) -> Bool {
  if index < 0 ||
    index >= self.slots ||
    count <= 0L ||
    count > 9223372036854775807L - self.total {
    return false
  }
  let (low, _) = self.span(index)
  if low > 0L {
    self.raw_min = self.raw_min.min(low)
  }
  self.raw_max = self.raw_max.max(low)
  self.increment(index, count)
  true
}

///|
fn Distribution::set_metadata(
  self : Distribution,
  raw_min : Int64,
  raw_max : Int64,
  exceeds : Int64,
  average : Double,
  variance : Double,
  error_rate : Double,
) -> Unit {
  if raw_min >= 0L {
    self.raw_min = raw_min
  }
  if raw_max >= 0L {
    self.raw_max = raw_max
  }
  self.exceeds = exceeds
  self.average = average
  self.variance = variance
  self.error_rate = error_rate
}

///|
fn Distribution::combine(
  self : Distribution,
  other : Distribution,
  operation : String,
) -> Bool {
  let strict = operation == "diff"
  let add = operation == "add"
  if strict && other.exceeds > self.exceeds {
    return false
  }
  // Snapshot the input to support add(self) and subtract(self).
  let incoming = other.bins.copy()
  for index, n in incoming {
    let (low, _) = other.span(index)
    let target = self.index(low)
    if add {
      if low > self.highest {
        self.exceeds += n
      } else if !self.restore(target, n) {
        return false
      }
    } else {
      let have = self.bins.get_or_default(target, 0L)
      if strict && have < n {
        return false
      }
      self.total -= have.min(n)
      if n >= have {
        self.bins.remove(target)
      } else {
        self.bins[target] = have - n
      }
    }
  }
  if add {
    self.exceeds += other.exceeds
  } else {
    self.exceeds = (self.exceeds - other.exceeds).max(0L)
    self.raw_min = 9223372036854775807L
    self.raw_max = 0L
    for index, _ in self.bins {
      let (low, _) = self.span(index)
      if low > 0L {
        self.raw_min = self.raw_min.min(low)
      }
      if index != 0 {
        self.raw_max = self.raw_max.max(self.upper(index))
      }
    }
  }
  true
}

///|
fn Distribution::compare_sample(
  self : Distribution,
  other : Distribution,
  key : String,
) -> Double {
  if self.total == 0L || other.total == 0L {
    return 0.0
  }
  let n = self.total.to_double()
  let m = other.total.to_double()
  if key == "cohensD" {
    if n < 2.0 || m < 2.0 {
      return 0.0
    }
    let a = self.metric("stddev")
    let b = other.metric("stddev")
    let pooled = ((a * a * n + b * b * m) / (n + m - 2.0)).sqrt()
    if pooled == 0.0 {
      return 0.0
    }
    return (self.metric("mean") - other.metric("mean")) / pooled
  }
  // Merge the two sorted sets of occupied bins. Compare by value even
  // when their selected precisions differ.
  let x = self.ordered()
  let y = other.ordered()
  let mut i = 0
  let mut j = 0
  let mut left = 0.0
  let mut right = 0.0
  let mut distance = 0.0
  let mut pairs = 0.0
  while i < x.length() || j < y.length() {
    let a = if i < x.length() {
      self.span(x[i]).0
    } else {
      9223372036854775807L
    }
    let b = if j < y.length() {
      other.span(y[j]).0
    } else {
      9223372036854775807L
    }
    if a <= b && i < x.length() {
      let weight = self.bins[x[i]].to_double()
      let tied = if a == b && j < y.length() {
        other.bins[y[j]].to_double()
      } else {
        0.0
      }
      pairs += weight * (right + tied * 0.5)
      left += weight
      i += 1
    }
    if b <= a && j < y.length() {
      right += other.bins[y[j]].to_double()
      j += 1
    }
    distance = distance.max((left / n - right / m).abs())
  }
  if key == "ksTest" {
    distance
  } else {
    2.0 * pairs / (n * m) - 1.0
  }
}

///|
extern "js" fn bind_histogram(
  make : (Int64, Int64, Int32, Double, Int64) -> Distribution,
  record : (Distribution, Int64, Int64) -> Unit,
  read : (Distribution, String) -> Int64,
  metric : (Distribution, String) -> Double,
  percentile : (Distribution, Double) -> Int64,
  percentiles : (Distribution, (Double, Int64) -> Unit) -> Unit,
  lookup : (Distribution, Int64, Bool) -> Double,
  each : (Distribution, (Int32, Int64, Int64, Int64) -> Unit) -> Unit,
  restore : (Distribution, Int32, Int64) -> Bool,
  metadata : (Distribution, Int64, Int64, Int64, Double, Double, Double) -> Unit,
  index : (Distribution, Int64) -> Int32,
  combine : (Distribution, Distribution, String) -> Bool,
  compare : (Distribution, Distribution, String) -> Double,
) -> Unit =
  #| (make, record, read, metric, percentile, percentiles, lookup, each, restore, metadata, index, combine, compare) => {
  #|   globalThis.__nodeMbt.webCore.histogram = {
  #|     make, record, read, metric, percentile, percentiles, lookup, each, restore, metadata, index, combine, compare
  #|   };
  #| }

///|
fn install_histogram() -> Unit {
  bind_histogram(
    Distribution::new,
    Distribution::record,
    Distribution::read,
    Distribution::metric,
    Distribution::percentile,
    Distribution::percentiles,
    Distribution::lookup,
    Distribution::each,
    Distribution::restore,
    Distribution::set_metadata,
    Distribution::index,
    Distribution::combine,
    Distribution::compare_sample,
  )
}
