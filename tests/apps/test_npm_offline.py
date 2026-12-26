#!/usr/bin/env python3
"""Unit tests for intermediate-state and negative failure checks in tests/apps/npm_offline.py."""

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import npm_offline  # noqa: E402

INT_V1 = "sha512-v1integrity=="
INT_V2 = "sha512-v2integrity=="


def make_step(stdout="", stderr="", status="EXIT", exit_code=0, cwd="/tmp/work-1"):
    return {
        "command": ["guard", "npm"],
        "cwd": cwd,
        "status": status,
        "exit": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "elapsed_ms": 10,
    }


def make_reinstall_result(cwd="/tmp/work-1"):
    v1_pkg_json = json.dumps({
        "name": "sample",
        "private": True,
        "version": "1.0.0",
        "dependencies": {"sample-lib": "file:sample-lib-1.0.0.tgz"},
    })
    v1_lock_json = json.dumps({
        "name": "sample",
        "lockfileVersion": 3,
        "packages": {
            "": {"dependencies": {"sample-lib": "file:sample-lib-1.0.0.tgz"}},
            "node_modules/sample-lib": {"version": "1.0.0", "integrity": INT_V1},
        },
    })
    v2_pkg_json = json.dumps({
        "name": "sample",
        "private": True,
        "version": "1.0.0",
        "dependencies": {"sample-lib": "file:sample-lib-1.1.0.tgz"},
    })
    v2_lock_json = json.dumps({
        "name": "sample",
        "lockfileVersion": 3,
        "packages": {
            "": {"dependencies": {"sample-lib": "file:sample-lib-1.1.0.tgz"}},
            "node_modules/sample-lib": {"version": "1.1.0", "integrity": INT_V2},
        },
    })
    res = make_step(stdout=json.dumps({"added": 0, "changed": 1, "path": f"{cwd}/project"}), cwd=cwd)
    res["archive_v1"] = make_step(stdout="[]", cwd=cwd)
    res["prepare"] = make_step(stdout=json.dumps({"added": 1, "path": f"{cwd}/project"}), cwd=cwd)
    res["initial"] = make_step(stdout="v1\n", cwd=cwd)
    res["clean_ci"] = make_step(stdout=json.dumps({"added": 1, "path": f"{cwd}/project"}), cwd=cwd)
    res["clean_ci_state"] = {
        "package_json": v1_pkg_json,
        "package_lock_json": v1_lock_json,
        "installed_package_json": '{"name":"sample-lib","version":"1.0.0","main":"index.cjs"}\n',
        "installed_index_cjs": "module.exports = 'v1';\n",
        "archive_v1": {"sha256": "aaa", "integrity": INT_V1},
        "broken_symlinks": [],
    }
    res["after_clean_ci"] = make_step(stdout="v1\n", cwd=cwd)
    res["clean_ci_listing"] = make_step(
        stdout=json.dumps({
            "name": "sample",
            "path": f"{cwd}/project",
            "dependencies": {"sample-lib": {"version": "1.0.0"}},
        }),
        cwd=cwd,
    )
    res["archive_v2"] = make_step(stdout="[]", cwd=cwd)
    res["generated"] = make_step(stdout="v2\n", cwd=cwd)
    res["listing"] = make_step(
        stdout=json.dumps({
            "name": "sample",
            "path": f"{cwd}/project",
            "dependencies": {"sample-lib": {"version": "1.1.0"}},
        }),
        cwd=cwd,
    )
    res["broken_symlinks"] = []
    res["emit"] = {
        "package.json": v2_pkg_json,
        "package-lock.json": v2_lock_json,
        "sample-lib-1.0.0.tgz": {"sha256": "aaa", "integrity": INT_V1},
        "sample-lib-1.1.0.tgz": {"sha256": "bbb", "integrity": INT_V2},
        "node_modules/sample-lib/package.json": '{"name":"sample-lib","version":"1.1.0","main":"index.cjs"}\n',
        "node_modules/sample-lib/index.cjs": "module.exports = 'v2';\n",
    }
    return res


def make_multi_install_result(cwd="/tmp/work-1"):
    listing = {
        "version": "1.0.0",
        "name": "sample",
        "path": f"{cwd}/project",
        "dependencies": {
            "pkg-a": {
                "version": "1.0.0",
                "resolved": "file:../packages/pkg-a",
                "overridden": False,
                "dependencies": {
                    "pkg-shared": {
                        "version": "2.1.0",
                        "resolved": "file:../packages/pkg-shared",
                        "overridden": False,
                    }
                },
            },
            "pkg-b": {
                "version": "1.0.0",
                "resolved": "file:../packages/pkg-b",
                "overridden": False,
                "dependencies": {
                    "pkg-shared": {
                        "version": "2.1.0",
                    }
                },
            },
        },
    }
    res = make_step(stdout=json.dumps({"added": 3, "path": f"{cwd}/project"}), cwd=cwd)
    res["generated"] = make_step(stdout='{"a":30,"b":"ok:v2"}\n', cwd=cwd)
    res["listing"] = make_step(stdout=json.dumps(listing), cwd=cwd)
    res["broken_symlinks"] = []
    res["emit"] = {
        "package.json": json.dumps({
            "name": "sample",
            "dependencies": {"pkg-a": "file:packages/pkg-a", "pkg-b": "file:packages/pkg-b"},
        }),
        "package-lock.json": json.dumps({"name": "sample", "lockfileVersion": 3, "packages": {}}),
    }
    return res


def make_uninstall_result(cwd="/tmp/work-1"):
    prep_pkg = json.dumps({
        "name": "sample",
        "dependencies": {"pkg-a": "file:packages/pkg-a", "pkg-b": "file:packages/pkg-b"},
    })
    prep_lock = json.dumps({
        "name": "sample",
        "lockfileVersion": 3,
        "packages": {
            "": {"dependencies": {"pkg-a": "file:packages/pkg-a", "pkg-b": "file:packages/pkg-b"}},
            "node_modules/pkg-a": {"resolved": "packages/pkg-a", "link": True},
            "node_modules/pkg-b": {"resolved": "packages/pkg-b", "link": True},
            "packages/pkg-a": {"version": "1.0.0"},
            "packages/pkg-b": {"version": "1.0.0"},
        },
    })
    post_pkg = json.dumps({
        "name": "sample",
        "dependencies": {"pkg-a": "file:packages/pkg-a"},
    })
    post_lock = json.dumps({
        "name": "sample",
        "lockfileVersion": 3,
        "packages": {
            "": {"dependencies": {"pkg-a": "file:packages/pkg-a"}},
            "node_modules/pkg-a": {"resolved": "packages/pkg-a", "link": True},
            "packages/pkg-a": {"version": "1.0.0"},
        },
    })
    res = make_step(stdout=json.dumps({"removed": 1, "path": f"{cwd}/project"}), cwd=cwd)
    res["prepare"] = make_step(stdout=json.dumps({"added": 2, "path": f"{cwd}/project"}), cwd=cwd)
    res["prepare_state"] = {
        "package_json": prep_pkg,
        "package_lock_json": prep_lock,
        "installed_packages": ["pkg-a", "pkg-b"],
        "broken_symlinks": [],
    }
    res["prepare_listing"] = make_step(
        stdout=json.dumps({
            "name": "sample",
            "path": f"{cwd}/project",
            "dependencies": {
                "pkg-a": {"version": "1.0.0"},
                "pkg-b": {"version": "1.0.0"},
            },
        }),
        cwd=cwd,
    )
    res["generated"] = make_step(stdout="kept\n", cwd=cwd)
    res["listing"] = make_step(
        stdout=json.dumps({
            "name": "sample",
            "path": f"{cwd}/project",
            "dependencies": {"pkg-a": {"version": "1.0.0"}},
        }),
        cwd=cwd,
    )
    res["removed_check"] = make_step(stdout="MODULE_NOT_FOUND\n", exit_code=1, cwd=cwd)
    res["broken_symlinks"] = []
    res["emit"] = {
        "package.json": post_pkg,
        "package-lock.json": post_lock,
        "node_modules/pkg-a": {"link": "../packages/pkg-a"},
    }
    return res


class TestNpmOfflineVerification(unittest.TestCase):
    def test_positive_cases_pass_with_different_cwds(self):
        for name, factory in (
            ("reinstall", make_reinstall_result),
            ("multi-install", make_multi_install_result),
            ("uninstall", make_uninstall_result),
        ):
            ref = factory(cwd="/tmp/ref-workspace")
            cand = factory(cwd="/tmp/cand-workspace")
            self.assertEqual(npm_offline.compare(name, ref, cand), ("PASS", ""), name)

    def test_reinstall_clean_ci_exit0_with_missing_v1_recovered_by_v2(self):
        ref = make_reinstall_result(cwd="/tmp/ref")
        cand = make_reinstall_result(cwd="/tmp/cand")
        # clean_ci exited 0, later install recovered v2, but post-clean_ci v1 was missing.
        cand["after_clean_ci"] = make_step(stdout="", stderr="Error: Cannot find module 'sample-lib'", exit_code=1, cwd="/tmp/cand")
        cand["clean_ci_state"]["installed_package_json"] = None
        cand["clean_ci_state"]["installed_index_cjs"] = None
        status, reason = npm_offline.compare("reinstall", ref, cand)
        self.assertEqual(status, "FAIL")
        self.assertIn("after_clean_ci", reason)

        # Even if after_clean_ci somehow exited 0 with wrong output, it must still fail.
        cand2 = make_reinstall_result(cwd="/tmp/cand")
        cand2["after_clean_ci"]["stdout"] = "v2\n"
        status2, reason2 = npm_offline.compare("reinstall", ref, cand2)
        self.assertEqual(status2, "FAIL")
        self.assertIn("clean_ci", reason2)

        # Broken reference must be classified as NOT_RUN rather than FAIL/PASS.
        bad_ref = copy.deepcopy(cand)
        self.assertEqual(npm_offline.compare("reinstall", bad_ref, make_reinstall_result(cwd="/tmp/cand"))[0], "NOT_RUN")

    def test_multi_install_missing_one_parent_edge_while_pkg_shared_string_remains(self):
        ref = make_multi_install_result(cwd="/tmp/ref")
        cand = make_multi_install_result(cwd="/tmp/cand")
        listing = json.loads(cand["listing"]["stdout"])
        del listing["dependencies"]["pkg-b"]["dependencies"]["pkg-shared"]
        cand["listing"]["stdout"] = json.dumps(listing)
        self.assertIn("pkg-shared", cand["listing"]["stdout"])

        status, reason = npm_offline.compare("multi-install", ref, cand)
        self.assertEqual(status, "FAIL")
        self.assertIn("pkg-b -> pkg-shared@2.1.0", reason)

        bad_ref = copy.deepcopy(cand)
        self.assertEqual(npm_offline.compare("multi-install", bad_ref, make_multi_install_result(cwd="/tmp/cand"))[0], "NOT_RUN")

    def test_uninstall_deleted_dep_remaining_only_in_package_lock(self):
        ref = make_uninstall_result(cwd="/tmp/ref")

        # Case 1: pkg-b remains in package-lock.json packages["node_modules/pkg-b"] only.
        cand_pkg = make_uninstall_result(cwd="/tmp/cand")
        lock = json.loads(cand_pkg["emit"]["package-lock.json"])
        lock["packages"]["node_modules/pkg-b"] = {"resolved": "packages/pkg-b", "link": True}
        cand_pkg["emit"]["package-lock.json"] = json.dumps(lock)
        status, reason = npm_offline.compare("uninstall", ref, cand_pkg)
        self.assertEqual(status, "FAIL")
        self.assertIn("package-lock.json packages", reason)

        # Case 2: pkg-b remains in package-lock.json root dependencies only.
        cand_root = make_uninstall_result(cwd="/tmp/cand")
        lock2 = json.loads(cand_root["emit"]["package-lock.json"])
        lock2["packages"][""]["dependencies"]["pkg-b"] = "file:packages/pkg-b"
        cand_root["emit"]["package-lock.json"] = json.dumps(lock2)
        status2, reason2 = npm_offline.compare("uninstall", ref, cand_root)
        self.assertEqual(status2, "FAIL")
        self.assertIn("package-lock.json root dependencies", reason2)

        # Case 3: broken symlink left behind.
        cand_symlink = make_uninstall_result(cwd="/tmp/cand")
        cand_symlink["broken_symlinks"] = ["node_modules/pkg-b"]
        status3, reason3 = npm_offline.compare("uninstall", ref, cand_symlink)
        self.assertEqual(status3, "FAIL")
        self.assertIn("broken symlinks", reason3)

        # Case 4: pkg-b still resolves in fresh process.
        cand_resolved = make_uninstall_result(cwd="/tmp/cand")
        cand_resolved["removed_check"] = make_step(stdout="UNEXPECTED_RESOLVED\n", exit_code=0, cwd="/tmp/cand")
        status4, reason4 = npm_offline.compare("uninstall", ref, cand_resolved)
        self.assertEqual(status4, "FAIL")
        self.assertIn("removed_check", reason4)

        # Broken reference yields NOT_RUN.
        self.assertEqual(npm_offline.compare("uninstall", cand_pkg, make_uninstall_result(cwd="/tmp/cand"))[0], "NOT_RUN")

    def test_missing_or_abnormal_intermediate_phase_and_malformed_json(self):
        ref = make_reinstall_result(cwd="/tmp/ref")

        # Missing intermediate phase result in candidate -> FAIL.
        cand_missing = make_reinstall_result(cwd="/tmp/cand")
        del cand_missing["after_clean_ci"]
        status, reason = npm_offline.compare("reinstall", ref, cand_missing)
        self.assertEqual(status, "FAIL")
        self.assertEqual(reason, "missing after_clean_ci")

        # Missing intermediate phase result in reference -> NOT_RUN.
        ref_missing = make_reinstall_result(cwd="/tmp/ref")
        del ref_missing["after_clean_ci"]
        self.assertEqual(npm_offline.compare("reinstall", ref_missing, make_reinstall_result(cwd="/tmp/cand"))[0], "NOT_RUN")

        # Timeout in intermediate phase -> TIMEOUT.
        cand_timeout = make_reinstall_result(cwd="/tmp/cand")
        cand_timeout["clean_ci"] = make_step(status="TIMEOUT", exit_code=None, stderr="timed out", cwd="/tmp/cand")
        self.assertEqual(npm_offline.compare("reinstall", ref, cand_timeout), ("TIMEOUT", "clean_ci did not exit normally"))

        # Signal/crash in intermediate phase -> CRASH.
        cand_crash = make_reinstall_result(cwd="/tmp/cand")
        cand_crash["clean_ci"] = make_step(status="CRASH", exit_code=-9, stderr="killed", cwd="/tmp/cand")
        self.assertEqual(npm_offline.compare("reinstall", ref, cand_crash), ("CRASH", "clean_ci did not exit normally"))

        # Malformed JSON in intermediate listing -> FAIL (candidate) / NOT_RUN (reference), no uncaught exception.
        cand_bad_json = make_multi_install_result(cwd="/tmp/cand")
        cand_bad_json["listing"]["stdout"] = "{not valid json"
        ref_multi = make_multi_install_result(cwd="/tmp/ref")
        status_json, reason_json = npm_offline.compare("multi-install", ref_multi, cand_bad_json)
        self.assertEqual(status_json, "FAIL")
        self.assertIn("malformed candidate output", reason_json)
        self.assertEqual(npm_offline.compare("multi-install", cand_bad_json, make_multi_install_result(cwd="/tmp/cand"))[0], "NOT_RUN")

    def test_normalization_only_replaces_cwd(self):
        ref = make_reinstall_result(cwd="/tmp/ws-a")
        cand = make_reinstall_result(cwd="/tmp/ws-b")
        cand["clean_ci"]["stdout"] = json.dumps({"added": 2, "path": "/tmp/ws-b/project"})
        status, reason = npm_offline.compare("reinstall", ref, cand)
        self.assertEqual(status, "DIFF")
        self.assertIn("clean_ci", reason)

    def test_multi_install_nested_type_mismatches_ref_and_cand(self):
        bad_values = (None, [], "not-an-object")

        def assert_both_sides(mutator, expected_field):
            for bad in bad_values:
                ref_ok = make_multi_install_result(cwd="/tmp/ref")
                cand_bad = make_multi_install_result(cwd="/tmp/cand")
                mutator(cand_bad, bad)
                status_c, reason_c = npm_offline.compare("multi-install", ref_ok, cand_bad)
                self.assertEqual(status_c, "FAIL", (expected_field, bad, reason_c))
                self.assertIn(expected_field, reason_c)

                ref_bad = make_multi_install_result(cwd="/tmp/ref")
                cand_ok = make_multi_install_result(cwd="/tmp/cand")
                mutator(ref_bad, bad)
                status_r, reason_r = npm_offline.compare("multi-install", ref_bad, cand_ok)
                self.assertEqual(status_r, "NOT_RUN", (expected_field, bad, reason_r))
                self.assertIn(expected_field, reason_r)

        def mutate_listing_deps(res, bad):
            doc = json.loads(res["listing"]["stdout"])
            doc["dependencies"] = bad
            res["listing"]["stdout"] = json.dumps(doc)

        def mutate_parent_entry(res, bad):
            doc = json.loads(res["listing"]["stdout"])
            doc["dependencies"]["pkg-a"] = bad
            res["listing"]["stdout"] = json.dumps(doc)

        def mutate_child_deps(res, bad):
            doc = json.loads(res["listing"]["stdout"])
            doc["dependencies"]["pkg-a"]["dependencies"] = bad
            res["listing"]["stdout"] = json.dumps(doc)

        def mutate_lock_packages(res, bad):
            lock = json.loads(res["emit"]["package-lock.json"])
            lock["packages"] = bad
            res["emit"]["package-lock.json"] = json.dumps(lock)

        def mutate_phase_result(res, bad):
            res["listing"] = bad

        assert_both_sides(mutate_listing_deps, "multi-install listing.dependencies")
        assert_both_sides(mutate_parent_entry, "multi-install listing.dependencies.pkg-a")
        assert_both_sides(mutate_child_deps, "multi-install listing.dependencies.pkg-a.dependencies")
        assert_both_sides(mutate_lock_packages, "multi-install package-lock.json.packages")
        assert_both_sides(mutate_phase_result, "listing")

    def test_reinstall_and_uninstall_nested_type_mismatches(self):
        # reinstall: clean_ci package-lock.json.packages as non-object
        for bad in (None, [], "broken"):
            ref = make_reinstall_result(cwd="/tmp/ref")
            cand = make_reinstall_result(cwd="/tmp/cand")
            lock = json.loads(cand["clean_ci_state"]["package_lock_json"])
            lock["packages"] = bad
            cand["clean_ci_state"]["package_lock_json"] = json.dumps(lock)
            status, reason = npm_offline.compare("reinstall", ref, cand)
            self.assertEqual(status, "FAIL")
            self.assertIn("clean_ci package-lock.json.packages", reason)
            status_r, reason_r = npm_offline.compare("reinstall", copy.deepcopy(cand), make_reinstall_result(cwd="/tmp/cand"))
            self.assertEqual(status_r, "NOT_RUN")
            self.assertIn("clean_ci package-lock.json.packages", reason_r)

        # uninstall: lock.packages and lock.packages[""] and phase result as non-object
        for field_path, mutator in (
            (
                "uninstall package-lock.json.packages",
                lambda res, bad: res["emit"].__setitem__(
                    "package-lock.json",
                    json.dumps({**json.loads(res["emit"]["package-lock.json"]), "packages": bad}),
                ),
            ),
            (
                "uninstall package-lock.json.packages['']",
                lambda res, bad: res["emit"].__setitem__(
                    "package-lock.json",
                    json.dumps({
                        **json.loads(res["emit"]["package-lock.json"]),
                        "packages": {**json.loads(res["emit"]["package-lock.json"])["packages"], "": bad},
                    }),
                ),
            ),
            (
                "removed_check",
                lambda res, bad: res.__setitem__("removed_check", bad),
            ),
        ):
            for bad in (None, [], "bad"):
                ref = make_uninstall_result(cwd="/tmp/ref")
                cand = make_uninstall_result(cwd="/tmp/cand")
                mutator(cand, bad)
                status, reason = npm_offline.compare("uninstall", ref, cand)
                self.assertEqual(status, "FAIL", (field_path, bad, reason))
                self.assertIn(field_path, reason)
                status_r, reason_r = npm_offline.compare("uninstall", copy.deepcopy(cand), make_uninstall_result(cwd="/tmp/cand"))
                self.assertEqual(status_r, "NOT_RUN", (field_path, bad, reason_r))
                self.assertIn(field_path, reason_r)

    def test_report_loop_preserves_broken_fields_and_continues_subsequent_cases(self):
        # Case 1: candidate-only broken nested dependencies -> FAIL
        cand_bad = make_multi_install_result(cwd="/tmp/cand-1")
        doc1 = json.loads(cand_bad["listing"]["stdout"])
        doc1["dependencies"] = None
        cand_bad["listing"]["stdout"] = json.dumps(doc1)

        # Case 2: normal uninstall -> PASS (must still run after Case 1)
        ref_un = make_uninstall_result(cwd="/tmp/ref-2")
        cand_un = make_uninstall_result(cwd="/tmp/cand-2")

        # Case 3: reference-only broken nested child dependencies -> NOT_RUN
        ref_bad = make_multi_install_result(cwd="/tmp/ref-3")
        doc3 = json.loads(ref_bad["listing"]["stdout"])
        doc3["dependencies"]["pkg-b"]["dependencies"] = ["pkg-shared"]
        ref_bad["listing"]["stdout"] = json.dumps(doc3)

        # Case 4: normal reinstall -> PASS (must still run after Case 3)
        ref_re = make_reinstall_result(cwd="/tmp/ref-4")
        cand_re = make_reinstall_result(cwd="/tmp/cand-4")

        report = {"mode": "synthetic-unit-test", "tests": []}
        cases = [
            ("multi-install", make_multi_install_result(cwd="/tmp/ref-1"), cand_bad),
            ("uninstall", ref_un, cand_un),
            ("multi-install", ref_bad, make_multi_install_result(cwd="/tmp/cand-3")),
            ("reinstall", ref_re, cand_re),
        ]
        for name, ref, cand in cases:
            report["tests"].append(npm_offline.evaluate_case(name, {}, ref, cand, guard_ok=True))

        with tempfile.TemporaryDirectory(prefix="test-npm-offline-report-") as tmp:
            out_path = Path(tmp) / "report.json"
            exit_code = npm_offline.write_report(report, out_path)
            self.assertEqual(exit_code, 1)
            written = json.loads(out_path.read_text())

        self.assertEqual(written["summary"], {"FAIL": 1, "PASS": 2, "NOT_RUN": 1})
        rows = written["tests"]
        self.assertEqual(len(rows), 4)
        self.assertEqual((rows[0]["name"], rows[0]["status"], rows[0]["reference_status"]), ("npm/multi-install", "FAIL", "PASS"))
        self.assertIn("multi-install listing.dependencies", rows[0]["reason"])
        self.assertEqual((rows[1]["name"], rows[1]["status"]), ("npm/uninstall", "PASS"))
        self.assertEqual((rows[2]["name"], rows[2]["status"], rows[2]["reference_status"]), ("npm/multi-install", "NOT_RUN", "FAIL"))
        self.assertIn("multi-install listing.dependencies.pkg-b.dependencies", rows[2]["reason"])
        self.assertIn("multi-install listing.dependencies.pkg-b.dependencies", rows[2]["reference_reason"])
        self.assertEqual((rows[3]["name"], rows[3]["status"]), ("npm/reinstall", "PASS"))


if __name__ == "__main__":
    unittest.main()
