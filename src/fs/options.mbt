///|
/// Numeric flag values come from the host's fcntl.h.
fn flags(value : String, get : (String) -> Int32) -> Int32 {
  let read = get("O_RDONLY")
  let update = get("O_RDWR")
  let write = get("O_WRONLY")
  let create = get("O_CREAT")
  let append = create | get("O_APPEND")
  let replace = create | get("O_TRUNC")
  let exclusive = get("O_EXCL")
  let sync = get("O_SYNC")
  match value {
    "r" => read
    "rs" | "sr" => read | sync
    "r+" => update
    "rs+" | "sr+" => update | sync
    "w" => write | replace
    "wx" | "xw" => write | replace | exclusive
    "w+" => update | replace
    "wx+" | "xw+" => update | replace | exclusive
    "a" => write | append
    "ax" | "xa" => write | append | exclusive
    "as" | "sa" => write | append | sync
    "a+" => update | append
    "ax+" | "xa+" => update | append | exclusive
    "as+" | "sa+" => update | append | sync
    _ => -1
  }
}

///|
/// Return the corresponding UV_DIRENT_* category for a POSIX st_mode.
fn file_type(mode : Int32) -> Int32 {
  match mode & 0xf000 {
    0x8000 => 1
    0x4000 => 2
    0xa000 => 3
    0x1000 => 4
    0xc000 => 5
    0x2000 => 6
    0x6000 => 7
    _ => 0
  }
}

///|
/// Do not resolve or normalize the path. Both "link/.." and duplicate
/// separators can affect the filesystem result and the returned prefix.
fn parent_end(path : String) -> Int32 {
  let mut end = path.length()
  while end > 0 && path[end - 1] == '/' {
    end -= 1
  }
  while end > 0 && path[end - 1] != '/' {
    end -= 1
  }
  if end > 1 {
    end - 1
  } else {
    end
  }
}

///|
fn retryable(code : String) -> Bool {
  match code {
    "EBUSY" | "EMFILE" | "ENFILE" | "ENOTEMPTY" | "EPERM" => true
    _ => false
  }
}

///|
fn read_size(start : Double, end : Double, requested : Int32) -> Int32 {
  let remaining = end - start + 1.0
  if remaining <= 0.0 {
    0
  } else if remaining < requested.to_double() {
    remaining.to_int()
  } else {
    requested
  }
}
