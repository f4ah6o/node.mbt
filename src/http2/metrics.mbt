///|
/// Session wire counters come from nghttp2. Keep application data bytes and
/// monotonic timestamps here so a split DATA or HEADERS frame counts once.
priv struct SessionMetrics {
  mut opened : Int32
  mut finished : Int32
  mut peak : Int32
  mut elapsed : Double
}

///|
priv struct StreamMetrics {
  session : SessionMetrics
  start : Double
  mut read : Double
  mut sent : Double
  mut first_read : Double?
  mut first_sent : Double?
  mut first_header : Double?
}

///|
fn SessionMetrics::new() -> SessionMetrics {
  { opened: 0, finished: 0, peak: 0, elapsed: 0.0, }
}

///|
fn SessionMetrics::begin(self : SessionMetrics, now : Double) -> StreamMetrics {
  self.opened += 1
  let active = self.opened - self.finished
  if active > self.peak {
    self.peak = active
  }
  {
    session: self,
    start: now,
    read: 0.0,
    sent: 0.0,
    first_read: None,
    first_sent: None,
    first_header: None,
  }
}

///|
fn StreamMetrics::record(
  self : StreamMetrics,
  event : String,
  size : Double,
  now : Double,
) -> Unit {
  match event {
    "headers" if self.first_header is None =>
      self.first_header = Some(now - self.start)
    "read" if size > 0 => {
      self.read += size
      if self.first_read is None {
        self.first_read = Some(now - self.start)
      }
    }
    "sent" if size > 0 => {
      self.sent += size
      if self.first_sent is None {
        self.first_sent = Some(now - self.start)
      }
    }
    _ => ()
  }
}

///|
fn StreamMetrics::finish(
  self : StreamMetrics,
  now : Double,
) -> FixedArray[Double] {
  self.session.finished += 1
  self.session.elapsed += now - self.start
  [
    self.read,
    self.sent,
    self.first_read.unwrap_or(0.0),
    self.first_sent.unwrap_or(0.0),
    self.first_header.unwrap_or(0.0),
  ]
}

///|
fn SessionMetrics::summary(self : SessionMetrics) -> FixedArray[Double] {
  let average = if self.finished == 0 {
    0.0
  } else {
    self.elapsed / self.finished.to_double()
  }
  [self.peak.to_double(), average, self.opened.to_double()]
}

///|
extern "js" fn register_metrics(
  start : () -> SessionMetrics,
  begin : (SessionMetrics, Double) -> StreamMetrics,
  record : (StreamMetrics, String, Double, Double) -> Unit,
  finish : (StreamMetrics, Double) -> FixedArray[Double],
  summary : (SessionMetrics) -> FixedArray[Double],
) -> Unit =
  #| (metrics, begin, record, finish, summary) => {
  #|   Object.assign(globalThis.__nodeMbt.http2Codec, {
  #|     metrics, begin, record,
  #|     streamStats(stream, id, now) {
  #|       const [bytesRead, bytesWritten, timeToFirstByte, timeToFirstByteSent,
  #|         timeToFirstHeader] = finish(stream, now);
  #|       return { bytesRead, bytesWritten, id, timeToFirstByte, timeToFirstByteSent, timeToFirstHeader };
  #|     },
  #|     sessionStats(session) {
  #|       const [maxConcurrentStreams, streamAverageDuration, streamCount] = summary(session);
  #|       return { maxConcurrentStreams, streamAverageDuration, streamCount };
  #|     }
  #|   });
  #| }
