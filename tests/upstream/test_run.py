"""Unit tests for tests/upstream/run.py stdout comparison and classification."""
import importlib.util
import itertools
from pathlib import Path
import unittest
import threading
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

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



class MeasuredWebWorkerTests(unittest.TestCase):
    name = "test-webworker-conditions.js"
    count = 16
    spec = {"sha256": upstream_run.WEBWORKER_CONDITIONS_SHA, "group": "worker"}
    warning = "(node:123) [DEP0205] DeprecationWarning: example\n"

    def compare(self, references, candidates):
        return upstream_run.compare_measured_samples(self.name, references, candidates)

    def samples(self, *items):
        return [items[i % len(items)] for i in range(self.count)]

    def test_scope_is_exact_name_directory_and_source(self):
        self.assertEqual(upstream_run.measured_sample_count(self.name, self.spec), self.count)
        self.assertEqual(upstream_run.measured_sample_count("other.js", self.spec), 1)
        self.assertEqual(upstream_run.measured_sample_count(self.name, {**self.spec, "sha256": "0"*64}), 1)
        self.assertEqual(upstream_run.measured_sample_count(self.name, {**self.spec, "directory": "module-hooks"}), 1)

    def test_exact_observed_variations_match_all_samples(self):
        refs = self.samples(make_run(""), make_run("", self.warning))
        cands = self.samples(make_run("", self.warning.replace("123", "456")), make_run(""))
        result = self.compare(refs, cands)
        self.assertEqual(result["status"], "PASS")
        self.assertEqual(result["differences"], [])
        obs = result["measured_oracle"]
        self.assertEqual(obs["reference_samples"], refs)
        self.assertEqual(obs["candidate_samples"], cands)
        self.assertEqual(obs["matched_reference_indices"], [1, 0]*8)
        self.assertEqual(result["reference"], refs[1])

    def test_unobserved_warning_or_missing_warning_fails(self):
        for references, candidate in [
            (self.samples(make_run("")), make_run("", self.warning)),
            (self.samples(make_run("", self.warning)), make_run("")),
            (self.samples(make_run("", self.warning)), make_run("", self.warning+"other\n")),
        ]:
            with self.subTest(candidate=candidate):
                result = self.compare(references, self.samples(candidate))
                self.assertEqual(result["status"], "DIFF")
                self.assertIn("stderr", result["differences"])

    def test_no_cross_sample_field_mixing(self):
        refs = self.samples(make_run("A", "x", files={"a": 1}), make_run("B", "y", files={"b": 2}))
        for bad in [make_run("A", "y", files={"a": 1}), make_run("A", "x", files={"b": 2}),
                    make_run("C", "x", files={"a": 1})]:
            self.assertEqual(self.compare(refs, self.samples(bad))["status"], "DIFF")

    def test_last_candidate_failure_is_not_discarded(self):
        refs = self.samples(make_run(""))
        for failed, expected in [
            (make_run("oops"), "DIFF"), (make_run("", exit_code=1), "FAIL"),
            (make_run("", exit_code=-9), "CRASH"), (make_run("", exit_code=None), "TIMEOUT"),
            (make_run("1..0 # Skip"), "CANDIDATE_SKIP"),
        ]:
            cands = self.samples(make_run(""))
            cands[-1] = failed
            result = self.compare(refs, cands)
            self.assertEqual(result["status"], expected)
            self.assertEqual(result["measured_oracle"]["representative_candidate_index"], 15)

    def test_failed_timedout_or_skipped_reference_fails_closed(self):
        for ref, expected in [(make_run("", exit_code=1), "REFERENCE_FAIL"),
                              (make_run("", exit_code=None), "REFERENCE_TIMEOUT"),
                              (make_run("1..0 # Skip"), "REFERENCE_SKIP")]:
            refs = self.samples(make_run(""))
            refs[-1] = ref
            result = self.compare(refs, self.samples(make_run("")))
            self.assertEqual(result["status"], expected)
            self.assertEqual(result["measured_oracle"]["representative_reference_index"], 15)

    def test_partial_batch_rejected(self):
        refs = self.samples(make_run(""))
        with self.assertRaises(ValueError):
            self.compare(refs[:-1], refs)
        with self.assertRaises(ValueError):
            self.compare(refs, refs[:-1])
        with self.assertRaises(ValueError):
            upstream_run.compare_measured_samples("other.js", refs, refs)

    def test_exercise_runs_every_sample_in_fresh_workdir(self):
        calls = []
        def fake_run(binary, source, cwd, timeout, flags, terminal, file_stdio):
            self.assertEqual(list(cwd.iterdir()), [])
            (cwd / "marker").write_text("sample")
            calls.append((binary, cwd))
            return make_run("")
        with tempfile.TemporaryDirectory() as temp:
            p = Path(temp) / self.name
            p.write_text("// Flags: --experimental-web-worker --conditions=custom-condition\n")
            with patch.object(upstream_run, "run", fake_run):
                result = upstream_run.exercise(p, self.spec, SimpleNamespace(
                    node="reference", runtime="candidate", timeout=2))
        self.assertEqual(result["status"], "PASS")
        self.assertEqual([binary for binary, _ in calls], ["reference"]*16+["candidate"]*16)
        self.assertEqual(len(set(cwd for _, cwd in calls)), 1)



class ReviewedFlagsTests(unittest.TestCase):
    def test_preload_is_bound_to_script_and_project_fixture(self):
        for digest, (option, name) in upstream_run.LOADER_PRELOADS.items():
            relative = "es-module-loaders/" + name
            flags = [option, "./test/fixtures/" + relative]
            spec = {"sha256": digest, "project_fixtures": [relative]}
            self.assertTrue(upstream_run.reviewed_flags(flags, spec))
            self.assertFalse(upstream_run.reviewed_flags(flags, {"sha256": digest}))
            self.assertFalse(upstream_run.reviewed_flags(flags, {**spec, "sha256": "0" * 64}))
            self.assertFalse(upstream_run.reviewed_flags(flags + ["--no-warnings"], spec))
            self.assertFalse(upstream_run.reviewed_flags([option, "./other.mjs"], spec))


    def test_import_meta_resolve_is_bound_to_reviewed_scripts(self):
        flags = ["--experimental-import-meta-resolve"]
        for digest in (
            "3a6938c5250045d69e85725502821200a3d045911581f6a55b2be48ec0e9a6d3",
            "3d3e6eaeee487d30181827dbcaa218c66c0f1bfa965181d7f0e547c1e3ed7ab6",
        ):
            spec = {"sha256": digest}
            self.assertTrue(upstream_run.reviewed_flags(flags, spec))
            self.assertFalse(upstream_run.reviewed_flags(flags + ["--no-warnings"], spec))
        self.assertFalse(upstream_run.reviewed_flags(flags, {"sha256": "0" * 64}))

    def test_stream_context_flags_and_source(self):
        flags = ["--expose-internals", "--no-async-context-frame"]
        spec = {"sha256": "43ee68d2c153acf9741f12d704592118d786dae9ddac758e91679b42ac21a605"}
        self.assertTrue(upstream_run.reviewed_flags(flags, spec))
        self.assertFalse(upstream_run.reviewed_flags(flags, {}))
        self.assertFalse(upstream_run.reviewed_flags(flags, {"sha256": "0" * 64}))
        self.assertFalse(upstream_run.reviewed_flags(flags + ["--no-warnings"], spec))

    def test_parked_legacy_write_preserves_the_original_flags(self):
        flags = ["--no-async-context-frame"]
        spec = {"sha256": "56d35e3d3023a0b553e7e377cf0b590c031d2075f0ac373c80e817e380c1e894"}
        self.assertTrue(upstream_run.reviewed_flags(flags, spec))
        self.assertFalse(upstream_run.reviewed_flags(flags, {"sha256": "0" * 64}))
        self.assertFalse(upstream_run.reviewed_flags(["--expose-internals"] + flags, spec))
        self.assertFalse(upstream_run.reviewed_flags(flags + ["--no-warnings"], spec))

    def test_text_import_flags_and_source(self):
        flag = "--experimental-import-text"
        for flags, digest in [
            ([flag], "db4c84aa3f0169af3088bb31bd1600dd62a2c9c6cc53a619ffc0dab3b85069a4"),
            (["--expose-internals", flag], "aa3e77c6f1fde17a125df4aab806f45a1cb73b8b9b27ec3ac8f5714e15a244e1"),
        ]:
            spec = {"sha256": digest}
            self.assertTrue(upstream_run.reviewed_flags(flags, spec))
            self.assertFalse(upstream_run.reviewed_flags(flags + ["--no-warnings"], spec))
            self.assertFalse(upstream_run.reviewed_flags(flags, {}))


    def test_sqlite_session_flags(self):
        flags = ["--expose-gc", "--experimental-sqlite"]
        spec = {"group": "sqlite", "sha256": "a8990e7b6dc5e0bcd46f6d4baade53b4e31b31013e6cb63761fd69ea096c2037"}
        self.assertTrue(upstream_run.reviewed_flags(flags, spec))
        self.assertFalse(upstream_run.reviewed_flags(flags, {**spec, "sha256": "0" * 64}))
        self.assertFalse(upstream_run.reviewed_flags(flags, {**spec, "group": "worker"}))
        self.assertFalse(upstream_run.reviewed_flags(flags + ["--no-warnings"], spec))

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

    def test_require_tla_fixture(self):
        approved = ["--experimental-print-required-tla"]
        spec = {"sha256": "827f960903160e02dcfb039608c4584fcac8c65cc66058de8a57f0aeb4d89f68"}
        self.assertTrue(upstream_run.reviewed_flags(approved, spec))
        self.assertFalse(upstream_run.reviewed_flags(approved, {}))
        self.assertFalse(upstream_run.reviewed_flags(approved + ["--no-warnings"], spec))

    def test_require_mjs_fixture(self):
        approved = ["--no-experimental-require-module"]
        spec = {"sha256": "8d0b212d09e7b449c0006f648a8adca3d01d8798c4b51f273f6e64f9cf635512"}
        self.assertTrue(upstream_run.reviewed_flags(approved, spec))
        self.assertFalse(upstream_run.reviewed_flags(approved, {}))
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
