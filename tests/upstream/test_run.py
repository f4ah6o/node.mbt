"""Unit tests for tests/upstream/run.py stdout comparison and classification."""
import importlib.util
import itertools
from pathlib import Path
import unittest
import threading

RUN_PATH = Path(__file__).resolve().with_name("run.py")
SPEC = importlib.util.spec_from_file_location("upstream_run", RUN_PATH)
upstream_run = importlib.util.module_from_spec(SPEC)
assert SPEC is not None and SPEC.loader is not None
SPEC.loader.exec_module(upstream_run)

PREFIX = "/tmp/node-mbt-official-abc123/cwd/.tmp.0/"
EXPECTED_ITEMS = [
    ("1K", "1024"),
    ("64K", "65536"),
    ("64KLessOne", "65535"),
    ("1M", "1048576"),
    ("1MPlusOne", "1048577"),
]


def format_lines(items, pid=12345, prefix=PREFIX, trailing_newline=True):
    body = "\n".join(
        f"Validating readFile on file {prefix}.removeme-fs-readfile-{pid}-{label}.txt of length {length}"
        for label, length in items
    )
    return body + ("\n" if trailing_newline else "")


def make_run(stdout, stderr="", exit_code=0, files=None):
    return {
        "exit": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "files": {} if files is None else files,
    }


class TestFsReadfileStdoutComparison(unittest.TestCase):
    def test_accepts_all_120_permutations_with_distinct_pids(self):
        reference = make_run(format_lines(EXPECTED_ITEMS, pid=10101))
        count = 0
        for perm in itertools.permutations(EXPECTED_ITEMS):
            candidate = make_run(format_lines(perm, pid=20202))
            diff = upstream_run.diff_runs("test-fs-readfile.js", reference, candidate)
            self.assertEqual(diff, [], f"permutation rejected: {perm}")
            self.assertEqual(upstream_run.classify(reference, candidate, diff), "PASS")
            count += 1
        self.assertEqual(count, 120)

    def test_rejects_wrong_length_on_candidate(self):
        reference = make_run(format_lines(EXPECTED_ITEMS, pid=10101))
        bad_items = [("1K", "1025"), *EXPECTED_ITEMS[1:]]
        candidate = make_run(format_lines(bad_items, pid=20202))
        diff = upstream_run.diff_runs("test-fs-readfile.js", reference, candidate)
        self.assertEqual(diff, ["stdout"])
        self.assertEqual(upstream_run.classify(reference, candidate, diff), "DIFF")

    def test_rejects_identical_malformed_output_on_both_sides(self):
        bad_cases = [
            format_lines([("1K", "1025"), *EXPECTED_ITEMS[1:]], pid=1111),
            format_lines(EXPECTED_ITEMS[:4], pid=1111),
            format_lines([EXPECTED_ITEMS[0], *EXPECTED_ITEMS], pid=1111),
            format_lines(EXPECTED_ITEMS, pid=1111, trailing_newline=False),
            "unexpected output\n",
            "",
        ]
        for text in bad_cases:
            left = make_run(text)
            right = make_run(text)
            diff = upstream_run.diff_runs("test-fs-readfile.js", left, right)
            self.assertEqual(diff, ["stdout"], f"identical malformed output accepted: {text!r}")
            self.assertEqual(upstream_run.classify(left, right, diff), "DIFF")

    def test_rejects_duplicate_line_and_missing_line(self):
        reference = make_run(format_lines(EXPECTED_ITEMS, pid=10101))
        dup_items = [EXPECTED_ITEMS[0], EXPECTED_ITEMS[0], *EXPECTED_ITEMS[2:]]
        candidate_dup = make_run(format_lines(dup_items, pid=20202))
        self.assertEqual(
            upstream_run.diff_runs("test-fs-readfile.js", reference, candidate_dup),
            ["stdout"],
        )

        candidate_missing = make_run(format_lines(EXPECTED_ITEMS[:-1], pid=20202))
        self.assertEqual(
            upstream_run.diff_runs("test-fs-readfile.js", reference, candidate_missing),
            ["stdout"],
        )

    def test_rejects_extra_line_or_extra_blank_line(self):
        reference = make_run(format_lines(EXPECTED_ITEMS, pid=10101))
        extra_line = format_lines(EXPECTED_ITEMS, pid=20202) + "extra\n"
        extra_blank = format_lines(EXPECTED_ITEMS, pid=20202) + "\n"
        for text in (extra_line, extra_blank):
            candidate = make_run(text)
            self.assertEqual(
                upstream_run.diff_runs("test-fs-readfile.js", reference, candidate),
                ["stdout"],
            )

    def test_rejects_wrong_or_inconsistent_path_prefix(self):
        reference = make_run(format_lines(EXPECTED_ITEMS, pid=10101, prefix=PREFIX))
        other_prefix = "/tmp/node-mbt-official-other/cwd/.tmp.0/"
        candidate_wrong = make_run(format_lines(EXPECTED_ITEMS, pid=20202, prefix=other_prefix))
        self.assertEqual(
            upstream_run.diff_runs("test-fs-readfile.js", reference, candidate_wrong),
            ["stdout"],
        )

        mixed_lines = (
            format_lines(EXPECTED_ITEMS[:2], pid=20202, prefix=PREFIX)
            + format_lines(EXPECTED_ITEMS[2:], pid=20202, prefix=other_prefix)
        )
        candidate_mixed = make_run(mixed_lines)
        self.assertEqual(
            upstream_run.diff_runs("test-fs-readfile.js", reference, candidate_mixed),
            ["stdout"],
        )

    def test_rejects_stderr_nonzero_exit_and_file_differences(self):
        ref_out = format_lines(EXPECTED_ITEMS, pid=10101)
        cand_out = format_lines(list(reversed(EXPECTED_ITEMS)), pid=20202)
        reference = make_run(ref_out)

        cand_stderr = make_run(cand_out, stderr="warning\n")
        diff_err = upstream_run.diff_runs("test-fs-readfile.js", reference, cand_stderr)
        self.assertEqual(diff_err, ["stderr"])
        self.assertEqual(upstream_run.classify(reference, cand_stderr, diff_err), "DIFF")

        cand_exit = make_run(cand_out, exit_code=1)
        diff_exit = upstream_run.diff_runs("test-fs-readfile.js", reference, cand_exit)
        self.assertEqual(diff_exit, ["exit"])
        self.assertEqual(upstream_run.classify(reference, cand_exit, diff_exit), "FAIL")

        cand_files = make_run(cand_out, files={"leftover.txt": {"size": 1, "sha256": "0" * 64}})
        diff_files = upstream_run.diff_runs("test-fs-readfile.js", reference, cand_files)
        self.assertEqual(diff_files, ["files"])
        self.assertEqual(upstream_run.classify(reference, cand_files, diff_files), "DIFF")

    def test_rejects_order_swap_for_any_other_test_name(self):
        reference = make_run(format_lines(EXPECTED_ITEMS, pid=10101))
        swapped = make_run(format_lines(list(reversed(EXPECTED_ITEMS)), pid=20202))
        for other_name in ("test-fs-readfile-empty.js", "test-fs-read.js", "test-other.js"):
            diff = upstream_run.diff_runs(other_name, reference, swapped)
            self.assertEqual(diff, ["stdout"], f"other test accepted reordered stdout: {other_name}")
            self.assertEqual(upstream_run.classify(reference, swapped, diff), "DIFF")


class ReviewedFlagsTests(unittest.TestCase):
    def test_preserve_symlinks_fixtures(self):
        approved = ["--preserve-symlinks"]
        self.assertFalse(upstream_run.reviewed_flags(approved, {}))
        for digest in (
            "d47dc6b08bf941816c019a915c8be01e57d9db888f9825cc9468560a8dbf1b2e",
            "63892768b834d7a27bb8cf359adf7a6607ace6812d17708d47167a9238d79893",
        ):
            spec = {"sha256": digest}
            self.assertTrue(upstream_run.reviewed_flags(approved, spec))
            self.assertFalse(upstream_run.reviewed_flags(["--preserve-symlinks-main"], spec))
            self.assertFalse(upstream_run.reviewed_flags(approved + ["--no-warnings"], spec))

    def test_title_fixture(self):
        spec = {"sha256": "7dd455b83d5e81b8727867d4e1698e15549f53bef9b17edc3b9fd2e740246c11"}
        self.assertTrue(upstream_run.reviewed_flags(["--title=foo"], spec))
        self.assertFalse(upstream_run.reviewed_flags(["--title=foo"], {}))
        for other in [["--title=bar"], ["--title", "foo"], ["--title=foo", "--no-warnings"]]:
            self.assertFalse(upstream_run.reviewed_flags(other, spec))

    def test_environment_file_pair(self):
        approved = ["--env-file", "test/fixtures/dotenv/valid.env"]
        spec = {"project_fixtures": ["dotenv"]}
        self.assertTrue(upstream_run.reviewed_flags(approved, spec))
        self.assertFalse(upstream_run.reviewed_flags(approved, {}))
        for other in [approved[:1], approved[1:], list(reversed(approved)),
                      ["--env-file", "../file"], ["--env-file=.env"],
                      approved + ["--no-warnings"]]:
            self.assertFalse(upstream_run.reviewed_flags(other, spec))


class SequentialSelectionTests(unittest.TestCase):
    def test_same_basename(self):
        filename = "test-fs-watch.js"
        self.assertEqual(upstream_run.source_path(filename, {}), "parallel/" + filename)
        name = "sequential/" + filename
        spec = {"directory": "sequential"}
        self.assertEqual(upstream_run.source_path(name, spec), name)
        for other in [filename, "sequential/a/b.js", "sequential/../b.js", "sequential/..", "parallel/" + filename]:
            with self.assertRaises(ValueError):
                upstream_run.source_path(other, spec)
        with self.assertRaises(ValueError):
            upstream_run.source_path(name, {})

    def test_serial_boundary(self):
        sequential = {"directory": "sequential"}
        selection = {"sequential/a.js": sequential, "a.js": {}, "b.js": {}, "pummel/b.js": {"directory": "pummel"}}
        owner = threading.current_thread()
        completed = []
        def record(name):
            if "/" in name:
                self.assertIs(threading.current_thread(), owner)
                self.assertCountEqual(completed[:2], ["a.js", "b.js"])
            completed.append(name)
            return name
        rows = list(upstream_run.scheduled(selection, record, 2))
        self.assertEqual(rows, ["a.js", "b.js", "sequential/a.js", "pummel/b.js"])


if __name__ == "__main__":
    unittest.main()
