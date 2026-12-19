///|
test "POSIX segments preserve meaningful trailing separators" {
  assert_eq(normalize("/foo/../../../bar", false), "/bar")
  assert_eq(normalize("../x/../", false), "../")
  assert_eq(normalize("./", false), "./")
  assert_eq(normalize("foo\\bar", false), "foo\\bar")
  assert_eq(join(["/a", "", "/b", "..", "c"], false), "/a/c")
  assert_eq(dirname("//foo", false), "//")
  assert_eq(basename("/x/👋.😀", ".😀", false), "👋")
  assert_eq(extname("/x/.hidden", false), "")
}

///|
test "POSIX resolution reads only the arguments needed" {
  let parts = ["wrong", "/a", "b", "..", "c"]
  let reads = []
  let path = resolve(
    parts.length(),
    i => {
      reads.push(i)
      parts[i]
    },
    _ => "/cwd",
    false,
  )
  assert_eq(path, "/a/c")
  assert_eq(reads, [4, 3, 2, 1])
  assert_eq(relative("/a/b", "/c/d", false), "../../c/d")
}

///|
test "Win32 distinguishes rooted, drive-relative and UNC paths" {
  assert_false(absolute("c:dir", true))
  assert_true(absolute("C:/dir", true))
  assert_true(absolute("\\dir", true))
  assert_eq(normalize("c:", true), "c:.")
  assert_eq(normalize("c:foo/../bar\\", true), "c:bar\\")
  assert_eq(normalize("C:/../../file", true), "C:\\file")
  assert_eq(
    join(["//host", "share", "..", "file"], true),
    "\\\\host\\share\\file",
  )
  assert_eq(normalize("//host/share", true), "\\\\host\\share\\")
  assert_eq(dirname("//host/share/file.txt", true), "//host/share/")
  assert_eq(normalize("dir/../C:/name", true), ".\\C:\\name")
}

///|
test "Win32 drive resolution preserves the selected device" {
  let parts = ["c:/base/a", "D:/unrelated", "C:../b"]
  assert_eq(
    resolve(parts.length(), i => parts[i], _ => "/tmp", true),
    "C:\\base\\b",
  )
  assert_eq(relative("C:\\Foo", "c:\\foo\\file", true), "file")
  assert_eq(relative("c:\\İ\\a", "c:\\i̇\\b\\x", true), "..\\b\\x")
  assert_eq(relative("C:\\a", "D:\\b", true), "D:\\b")
  assert_eq(relative("\\abc", "\\ab", true), "")
  assert_eq(namespaced("C:\\a", "C:\\a"), "\\\\?\\C:\\a")
  assert_eq(namespaced("//s/x", "\\\\s\\x\\"), "\\\\?\\UNC\\s\\x\\")
}

///|
test "parse starts after the actual root while basename inspects the last part" {
  let parsed = parse("//host/share", true)
  assert_eq(parsed[0], "//host/share")
  assert_eq(parsed[1], "//host/share")
  assert_eq(parsed[2], "")
  assert_eq(basename("//host/share", "", true), "share")
  assert_eq(format("/", true, "", "file", "txt", false), "/file.txt")
  assert_eq(
    format("C:\\a", false, "base", "ignored", "ignored", true),
    "C:\\a\\base",
  )
}

///|
test "globstar crosses separators without matching a dotfile" {
  assert_true(matches_glob("foo/bar/c.js", "foo/**/*.js", false))
  assert_true(matches_glob("foo\\bar\\c.ts", "foo/**/[a-z].{js,ts}", true))
  assert_false(matches_glob("foo/.hidden/index.js", "foo/**/*.js", false))
  assert_false(matches_glob("foo/bar/c.js", "foo/*.js", false))
}

///|
test "glob dot segments retain the distinction between rooted and relative input" {
  assert_true(matches_glob("a/./b", "a/b", false))
  assert_true(matches_glob("a/b", "a/./b", false))
  assert_true(matches_glob("a/./../b", "b", false))
  assert_true(matches_glob("./foo", "a/../**", false))
  assert_false(matches_glob("foo", "a/../**", false))
  assert_false(matches_glob("./a", "a", false))
  assert_false(matches_glob("a/.", "a", false))
  assert_false(matches_glob("/", "", false))
}

///|
test "glob drive letters and UNC roots are platform dependent" {
  assert_false(matches_glob("C:/../b", "b", true))
  assert_true(matches_glob("C:/../b", "b", false))
  assert_true(matches_glob("C:/a.js", "c:/*.js", true))
  assert_false(matches_glob("C:/a.js", "c:/A.js", true))
  assert_true(matches_glob("//?/C:/x", "c:/x", true))
  assert_true(matches_glob("D:/x", "//?/d:/x", true))
  assert_false(matches_glob("//host/share/x", "/host/share/x", true))
  assert_true(matches_glob("//host/share/x", "/host/share/x", false))
}

///|
test "extglobs handle nested alternatives, repetition and exclusion" {
  assert_true(matches_glob("lib/index.mjs", "**/*.@(js|mjs)", false))
  assert_true(matches_glob("abcabc", "+(@(a|b)c|a)", false))
  assert_true(matches_glob("xyxy", "*(x|y)", false))
  assert_true(matches_glob("index.js", "index.?(m)js", false))
  assert_false(matches_glob("lib/a.js", "**/!(a).js", false))
  assert_false(matches_glob(".git", "!(test)", false))
  assert_true(matches_glob(".git", "@(.git|src)", false))
}

///|
test "brace ranges, padded filenames and bracket classes" {
  assert_true(matches_glob("file03.ts", "file{01..05..2}.{ts,js}", false))
  assert_false(matches_glob("file04.ts", "file{01..05..2}.{ts,js}", false))
  assert_true(matches_glob("dir\\b5", "dir/{z..a}[[:digit:]]", true))
  assert_false(matches_glob("aaa", "[[:digit:]]*", false))
}

///|
test "named classes distinguish Unicode letters, decimal digits and symbols" {
  assert_true(matches_glob("日本語", "[[:alpha:]]*", false))
  assert_true(matches_glob("𝔸", "[[:upper:]]", false))
  assert_true(matches_glob("١", "[[:digit:]]", false))
  assert_true(matches_glob("日", "[[:word:]]", true))
  assert_false(matches_glob("∑", "[[:punct:]]", true))
}

///|
test "a parent after globstar can either cancel the prefix or a traversed directory" {
  assert_true(matches_glob("pkg/src/main.ts", "pkg/**/../src/*.ts", false))
  assert_true(matches_glob("src/main.ts", "pkg/**/../src/*.ts", false))
  assert_true(matches_glob("src/test/a.js", "**/../test/*.js", true))
  assert_false(matches_glob("a.js", "**/../*.js", false))
}

///|
test "filesystem expansion shares ordered nested braces and bounded ranges" {
  assert_eq(expand_glob("x{a,{b,c}}/{3..1..2}"), [
    "xa/3", "xa/1", "xb/3", "xb/1", "xc/3", "xc/1",
  ])
  assert_eq(expand_glob("a{.js,}"), ["a.js", "a"])
  assert_eq(expand_glob("a{literal}b"), ["a{literal}b"])
  assert_eq(expand_glob("{01..03}"), ["01", "02", "03"])
  assert_eq(expand_glob("{0..4096}").length(), 0)
}
