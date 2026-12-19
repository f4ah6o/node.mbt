///|
/// Select the framing before writing the first octet of a request or response.
/// Only end(data) on a previously unwritten message has a known final size.
fn outgoing(
  request : Bool,
  verb : String,
  status : Int32,
  known_size : Bool,
  length_present : Bool,
  transfer : String,
  trailers : Bool,
  auto_length : Bool,
  auto_chunk : Bool,
  chunk_default : Bool,
) -> String {
  if !request && !response_body(verb, status) {
    return "none"
  }
  if !transfer.is_empty() {
    return if has_token(transfer, "chunked") { "chunked" } else { "untilClose" }
  }
  if length_present {
    return "fixed"
  }
  if request && !chunk_default {
    return "empty"
  }
  if known_size && auto_length && !trailers {
    "addLength"
  } else if auto_chunk && chunk_default {
    "addChunked"
  } else {
    "untilClose"
  }
}

///|
/// A corked HTTP/1.1 message emits one chunk for the entire batch. Its
/// prefix, trailing CRLF and unsent headers count towards backpressure.
/// Use the byte count, even when a JS socket measures strings in code units.
fn pending_chunk_size(length : Double, headers : Int32) -> Double {
  if length <= 0 {
    return 0
  }
  let mut total = length + headers.to_double() + 5
  let mut units = length
  while units >= 16 {
    units = units / 16
    total = total + 1
  }
  total
}

///|
fn chunk_prefix(length : Double) -> String {
  length.to_uint64().to_string(radix=16) + "\r\n"
}

///|
extern "js" fn register(
  make : (String, Int32, Int32, Bool) -> Parser,
  release : (Parser) -> Unit,
  resize : (Double) -> Unit,
  capacity : () -> Double,
  advance : (Parser, Bytes, Int32, Bool) -> Int32,
  event : (Parser) -> String,
  payload : (Parser) -> String,
  body_start : (Parser) -> Int32,
  idle : (Parser) -> Bool,
  token : (String) -> Bool,
  value : (String) -> Bool,
  link : (String) -> Bool,
  has_token : (String, String) -> Bool,
  field_join : (String, Bool) -> String,
  ascii_match : (String, String) -> Bool,
  skip_body : (Parser) -> Unit,
  pair_limit : (Parser, Int32) -> Unit,
  methods_json : String,
  frame : (Bool, String, Int32, Bool, Bool, String, Bool, Bool, Bool, Bool) -> String,
  pending_chunk_size : (Double, Int32) -> Double,
  chunk_prefix : (Double) -> String,
) -> Unit =
  #| (make, release, resize, capacity, advance, event, payload, bodyStart, idle, token, value, link, hasToken, fieldJoin, asciiMatch, skipBody, pairLimit, methods, frame, pendingChunkSize, chunkPrefix) => {
  #|   globalThis.__nodeMbt.httpCodec = {
  #|     make, release, resize, capacity, advance, event, payload, bodyStart, idle, token, value, link, frame,
  #|     hasToken, fieldJoin, asciiMatch, skipBody, pairLimit, methods: JSON.parse(methods), pendingChunkSize, chunkPrefix
  #|   };
  #| }

///|
pub fn install() -> Unit {
  let pool : ParserPool = { idle: [], capacity: 1000.0, }
  register(
    (verb, size, count, join) => pool.acquire(verb, size, count, join),
    p => pool.release(p),
    n => pool.resize(n),
    () => pool.capacity,
    Parser::advance,
    p => p.event,
    p => p.payload,
    p => p.body_start,
    Parser::idle,
    valid_token,
    valid_value,
    valid_link,
    has_token,
    field_join,
    ascii_match,
    Parser::skip_body,
    Parser::set_pair_limit,
    Json(methods).stringify(),
    outgoing,
    pending_chunk_size,
    chunk_prefix,
  )
  install_policy(
    dispatch_request, body_by_default, connection_header, fetch_value, websocket_mask,
    release_action, idle_timeout, request_expired, valid_target, authority_host,
    client_authority, client_host, client_close,
  )
}
