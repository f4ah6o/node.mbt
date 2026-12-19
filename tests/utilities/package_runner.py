"""Run unmodified node:test files shipped in the npm packages pinned by tests/apps."""

import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile

from run import HERE, classify, run, spec_output, warning_output


# This sample exercises local in-memory APIs. Tests that open servers, launch
# tools or need the upstream developers' extra test dependencies are omitted.
FILES = {
    "json-schema-ref-resolver": """anchor collisions deref-schema get-deref-schema
        get-schema-dependencies get-schema-refs get-schema has-schema""",
    "avvio": """after-and-ready after-pass-through after-self-promise after-throw after-use-after
        async-await await-self await-use basic callbacks catch-override-exception chainable close
        errors esm expose load-plugin override plugin-name plugin-loaded-so-far pretty-print
        reentrant symbol-async-dispose to-json twice-done no-done on-ready-timeout-await
        plugin-timeout-await""",
    "fast-json-stringify": """additionalProperties any array asNumber basic bigint const defaults enum inferType
        infinity integer invalidSchema json-add-comma missing-values multi-type-serializer
        nestedObjects nullable oneof optional-property-prefix patternProperties property-names
        recursion ref required strict-schema string-escape string-values string surrogate toJSON
        clean-cache code-generation-fallbacks compile-validators fix-604 issue-479 issue-793
        issue-794 issue-836 regex requiresAjv typesArray unknownFormats""",
    "find-my-way": """case-insensitive constraint.custom-versioning constraint.custom.async constraint.custom
        constraint.default-versioning constraint.host constraints custom-querystring-parser
        find-route find has-route host-storage lookup-async lookup many-params matching-order
        methods optional-params params-collisions path-params-match path-utils pretty-print-tree
        pretty-print querystring routes-registered shorthands store compile constraint-globals
        errors fastify-issue-3129 fastify-issue-3957 for-in-loop issue-101 issue-104 issue-110
        issue-132 issue-145 issue-149 issue-151 issue-154 issue-161 issue-17 issue-175 issue-182
        issue-190 issue-20 issue-206 issue-221 issue-234 issue-238 issue-240 issue-241 issue-247
        issue-254 issue-28 issue-280 issue-285 issue-369 issue-44 issue-46 issue-49 issue-59
        issue-62 issue-63 issue-67 issue-6700 issue-93 max-param-length null-object on-bad-url
        regex-max-param-length repro-issue-414""",
    "fastify": """buffer chainable content-length content-type context-config decorator-instance-properties
        encapsulated-error-handler fix-root-primitive-coercion handler-context has-route imports
        inject middleware pretty-print reply-code reply-media-type request-media-type route.2
        route.4 route.5 set-error-handler stream-serializers sync-routes throw type-provider
        wrap-thenable close-disposable conditional-pino content-type-parser-async-context
        fix-6411 noop-set request-port same-shape""",
    "@fastify/merge-json-schemas": """additional-items additional-properties all-of any-of const
        contains custom-resolvers default default-resolver definitions defs dependencies
        dependent-required dependent-schemas enum exclusive-maximum exclusive-minimum format id
        if-then-else items max-items max-length max-properties maximum merge-schema min-items
        min-length min-properties minimum multiple-of not nullable one-of properties property-names
        required type unique-items""",
    "@fastify/error": "index rfc9457",
    "@fastify/proxy-addr": "all base compile",
    "@pinojs/redact": "index multiple-wildcards selective-clone",
    "light-my-request": "bind-inject request response",
    "pino-std-serializers": "err err-with-cause",
    "@fastify/busboy": """basename busboy-constructor busboy-emit decode-text
        decode-text-coverage decoder dicer-constructor dicer-coverage dicer-endfinish dicer-export
        dicer-headerparser dicer-headerparser-split-limit dicer-malformed-header dicer-write get-limit
        multipart-stream-pause parse-params streamsearch types-multipart-coverage types-multipart-epilogue
        types-multipart-incomplete-header types-multipart-skipped-backpressure types-urlencoded
        types-urlencoded-limits""",
}
APP_DIR = HERE.parent / "apps"


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def stage(modules, directory, packages, files):
    """Make an isolated dependency closure, preserving npm's nested resolution."""
    manifest = {}
    staged = directory / "node_modules"

    def install(source):
        local = source.relative_to(modules)
        key = "node_modules/" + local.as_posix()
        if key in manifest:
            return
        locked = packages[key]
        meta = json.loads((source / "package.json").read_text())
        if meta["version"] != locked["version"]:
            raise ValueError(f"{key} must match version {locked['version']}")
        destination = staged / local

        def skip(path, entries):
            return [name for name in entries if name.startswith(".") or name == "node_modules" or
                    (name in {"test", "tests"} and Path(path) == source) or (Path(path) / name).is_symlink()]

        shutil.copytree(source, destination, ignore=skip)
        manifest[key] = dict(version=meta["version"], integrity=locked.get("integrity"),
                             package_json_sha256=sha(source / "package.json"))
        for dep in locked.get("dependencies", {}):
            folder = source
            while True:
                candidate = folder / "node_modules" / dep if folder != modules else modules / dep
                if (candidate / "package.json").is_file():
                    if candidate.resolve() != candidate or not candidate.is_relative_to(modules):
                        raise ValueError(f"dependency {dep} is not a local package")
                    install(candidate)
                    break
                if folder == modules:
                    raise ValueError(f"missing dependency {dep} for {key}")
                folder = folder.parent

    for package, names in files.items():
        source = modules / package
        if source.resolve() != source:
            raise ValueError(f"{package} must be a local package")
        install(source)
        selected = [name + ".test.js" for name in names.split()]
        if package == "avvio":
            selected.extend(("esm.mjs", "fixtures/esm.mjs", "fixtures/esm-named.mjs",
                             "fixtures/esm-plugin-meta.mjs"))
        elif package == "fast-json-stringify":
            selected.extend(("ref.json", "utils/validator.js"))
        elif package == "find-my-way":
            install(modules / "rfdc")
        elif package == "@fastify/merge-json-schemas":
            selected.append("utils.js")
        for item in selected:
            original = source / "test" / item
            if original.resolve() != original:
                raise ValueError(f"{item} must be a regular file")
            dest = staged / package / "test" / item
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(original, dest)
            if sha(dest) != sha(original):
                raise ValueError(f"copy changed {item}")
    return staged, manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist" / "node-mbt")
    parser.add_argument("--node", type=Path, default=os.getenv("NODE_REFERENCE") or shutil.which("node"))
    parser.add_argument("--modules", type=Path, default=APP_DIR / "node_modules")
    parser.add_argument("--work", type=Path, help="parent directory for disposable package copies")
    parser.add_argument("--package", action="append", choices=FILES, help="repeat to test a subset")
    parser.add_argument("--case", action="append", metavar="PACKAGE/TEST",
                        help="select listed tests such as avvio/basic, omitting .test.js")
    parser.add_argument("--entry", choices=("direct", "cli"), default="direct",
                        help="direct file launch, or --test --test-isolation=none")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if not args.node or not args.node.is_file() or not args.runtime.is_file():
        parser.error("specify --node and --runtime executables")
    node, runtime = args.node.resolve(), args.runtime.resolve()
    lock = APP_DIR / "package-lock.json"
    tree = json.loads(lock.read_text())
    tests = []
    summary = Counter()
    files = {name: FILES[name] for name in args.package} if args.package else FILES
    if args.case:
        selected = {}
        for case in args.case:
            name, _, test = case.rpartition("/")
            if name not in files or test not in files[name].split():
                parser.error("unlisted package test " + case)
            selected.setdefault(name, set()).add(test)
        files = {name: " ".join(sorted(tests)) for name, tests in selected.items()}
    flags = ["--test", "--test-isolation=none"] if args.entry == "cli" else []
    with tempfile.TemporaryDirectory(prefix="node-mbt-packages-", dir=args.work) as work:
        cwd = Path(work).resolve()
        version = run(node, ["-v"], cwd)
        if version["exit"] or version["stdout"].strip() != "v26.15.0":
            parser.error("reference must be Node.js v26.15.0")
        modules, manifest = stage(args.modules.resolve(), cwd, tree["packages"], files)
        data = dict(node=version, reference_sha256=sha(node), runtime_sha256=sha(runtime),
                    package_lock_sha256=sha(lock), packages=manifest, tests=tests, summary=summary,
                    entry=args.entry, scope="Selected unmodified .test.js files, launched one file per process")
        for package, names in files.items():
            for name in names.split():
                path = modules / package / "test" / (name + ".test.js")
                source_sha = sha(path)
                ref = run(node, [*flags, path], cwd, timeout=30)
                candidate = run(runtime, [*flags, path], cwd, timeout=30)
                status = classify(ref, candidate)
                if sha(path) != source_sha:
                    raise ValueError(f"fixture source changed during trial: {package}/{name}")
                record = dict(name=f"{package}/{path.name}", sha256=source_sha, status=status,
                              reference=ref, runtime=candidate)
                rules = []
                if spec_output(ref["stdout"]) != ref["stdout"]:
                    rules.append("node:test spec reporter elapsed times")
                if warning_output(ref["stderr"]) != ref["stderr"]:
                    rules.append("process IDs in warnings")
                if rules:
                    record["normalization"] = ", ".join(rules)
                tests.append(record)
                summary[status] += 1
                print(status, record["name"], flush=True)
            args.out.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    if sha(runtime) != data["runtime_sha256"]:
        raise RuntimeError("runtime changed during test")
    return int(summary["PASS"] != len(tests))


if __name__ == "__main__":
    raise SystemExit(main())
