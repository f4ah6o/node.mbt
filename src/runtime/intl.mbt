///|
/// ICU numbers may contain nested spans: grouping separators are shorter
/// spans inside the integer. The adapter splits at each boundary.
fn number_field(field : Int32, negative : Bool) -> String {
  match field {
    0 => "integer"
    1 => "fraction"
    2 => "decimal"
    3 => "exponentSeparator"
    4 => "exponentMinusSign"
    5 => "exponentInteger"
    6 => "group"
    7 => "currency"
    8 => "percentSign"
    10 => if negative { "minusSign" } else { "plusSign" }
    11 => "unit"
    12 => "compact"
    13 => "approximatelySign"
    _ => "literal"
  }
}

///|
fn date_field(field : Int32) -> String {
  match field {
    0 => "era"
    1 | 18 | 20 => "year"
    2 | 26 => "month"
    3 => "day"
    4 | 5 | 15 | 16 => "hour"
    6 => "minute"
    7 => "second"
    8 => "fractionalSecond"
    9 | 19 | 25 => "weekday"
    14 | 35 | 36 => "dayPeriod"
    17 | 23 | 24 | 29 | 31 | 32 | 33 => "timeZoneName"
    30 => "yearName"
    34 => "relatedYear"
    _ => "literal"
  }
}

///|
fn number_precision(
  minimum : Int32,
  maximum : Int32,
  significant : Bool,
  strip : Bool,
) -> String {
  let optional = (maximum - minimum).max(0)
  let precision = if significant {
    "@".repeat(minimum) + "#".repeat(optional)
  } else if maximum == 0 {
    "precision-integer"
  } else {
    "." + "0".repeat(minimum) + "#".repeat(optional)
  }
  if strip {
    precision + "/w"
  } else {
    precision
  }
}

///|
fn rounding_mode(mode : String) -> String {
  match mode {
    "ceil" => "ceiling"
    "floor" => "floor"
    "expand" => "up"
    "trunc" => "down"
    "halfCeil" => "half-ceiling"
    "halfFloor" => "half-floor"
    "halfExpand" => "half-up"
    "halfTrunc" => "half-down"
    "halfEven" => "half-even"
    _ => ""
  }
}

///|
fn sign_display(display : String, accounting : Bool) -> String {
  let prefix = if accounting { "accounting-" } else { "" }
  match display {
    "always" => prefix + "always"
    "exceptZero" => prefix + "except-zero"
    "negative" => prefix + "negative"
    "never" => "never"
    _ => if accounting { "accounting" } else { "auto" }
  }
}

///|
fn date_symbol(component : String, width : String, cycle : String) -> String {
  let symbol = match component {
    "weekday" => "E"
    "era" => "G"
    "year" => "y"
    "month" => "M"
    "day" => "d"
    "hour" =>
      match cycle {
        "h11" => "K"
        "h12" => "h"
        "h23" => "H"
        "h24" => "k"
        _ => "j"
      }
    "minute" => "m"
    "second" => "s"
    "dayPeriod" => "B"
    "timeZoneName" =>
      return match width {
        "short" => "z"
        "long" => "zzzz"
        "shortOffset" => "O"
        "longOffset" => "OOOO"
        "shortGeneric" => "v"
        "longGeneric" => "vvvv"
        _ => ""
      }
    _ => return ""
  }
  let n = match width {
    "numeric" => 1
    "2-digit" => 2
    "short" => 3
    "long" => 4
    "narrow" => 5
    _ => 0
  }
  symbol.repeat(n)
}

///|
extern "js" fn bind_intl(
  number_field : (Int32, Bool) -> String,
  date_field : (Int32) -> String,
  precision : (Int32, Int32, Bool, Bool) -> String,
  rounding : (String) -> String,
  sign : (String, Bool) -> String,
  date_symbol : (String, String, String) -> String,
) -> Unit =
  #| (numberField, dateField, precision, rounding, sign, dateSymbol) => {
  #|   globalThis.__nodeMbt.intl = {numberField, dateField, precision, rounding, sign, dateSymbol};
  #| }

///|
fn install_intl() -> Unit {
  bind_intl(
    number_field, date_field, number_precision, rounding_mode, sign_display, date_symbol,
  )
}

///|
test "Intl translates requested precision and calendar fields without formatting values" {
  assert_eq(number_precision(2, 4, false, false), ".00##")
  assert_eq(number_precision(1, 3, true, false), "@##")
  assert_eq(number_precision(0, 0, false, false), "precision-integer")
  assert_eq(date_symbol("hour", "2-digit", "h23"), "HH")
  assert_eq(date_symbol("timeZoneName", "shortOffset", ""), "O")
  assert_eq(date_field(34), "relatedYear")
  assert_eq(number_field(10, true), "minusSign")
}
